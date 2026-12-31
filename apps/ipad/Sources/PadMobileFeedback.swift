import SwiftUI
import CorptieClientCore
import CorptieConversation

#if os(iOS)
/// The same live operations feed the window and the existing notification center.
/// Counts and undo windows are read from the cleanup owner, never copied into a queue.
extension PadOutlineNotices {
    struct UndoBatch: Identifiable {
        let deviceName: String
        let cleanup: TaskSessionCleanup
        let window: TaskSessionCleanup.UndoWindow
        let count: Int
        var id: String { window.requestID }
    }

    struct Progress: Identifiable {
        let id: String
        let text: String
        let started: ContinuousClock.Instant?
    }

    func undoBatches() -> [UndoBatch] {
        workbench.devices.flatMap { source -> [UndoBatch] in
            guard source.directoryOnly == nil, source.gatewayScope == primary.automationNotificationScope,
                  !source.isPrimary || primary.showsCurrentDevice else { return [] }
            let cleanup = source.workspace.cleanup
            return cleanup.notices.compactMap { notice in
                guard let window = cleanup.batchUndoWindow(for: notice) else { return nil }
                return UndoBatch(deviceName: source.titleDevice.name, cleanup: cleanup,
                                 window: window, count: notice.items.count)
            }
        }
    }

    func progress(on host: PadConnection, forBanner: Bool = false) -> [Progress] {
        let operations = host.operationNotifications
        guard operations.matches(host), operations.preferences.enabled else { return [] }
        let hidden = operations.preferences.hideDetails
        var results = operations.visibleActivities.compactMap { activity -> Progress? in
            if forBanner && !host.additionalHost && operations.preferences.suppressWhenVisible &&
                PadNotificationManager.shared.isViewingOperation(repositoryID: activity.repositoryID, jobID: activity.jobID) {
                return nil
            }
            return Progress(id: host.operationScope + "|" + activity.id,
                            text: activity.text(hidingDetails: hidden), started: activity.started)
        }
        if operations.preferences.categoryEnabled(.worktree),
           let cleanup = workbench.devices.first(where: { $0.connection === host })?.workspace.cleanup {
            for notice in cleanup.notices where notice.completedOnly &&
                (notice.phase == .processing || notice.phase == .reconciling) {
                let title = hidden ? OperationNotificationCategory.worktree.title : "正在清理任务会话…"
                results.append(Progress(id: notice.id, text: PadL10n(title), started: nil))
            }
        }
        return results
    }
}

/// Mounted once per window, outside the tab pages and the scrolling outline.
struct PadWindowFeedback: View {
    let primary: PadConnection
    let workbench: PadWorkbench
    var navigation: PadMobileNavigation?
    var bottomSafeArea: CGFloat = 0
    @Environment(\.padKeyboardViewport) private var keyboard
    @State private var localResult: OperationNotificationEvent?
    @State private var choosingBatch = false
    @State private var showingProgress: String?

    private var notices: PadOutlineNotices { .init(primary: primary, workbench: workbench) }

    private enum Content {
        case undo([PadOutlineNotices.UndoBatch])
        case result(PadConnection, OperationNotificationEvent)
        case brief(PadBriefFeedback)
        case progress(String)
    }

    private func content(_ batches: [PadOutlineNotices.UndoBatch], hosts: [PadConnection],
                         progress: PadOutlineNotices.Progress?) -> Content? {
        if !batches.isEmpty { return .undo(batches) }
        var result: Content?
        for host in hosts {
            let operations = host.operationNotifications
            guard operations.matches(host), let event = operations.banner,
                  operations.preferences.allows(event) else { continue }
            if event.showsAction { return .result(host, event) }
            if result == nil { result = .result(host, event) }
        }
        if let feedback = workbench.feedback { return .brief(feedback) }
        if let result { return result }
        if let progress, showingProgress == progress.id { return .progress(progress.text) }
        return nil
    }

