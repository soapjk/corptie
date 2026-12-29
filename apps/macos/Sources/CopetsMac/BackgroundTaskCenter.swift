import SwiftUI
import CorptieClientCore
import CorptieConversation

enum BackgroundTaskState: Equatable {
    case running
    case succeeded
    case failed
}

struct BackgroundTaskRecord: Identifiable, Equatable {
    let id: String
    let title: String
    var state: BackgroundTaskState
    var detail: String
    var allowsRetry = true
}

enum BackgroundTaskOutcome: Equatable {
    case success(String)
    case silentSuccess
    case failure(String)
}

/// Owns user-initiated work that must outlive its presenting sheet.
///
/// A caller-supplied stable ID is both the UI identity and the duplicate-submission
/// guard. Only retryable operations retain a closure after failure.
@MainActor
final class BackgroundTaskCenter: ObservableObject {
    typealias Operation = @MainActor () async -> BackgroundTaskOutcome

    static let shared = BackgroundTaskCenter()
    let taskSessionCleanup = TaskSessionCleanup()
    let notifications = WindowTaskNotifications()

    static let backendConnectionTaskID = "backend.connection"
    static let defaultSuccessVisibilityDuration: Duration = .seconds(3)

    @Published private(set) var records: [BackgroundTaskRecord] = []
    private var operations: [String: Operation] = [:]
    private var successfulDismissalTasks: [String: Task<Void, Never>] = [:]
    private let successVisibilityDuration: Duration

    init(successVisibilityDuration: Duration = defaultSuccessVisibilityDuration) {
        self.successVisibilityDuration = successVisibilityDuration
    }

    @discardableResult
    func start(id: String, title: String, allowsRetry: Bool = true, operation: @escaping Operation) -> Bool {
        guard records.first(where: { $0.id == id }) == nil else { return false }
        successfulDismissalTasks[id]?.cancel()
        successfulDismissalTasks[id] = nil
        operations[id] = operation
        records.insert(
            BackgroundTaskRecord(id: id, title: title, state: .running, detail: L10n("正在后台执行…"), allowsRetry: allowsRetry),
            at: 0
        )
        run(id: id)
        return true
    }

    @discardableResult
    func retry(id: String) -> Bool {
        guard let index = records.firstIndex(where: { $0.id == id }),
              records[index].state == .failed,
              operations[id] != nil else { return false }
        successfulDismissalTasks[id]?.cancel()
        successfulDismissalTasks[id] = nil
        records[index].state = .running
        records[index].detail = L10n("正在重试…")
        run(id: id)
        return true
    }

    func dismiss(id: String) {
        guard let record = records.first(where: { $0.id == id }), record.state != .running else { return }
        successfulDismissalTasks[id]?.cancel()
        successfulDismissalTasks[id] = nil
        records.removeAll(where: { $0.id == id })
        operations[id] = nil
    }

    func dismissNotice(_ id: WindowTaskNotice.ID) {
        switch id {
        case .cleanup(let id): taskSessionCleanup.dismiss(id)
        case .background(let id): dismiss(id: id)
        }
    }

    /// Reconciles a task whose authoritative state completed outside its
    /// original operation. Backend startup is the primary case: a cold launch
    /// may outlive the initial observation window, but a later successful sync
    /// must replace the stale failure shown in the global status bar.
    @discardableResult
    func completeSuccessfully(id: String, detail: String) -> Bool {
        guard let index = records.firstIndex(where: { $0.id == id }) else { return false }
        records[index].state = .succeeded
        records[index].detail = detail
        operations[id] = nil
        scheduleSuccessfulDismissal(id: id)
        return true
    }

