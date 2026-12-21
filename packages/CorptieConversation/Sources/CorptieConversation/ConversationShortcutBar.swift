import SwiftUI
import CorptieClientCore

/// Only the shortcut bar creates this context, when its quick panel is open.
public struct ConversationQuickPanel {
    internal init() {}
    @MainActor public func messages(items: [ClientQuickMessage], enabled: Bool,
                         interaction: ConversationQuickMessages.Interaction = .click,
                         send: @escaping (String) -> Void) -> ConversationQuickMessages {
        ConversationQuickMessages(items: items, enabled: enabled, interaction: interaction, send: send)
    }
}

public struct ConversationErrorList {
    let records: [ConversationErrorRecord]
    let key: String
    let defaults: UserDefaults
    let api: (() async throws -> ClientDetailAPI)?

    public init(records: [ConversationErrorRecord], host: String, device: String = "", sessionID: String,
                defaults: UserDefaults = .standard, connected: Bool = true, api: (() async throws -> ClientDetailAPI)? = nil) {
        self.records = records
        key = ConversationErrorRecord.dismissalKey(host: host, device: device, sessionID: sessionID)
        self.defaults = defaults
        self.api = connected ? api : nil
    }
}

public enum ConversationShortcut: String {
    case queue = "消息队列", checklist = "清单", children = "子任务", schedules = "计划任务", quick = "快捷消息", notices = "通知", errors = "错误"

    static func changeAnimation(reduceMotion: Bool) -> Animation? {
        reduceMotion ? nil : .easeInOut(duration: 0.18)
    }

    var symbol: String {
        switch self {
        case .queue: "text.line.first.and.arrowtriangle.forward"
        case .checklist: "checklist"
        case .children: "list.bullet.indent"
        case .schedules: "clock.badge"
        case .quick: "text.bubble"
        case .notices: "bell"
        case .errors: "exclamationmark.circle.fill"
        }
    }
}

public struct ConversationShortcutBar<Quick: View, Panel: View>: View {
    @Environment(\.conversationStrings) private var strings
    let checklistBadge: String?
    let count: Int
    let running: Bool
    let noticeCount: Int
    let errors: ConversationErrorList?
    @AppStorage private var clearedErrors: String
    let scheduledTaskCount: Int
    let showsQuickMessages: Bool
    let messageQueue: ConversationMessageQueue?
    let childProgress: ConversationChildProgress?
    @ViewBuilder let quickMessages: (ConversationQuickPanel) -> Quick
    @ViewBuilder let panel: (ConversationShortcut, @escaping () -> Void) -> Panel
    @State private var selected: ConversationShortcut?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var colorScheme

    public init(checklistBadge: String?, childCount: Int, runningChildren: Bool, noticeCount: Int, showsQuickMessages: Bool,
                scheduledTaskCount: Int = 0, messageQueue: ConversationMessageQueue? = nil,
                childProgress: ConversationChildProgress? = nil, errors: ConversationErrorList? = nil,
                @ViewBuilder quickMessages: @escaping (ConversationQuickPanel) -> Quick,
                @ViewBuilder panel: @escaping (ConversationShortcut, @escaping () -> Void) -> Panel) {
        self.checklistBadge = checklistBadge
        self.count = childCount
        self.running = runningChildren
        self.noticeCount = noticeCount
        self.scheduledTaskCount = scheduledTaskCount
        self.showsQuickMessages = showsQuickMessages
        self.messageQueue = messageQueue
        self.childProgress = childProgress
        self.errors = errors
        _clearedErrors = AppStorage(wrappedValue: "", errors?.key ?? "conversation.clearedErrors.none", store: errors?.defaults)
        self.quickMessages = quickMessages
        self.panel = panel
    }

    private var visibleErrors: [ConversationErrorRecord] {
        guard let records = errors?.records, !records.isEmpty else { return [] }
        guard !clearedErrors.isEmpty else { return records }
        let dismissed = Set(clearedErrors.split(separator: "\n"))
        return records.filter { !dismissed.contains(Substring($0.dismissalID)) }
    }

    private func clear(_ records: [ConversationErrorRecord]) {
        var dismissed = Set(clearedErrors.split(separator: "\n").map(String.init))
        dismissed.formUnion(records.map(\.dismissalID))
        clearedErrors = dismissed.sorted().joined(separator: "\n")
    }