    var body: some View {
        let phone = UIDevice.current.userInterfaceIdiom == .phone
        let hidden = navigation.map { hidesPhoneBar($0) } ?? (keyboard.isVisible || !workbench.compactPath.isEmpty)
        let bottom = phone && !hidden
        let inset = navigation == nil ? 0 : PadBottomTabBar.phoneInset(safeArea: bottomSafeArea)
        let inWorkspace = navigation == nil || (navigation?.selection == .workspace && navigation?.secondaryTab == nil)
        let recent = bottom && inWorkspace ? workbench.resume : nil
        let hosts = notices.hosts
        let batches = notices.undoBatches()
        let progress = hosts.lazy.compactMap { self.notices.progress(on: $0, forBanner: true).last }.first
        let current = content(batches, hosts: hosts, progress: progress)
        ZStack {
            if recent != nil || current != nil {
                PadFeedbackRow(title: recent?.title, active: current != nil, resume: {
                    workbench.resumeRequest = recent
                }) {
                    if let current { feedback(current) }
                }
                .frame(maxWidth: bottom ? .infinity : 340)
                .padding(.horizontal, 16)
                .padding(.bottom, bottom ? inset + PadFeedbackMetrics.spacing : 0)
                // Leave the compact navigation controls reachable when the tab bar is covered.
                .padding(.top, bottom ? 0 : PadFeedbackMetrics.inset)
                .environment(\.layoutDirection, .leftToRight)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: bottom ? .bottom : .topTrailing)
        .task(id: workbench.feedback?.id) {
            guard let item = workbench.feedback else { return }
            do { try await Task.sleep(for: .seconds(2)) } catch { return }
            if workbench.feedback?.id == item.id { workbench.feedback = nil }
        }
        .task(id: progress?.id) {
            showingProgress = nil
            guard let progress else { return }
            let start = progress.started ?? ContinuousClock.now
            let end = start.advanced(by: .seconds(3))
            guard end > .now else { return }
            do {
                try await Task.sleep(until: start.advanced(by: .seconds(1)), clock: .continuous)
                guard !Task.isCancelled, end > .now else { return }
                showingProgress = progress.id
                try await Task.sleep(until: end, clock: .continuous)
                if showingProgress == progress.id { showingProgress = nil }
            } catch { return }
        }
        .sheet(isPresented: $choosingBatch) {
            NavigationStack {
                List(batches) { batch in
                    VStack(alignment: .leading, spacing: 4) {
                        Text(batch.deviceName).font(.caption).foregroundStyle(.secondary)
                        PadBatchCountdown(batch: batch)
                    }
                }
                .navigationTitle("撤销清理").navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("完成") { choosingBatch = false }.buttonStyle(.corptieInline)
                    }
                }
            }
            .presentationDetents([.medium, .large])
        }
        .onChange(of: batches.isEmpty) { _, empty in if empty { choosingBatch = false } }
        .sheet(item: $localResult) { PadOperationResultView(event: $0, showsDetails: false) }
    }

    @ViewBuilder private func feedback(_ content: Content) -> some View {
        switch content {
        case .undo(let batches):
            if batches.count == 1, let batch = batches.first {
                PadBatchCountdown(batch: batch)
            } else {
                Button { choosingBatch = true } label: {
                    HStack {
                        Image(systemName: "clock")
                        Text("待清理 \(batches.count) 批会话")
                        Spacer(minLength: 0)
                        Text("选择撤销").fontWeight(.semibold).fixedSize()
                    }
                    .frame(minHeight: 44).contentShape(Rectangle())
                }
                .buttonStyle(.corptieContainer)
                .accessibilityIdentifier("session.cleanup.chooseBatch")
            }
        case .result(let host, let event):
            result(host, event: event)
        case .brief(let item):
            Text(item.text).frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityIdentifier(item.identifier)
                .onAppear { UIAccessibility.post(notification: .announcement, argument: item.text) }
                .id(item.id)
        case .progress(let title):
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text(title).frame(maxWidth: .infinity, alignment: .leading)
            }
            .accessibilityIdentifier("operation-progress")
        }
    }

    private func result(_ host: PadConnection, event: OperationNotificationEvent) -> some View {
        let operations = host.operationNotifications
        let hidden = operations.preferences.hideDetails
        let prefix = host.additionalHost && !hidden ? host.projectTitleDevice.name + " · " : ""
        let title = prefix + event.feedbackText(hidingDetails: hidden)
        return PadOperationFeedback(event: event, title: title) {
            guard notices.hosts.contains(where: { $0 === host }), operations.matches(host),
                  operations.result(event.id) == event, operations.banner?.id == event.id else { return }
            if host === primary && !host.additionalHost && navigation != nil {
                NotificationCenter.default.post(name: .padNotificationNavigationRequested, object: nil,
                    userInfo: event.navigationInfo(scope: host.operationScope))
            } else {
                // A secondary host's IDs must never be routed through the primary device.
                operations.markRead(event.id)
                operations.banner = nil
                localResult = event
            }
        }
    }
}