    private func run(id: String) {
        guard let operation = operations[id] else { return }
        Task { @MainActor [weak self] in
            let outcome = await operation()
            guard let self,
                  let index = self.records.firstIndex(where: { $0.id == id }),
                  self.records[index].state == .running else { return }
            switch outcome {
            case .silentSuccess:
                self.records.remove(at: index)
                self.operations[id] = nil
            case .success(let detail):
                self.records[index].state = .succeeded
                self.records[index].detail = detail
                self.operations[id] = nil
                self.scheduleSuccessfulDismissal(id: id)
            case .failure(let detail):
                self.successfulDismissalTasks[id]?.cancel()
                self.successfulDismissalTasks[id] = nil
                if !self.records[index].allowsRetry { self.operations[id] = nil }
                self.records[index].state = .failed
                self.records[index].detail = detail
            }
        }
    }

    private func scheduleSuccessfulDismissal(id: String) {
        successfulDismissalTasks[id]?.cancel()
        let delay = successVisibilityDuration
        successfulDismissalTasks[id] = Task { @MainActor [weak self] in
            do {
                try await Task.sleep(for: delay)
            } catch {
                return
            }
            guard let self,
                  self.records.first(where: { $0.id == id })?.state == .succeeded else { return }
            self.records.removeAll(where: { $0.id == id })
            self.operations[id] = nil
            self.successfulDismissalTasks[id] = nil
        }
    }
}

/// Adapts the app's authoritative backend reachability to a retryable entry in
/// the global background-task panel. The first run only observes the startup
/// flow that is already in progress; later runs actively request a fresh state
/// snapshot before waiting, so launch does not issue duplicate probes.
@MainActor
final class BackendConnectionStatusOperation {
    typealias IsConnected = @MainActor () -> Bool
    typealias ErrorMessage = @MainActor () -> String?
    typealias RetryConnection = @MainActor () async -> Void

    private let timeout: Duration
    private let pollInterval: Duration
    private let isConnected: IsConnected
    private let errorMessage: ErrorMessage
    private let retryConnection: RetryConnection
    private var attemptCount = 0

    init(
        timeout: Duration = .seconds(60),
        pollInterval: Duration = .milliseconds(100),
        isConnected: @escaping IsConnected,
        errorMessage: @escaping ErrorMessage,
        retryConnection: @escaping RetryConnection
    ) {
        self.timeout = timeout
        self.pollInterval = pollInterval
        self.isConnected = isConnected
        self.errorMessage = errorMessage
        self.retryConnection = retryConnection
    }

    func run() async -> BackgroundTaskOutcome {
        attemptCount += 1
        if attemptCount > 1 {
            await retryConnection()
        }

        let deadline = ContinuousClock.now + timeout
        while !isConnected(), ContinuousClock.now < deadline {
            try? await Task.sleep(for: pollInterval)
        }

        if isConnected() {
            return .success(L10n("Connected to the server"))
        }

        if let reason = errorMessage()?.trimmingCharacters(in: .whitespacesAndNewlines),
           !reason.isEmpty {
            return .failure(L10nFormat(
                "Could not connect to the server: %@ Check that the server is running, then retry.",
                reason
            ))
        }
        return .failure(L10n("Could not connect to the server. Check that the server is running, then retry."))
    }
}

/// This leaf is the only bridge between operation state and the main window's cards.
/// Header slots never own timers, so moving between pages cannot restart a notice.
struct MainWindowTaskNotifications: View {
    @ObservedObject var center: BackgroundTaskCenter

    var body: some View {
        let cleanup = center.taskSessionCleanup.notices.compactMap {
            WindowTaskNotice(cleanupID: $0.id, phase: $0.phase, items: $0.items)
        }
        let notices = cleanup + center.records.map { WindowTaskNotice(record: $0) }
        WindowTaskCardStack(center: center)
            .onChange(of: notices, initial: true) { _, notices in
                center.notifications.synchronize(notices)
            }
    }
}