    // Keep progress, counts and localized labels out of the buttons' identities.
    var visibleShortcuts: [ConversationShortcut] { shortcuts(hasErrors: !visibleErrors.isEmpty) }

    private func shortcuts(hasErrors: Bool) -> [ConversationShortcut] {
        var tools: [ConversationShortcut] = []
        tools.reserveCapacity(7)
        if messageQueue?.state.summary?.isVisible == true { tools.append(.queue) }
        if hasErrors { tools.append(.errors) }
        if checklistBadge != nil { tools.append(.checklist) }
        if count > 0 || childProgress != nil { tools.append(.children) }
        if scheduledTaskCount > 0 { tools.append(.schedules) }
        if showsQuickMessages { tools.append(.quick) }
        if noticeCount > 0 { tools.append(.notices) }
        return tools
    }

    public var body: some View {
        let records = visibleErrors
        let tools = shortcuts(hasErrors: !records.isEmpty)
        VStack(alignment: .leading, spacing: 6) {
            if let selected, tools.contains(selected) { card(selected, records: records) }
            if !tools.isEmpty {
                // Leave the gaps and unused width available to the transcript underneath.
                ViewThatFits(in: .horizontal) {
                    buttons(tools, errorCount: records.count)
                    ScrollView(.horizontal, showsIndicators: false) { buttons(tools, errorCount: records.count) }
                        .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
                        .fixedSize(horizontal: false, vertical: true)
                        .scrollClipDisabled()
                        .clipShape(Rectangle().inset(by: -8))
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .font(.caption.weight(.medium))
                .accessibilityElement(children: .contain)
                .accessibilityLabel(Text("快捷按钮", bundle: .module))
                .accessibilityIdentifier("conversation-shortcut-strip")
            }
        }
        .padding(.vertical, tools.isEmpty ? 0 : 4)
        .onChange(of: tools) { _, visible in
            if let selected, !visible.contains(selected) { self.selected = nil }
        }
        .onChange(of: count > 0) { _, hasChildren in
            // Progress alone keeps the shortcut visible but has no list to display.
            if !hasChildren, selected == .children { selected = nil }
        }
    }

    private func buttons(_ tools: [ConversationShortcut], errorCount: Int) -> some View {
        HStack(spacing: 6) {
            ForEach(tools, id: \.self) { tool in
                shortcutButton(tool, errorCount: errorCount)
                    // Keep the capsule and its shadow fixed while the label responds to input.
                    .buttonStyle(.corptieShaped)
                    .shortcutCardBackground(Capsule())
                    .transition(reduceMotion ? .identity : .opacity.combined(with: .scale(scale: 0.94)))
            }
        }
        .fixedSize()
        .animation(ConversationShortcut.changeAnimation(reduceMotion: reduceMotion), value: tools)
    }

    @ViewBuilder
    private func shortcutButton(_ tool: ConversationShortcut, errorCount: Int) -> some View {
        switch tool {
        case .queue:
            if let queue = messageQueue?.state.summary {
                pill(tool, queue.count == 0 ? "" : "\(queue.count)", paused: queue.paused)
                    .accessibilityIdentifier("message-queue-shortcut")
            }
        case .errors:
            pill(tool, "\(errorCount)")
                .accessibilityIdentifier("conversation-errors-shortcut")
        case .checklist: pill(tool, checklistBadge ?? "")
        case .children:
            // Progress can arrive before the task index. Keep one usable shortcut
            // without presenting an empty list or counting the same work twice.
            if count == 0, let childProgress {
                ChildProgressButton(progress: childProgress) {
                    pillLabel(tool, running: childProgress.isRunning)
                }
                .accessibilityHint(Text("子任务进展", bundle: .module))
                .accessibilityIdentifier("subtasks-shortcut")
            } else {
                pill(tool, "\(count)", running: running)
                    .accessibilityIdentifier("subtasks-shortcut")
            }
        case .schedules:
            pill(tool, "\(scheduledTaskCount)")
                .accessibilityIdentifier("scheduled-tasks-shortcut")
        case .quick: pill(tool).accessibilityIdentifier("quick-messages-shortcut")
        case .notices: pill(tool, "\(noticeCount)")
        }
    }

    private func pill(_ tool: ConversationShortcut, _ badge: String = "", running: Bool = false, paused: Bool = false) -> some View {
        Button { selected = selected == tool ? nil : tool } label: {
            pillLabel(tool, badge, running: running, paused: paused)
        }
        .accessibilityAddTraits(selected == tool ? .isSelected : [])
    }

    private var pausedTint: Color {
        #if os(iOS)
        if colorScheme == .dark { return .orange }
        #endif
        // The macOS shortcut always has a white background.
        return Color(red: 0.68, green: 0.29, blue: 0.02)
    }

    private func pillLabel(_ tool: ConversationShortcut, _ badge: String = "", running: Bool = false, paused: Bool = false) -> some View {
        let pausedTitle = paused && messageQueue?.state.resumeUnconfirmed == true ? "队列恢复未确认" : "队列已暂停"
        return HStack(spacing: 4) {
            if running { ProgressView().controlSize(.mini) }
            if tool == .children, childProgress?.needsInput == true {
                Image(systemName: "questionmark.circle.fill")
                    .foregroundStyle(.orange)
                    .accessibilityLabel(Text("等待补充", bundle: .module))
            } else if tool == .errors {
                Image(systemName: tool.symbol).imageScale(.small).foregroundStyle(.red).accessibilityHidden(true)
            } else {
                Image(systemName: paused ? "pause.fill" : tool.symbol)
                    .imageScale(.small)
                    .accessibilityHidden(true)
            }
            Text(verbatim: strings(paused ? pausedTitle : tool.rawValue))
            if !badge.isEmpty { Text(badge).monospacedDigit() }
        }
        .fixedSize().padding(.horizontal, 9).frame(height: 26)
        .foregroundStyle(paused ? pausedTint : selected == tool ? Color.accentColor : .primary)
        .contentShape(Capsule())
        #if os(macOS)
        .environment(\.colorScheme, .light)
        #endif
    }

    private func card(_ tool: ConversationShortcut, records: [ConversationErrorRecord]) -> some View {
        let shape = RoundedRectangle(cornerRadius: 11, style: .continuous)
        return VStack(alignment: .leading, spacing: 10) {
            if tool == .quick {
                HStack(alignment: .top, spacing: 8) {
                    quickMessages(ConversationQuickPanel())
                        .frame(maxWidth: .infinity, alignment: .leading)
                    closeButton
                }
            } else {
                HStack {
                    Text(verbatim: strings(tool.rawValue)).font(.headline)
                    Spacer()
                    if tool == .errors, records.count > 1 {
                        Button { clear(records) } label: { Text("全部清除", bundle: .module) }
                            .buttonStyle(.corptieInline)
                            .font(.callout)
                            .accessibilityIdentifier("conversation-errors-clear-all")
                    }
                    if tool == .children, let childProgress {
                        ChildProgressButton(progress: childProgress) {
                            Text("查看进展", bundle: .module)
                                .font(.callout)
                                #if os(iOS)
                                .frame(minHeight: 44)
                                #endif
                        }
                        .buttonStyle(.corptieInline)
                        .accessibilityIdentifier("subtasks-progress")
                    }
                    closeButton
                }
                if tool == .queue, let messageQueue { messageQueue.id(ObjectIdentifier(messageQueue.state)) }
                else if tool == .errors {
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 8) {
                            ForEach(records, id: \.dismissalID) { record in
                                CoordinationSummaryCard(error: record, api: errors?.api) { clear([record]) }
                            }
                        }
                    }
                    .frame(maxHeight: 260).fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("conversation-errors-list")
                } else { panel(tool, { selected = nil }) }
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .shortcutCardBackground(shape)
        #if os(macOS)
        .environment(\.colorScheme, .light)
        .environment(\.solidConversationChrome, true)
        #endif
    }

    private var closeButton: some View {
        Button { selected = nil } label: { Image(systemName: "xmark") }
            .buttonStyle(.corptieInline).accessibilityLabel(Text("关闭", bundle: .module))
            .help(Text("关闭", bundle: .module))
            .keyboardShortcut(.cancelAction)
    }

}

extension View {
    @ViewBuilder public func shortcutCardBackground<S: Shape>(_ shape: S) -> some View {
        #if os(iOS)
        platformGlassSurface(in: shape, variant: .regular)
        #else
        background {
            shape.fill(.white)
                .shadow(color: .black.opacity(0.15), radius: 3, y: 1)
        }
        #endif
    }
}