private struct PadBatchCountdown: View {
    let batch: PadOutlineNotices.UndoBatch

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { _ in
            let seconds = batch.window.remaining().seconds
            HStack(spacing: 7) {
                if seconds > 0 {
                    Text(verbatim: "\(seconds)").font(.footnote.weight(.semibold)).monospacedDigit()
                        .frame(width: 22, height: 22).overlay { Circle().stroke(.secondary, lineWidth: 1.5) }
                        .accessibilityLabel(Text("\(seconds) 秒后删除"))
                    ViewThatFits(in: .horizontal) {
                        Text("将删除 \(batch.count) 个任务会话").fixedSize()
                        Text("将删除 \(batch.count) 个").minimumScaleFactor(0.75)
                    }
                    .lineLimit(1)
                    .accessibilityLabel(Text("将删除 \(batch.count) 个任务会话"))
                    Spacer(minLength: 0)
                    Button { batch.cleanup.undo(batch.window, entireBatch: true) } label: {
                        Text("撤销").font(.footnote.weight(.semibold))
                            .foregroundStyle(Color(uiColor: .systemBackground))
                            .padding(.horizontal, 12).frame(minHeight: 28)
                            .background(.primary, in: Capsule())
                            .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
                    }
                    .fixedSize().buttonStyle(.corptieContainer)
                    .accessibilityIdentifier("session.cleanup.undoBatch")
                } else {
                    ProgressView().controlSize(.small)
                    Text("正在清理任务会话…")
                    Spacer(minLength: 0)
                }
            }
        }
    }
}
#endif

enum PadFeedbackMetrics {
    static let spacing: CGFloat = 6
    static let height: CGFloat = 44
    static let inset = height + spacing * 2
}

struct PadFeedbackRow<Feedback: View>: View {
    let title: String?
    let active: Bool
    let resume: () -> Void
    @ViewBuilder let content: () -> Feedback
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        HStack(spacing: 8) {
            if let title {
                resumeButton(title, compact: active)
                if active { Divider().frame(height: 18) }
            }
            if active { content() }
        }
        .font(.subheadline)
        .lineLimit(1)
        .padding(.horizontal, 14)
        .frame(maxWidth: .infinity, minHeight: PadFeedbackMetrics.height)
        .padGlassSurface(in: Capsule(), interactive: true)
    }

    private func resumeButton(_ title: String, compact: Bool) -> some View {
        Button(action: resume) {
            HStack(spacing: 7) {
                Image(systemName: "arrow.uturn.backward")
                if !compact || !typeSize.isAccessibilitySize {
                    Text("回到").foregroundStyle(.secondary)
                }
                if !compact {
                    Text(title).font(PadPhoneTypography(typeSize).title)
                    Spacer(minLength: 0)
                    Image(systemName: "chevron.right").font(.caption2).foregroundStyle(.secondary)
                }
            }
            .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
        }
        .buttonStyle(.corptieContainer)
        .accessibilityLabel(Text("回到 \(title)"))
        .accessibilityIdentifier("project-outline-resume")
        .layoutPriority(compact ? 1 : 0)
    }
}

struct PadOperationFeedback: View {
    let event: OperationNotificationEvent
    let title: String
    let open: () -> Void

    var body: some View {
        Button(action: open) {
            HStack(spacing: 7) {
                Image(systemName: event.showsAction ? "exclamationmark.triangle.fill" :
                      event.outcome == .cancelled ? "minus.circle" : "checkmark.circle.fill")
                    .foregroundStyle(event.showsAction ? Color.orange : event.outcome == .cancelled ? Color.secondary : Color.green)
                    .accessibilityHidden(true)
                Text(title).frame(maxWidth: .infinity, alignment: .leading)
                if event.showsAction {
                    Text(event.needsReview ? PadL10n("核对") : PadL10n("查看"))
                        .font(.footnote.weight(.semibold)).fixedSize()
                        .padding(.horizontal, 10).frame(minHeight: 28)
                        .background(.primary.opacity(0.08), in: Capsule())
                }
            }
            .frame(minHeight: 44).contentShape(Rectangle())
        }
        .buttonStyle(.corptieContainer)
        .accessibilityIdentifier("operation-banner")
        #if os(iOS)
        .onAppear { UIAccessibility.post(notification: .announcement, argument: title) }
        #endif
        .id(event.id)
    }
}