private struct WindowTaskCardStack: View {
    let center: BackgroundTaskCenter
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let notifications = center.notifications
        let visible = notifications.entries.filter { $0.display.isVisible }
        let deadline = notifications.nextDeadline
        VStack(alignment: .trailing, spacing: 10) {
            TaskSessionCleanupBatchNotices(center.taskSessionCleanup)
            ForEach(visible) { entry in
                WindowTaskCard(notice: entry.notice, center: center)
                    .transition(reduceMotion ? .opacity : .opacity.combined(with: .offset(y: -4)))
            }
        }
        .frame(maxWidth: 340, alignment: .trailing)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: visible.map(\.id))
        .task(id: deadline) {
            guard let deadline else { return }
            do { try await Task.sleep(until: deadline, clock: .continuous) } catch { return }
            notifications.advance(to: .now, dismiss: center.dismissNotice)
        }
    }
}

struct WindowTaskCard: View {
    static let actionHitSize = CGSize(width: 24, height: 22)
    private enum Control: Hashable { case details, retry, close }

    let notice: WindowTaskNotice
    let center: BackgroundTaskCenter
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.colorScheme) private var scheme
    @State private var expanded = false
    @State private var hovering = false
    @FocusState private var focus: Control?

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 18, style: .continuous)
        HStack(alignment: .top, spacing: 10) {
            WindowTaskIcon(status: notice.status)
                .frame(width: 22, height: 22)
                .animation(reduceMotion ? nil : .easeOut(duration: 0.10), value: notice.status)
                .background(Color.primary.opacity(0.065), in: Circle())
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 3) {
                HStack(alignment: .firstTextBaseline, spacing: 18) {
                    Text(notice.title)
                        .font(.system(size: 14, weight: .medium))
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                    if let progress = notice.progress {
                        Text("\(progress.processed) / \(progress.total)")
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(.secondary)
                            .fixedSize()
                    }
                }
                .frame(minHeight: 22)
                .padding(.bottom, notice.progress == nil ? 0 : 10)
                .overlay(alignment: .bottom) {
                    if let progress = notice.progress {
                        ProgressView(value: Double(progress.processed), total: Double(progress.total))
                            .progressViewStyle(.linear).controlSize(.mini).tint(.primary)
                            .accessibilityHidden(true)
                    }
                }
                if let subtitle = notice.subtitle {
                    HStack(spacing: 10) {
                        Text(subtitle).foregroundStyle(.secondary).lineLimit(2)
                            .fixedSize(horizontal: false, vertical: true)
                        if !notice.details.isEmpty {
                            Button { expanded.toggle() } label: {
                                HStack(spacing: 3) {
                                    Text(L10n(expanded ? "收起" : "查看详情"))
                                    Image(systemName: expanded ? "chevron.down" : "chevron.right")
                                        .font(.system(size: 9, weight: .semibold))
                                }
                                .fixedSize().contentShape(Rectangle())
                            }
                            .buttonStyle(.corptieLink)
                            .focused($focus, equals: .details)
                        }
                    }
                    .font(.callout)
                }
            }
            .multilineTextAlignment(.leading)
            if case .background(let id) = notice.id, notice.allowsRetry {
                Button { center.retry(id: id) } label: {
                    Image(systemName: "arrow.clockwise")
                        .frame(width: Self.actionHitSize.width, height: Self.actionHitSize.height)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.corptieInline)
                .focused($focus, equals: .retry)
                .help(L10n("重试"))
                .accessibilityLabel(L10n("重试"))
            }
            Button {
                center.notifications.close(notice.id, dismiss: center.dismissNotice)
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(.secondary)
                    .frame(width: 22, height: 22)
                    .background(Color.primary.opacity(0.07), in: Circle())
                    .frame(width: Self.actionHitSize.width, height: Self.actionHitSize.height)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.corptieShaped)
            .focused($focus, equals: .close)
            .help(L10n("关闭"))
            .accessibilityLabel(L10n("关闭"))
        }
        .padding(.leading, 14)
        .padding(.trailing, 11)
        .padding(.vertical, 14)
        .background {
            Color.clear
                .platformGlassSurface(in: shape)
                .transformEnvironment(\.solidConversationChrome) { $0 = $0 || reduceTransparency }
                .overlay(shape.strokeBorder(Color.white.opacity(scheme == .dark ? 0.18 : 0.65), lineWidth: 0.7))
                .shadow(color: .black.opacity(scheme == .dark ? 0.32 : 0.14), radius: 10, y: 4)
        }
        .contentShape(shape)
        .onHover { hovering = $0 }
        .onChange(of: hovering || focus != nil || expanded) { _, pause in
            center.notifications.setPaused(pause, id: notice.id)
        }
        .onChange(of: notice.status) {
            expanded = false
            center.notifications.setPaused(hovering || focus != nil, id: notice.id)
        }
        .conversationCard(isPresented: $expanded) {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 8) {
                    ForEach(notice.details.indices, id: \.self) { index in
                        Text(notice.details[index]).textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
            .scrollBounceBehavior(.basedOnSize)
            .frame(maxHeight: 240).fixedSize(horizontal: false, vertical: true)
            .padding(14).frame(width: 320)
        }
        .help([notice.title, notice.subtitle].compactMap { $0 }.joined(separator: "\n"))
        .accessibilityElement(children: .contain)
    }
}

private struct WindowTaskIcon: View {
    let status: WindowTaskNotice.Status

    var body: some View {
        switch status {
        case .running: ProgressView().controlSize(.small)
        case .success: Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
        case .partial: Image(systemName: "exclamationmark.circle.fill").foregroundStyle(.orange)
        case .attention, .failed: Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.red)
        }
    }
}

/// Header slots only restore the window's card, including in narrow layouts.
struct BackgroundTaskStatusBar: View {
    let center: BackgroundTaskCenter
    let inHeader: Bool
    @State private var choosing = false

    var body: some View {
        let notifications = center.notifications
        let entries = notifications.entries
        if let entry = entries.first(where: { $0.display == .folded }) ?? entries.first {
            Button {
                if entries.count > 1 {
                    choosing.toggle()
                } else {
                    notifications.toggle(entry.id)
                }
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: symbol(entry.notice.status))
                        .foregroundStyle(entry.notice.status == .failed ? Color.red : .primary)
                        .frame(width: 22, height: 22)
                    if inHeader, entry.display == .folded {
                        Text(entry.notice.title).font(.caption.weight(.medium)).lineLimit(1)
                        if let progress = entry.notice.progress {
                            Text("\(progress.processed)/\(progress.total)").font(.caption.monospacedDigit())
                        }
                    }
                    if entries.count > 1 {
                        Text("+\(entries.count - 1)").font(.caption2.monospacedDigit())
                    }
                }
                .frame(minWidth: 24, maxWidth: MainWindowLayoutMetrics.taskSurfaceWidth, minHeight: 24)
                .fixedSize()
                .contentShape(Rectangle())
            }
            .buttonStyle(.corptieInline)
            .help(entry.notice.title)
            .accessibilityLabel(L10n("后台任务"))
            .accessibilityValue(entry.notice.title)
            .conversationCard(isPresented: $choosing) {
                ScrollView {
                    LazyVStack(spacing: 4) {
                        ForEach(entries) { item in
                            Button {
                                choosing = false
                                notifications.reveal(item.id)
                            } label: {
                                Label(item.notice.title, systemImage: symbol(item.notice.status))
                                    .lineLimit(2).padding(6)
                            }
                            .buttonStyle(.corptieRow)
                        }
                    }
                }
                .frame(maxHeight: 260).fixedSize(horizontal: false, vertical: true)
                .padding(8).frame(width: 280)
            }
        }
    }

    private func symbol(_ status: WindowTaskNotice.Status) -> String {
        switch status {
        case .running: "clock.arrow.circlepath"
        case .success: "checkmark.circle"
        case .partial, .attention, .failed: "exclamationmark.triangle"
        }
    }
}
