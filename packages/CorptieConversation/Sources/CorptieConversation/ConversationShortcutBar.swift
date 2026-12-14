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

public enum ConversationShortcut: String {
    case queue = "消息队列", checklist = "清单", children = "子任务", quick = "快捷消息", notices = "通知"

    static func changeAnimation(reduceMotion: Bool) -> Animation? {
        reduceMotion ? nil : .easeInOut(duration: 0.18)
    }

    var symbol: String {
        switch self {
        case .queue: "text.line.first.and.arrowtriangle.forward"
        case .checklist: "checklist"
        case .children: "list.bullet.indent"
        case .quick: "text.bubble"
        case .notices: "bell"
        }
    }
}

public struct ConversationShortcutBar<Quick: View, Panel: View>: View {
    let checklistBadge: String?
    let count: Int
    let running: Bool
    let noticeCount: Int
    let showsQuickMessages: Bool
    let messageQueue: ConversationMessageQueue?
    @ViewBuilder let quickMessages: (ConversationQuickPanel) -> Quick
    @ViewBuilder let panel: (ConversationShortcut, @escaping () -> Void) -> Panel
    @State private var selected: ConversationShortcut?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public init(checklistBadge: String?, childCount: Int, runningChildren: Bool, noticeCount: Int, showsQuickMessages: Bool,
                messageQueue: ConversationMessageQueue? = nil,
                @ViewBuilder quickMessages: @escaping (ConversationQuickPanel) -> Quick,
                @ViewBuilder panel: @escaping (ConversationShortcut, @escaping () -> Void) -> Panel) {
        self.checklistBadge = checklistBadge
        self.count = childCount
        self.running = runningChildren
        self.noticeCount = noticeCount
        self.showsQuickMessages = showsQuickMessages
        self.messageQueue = messageQueue
        self.quickMessages = quickMessages
        self.panel = panel
    }

    // Keep progress, counts and localized labels out of the buttons' identities.
    var visibleShortcuts: [ConversationShortcut] {
        var tools: [ConversationShortcut] = []
        tools.reserveCapacity(5)
        if messageQueue?.state.summary?.isVisible == true { tools.append(.queue) }
        if checklistBadge != nil { tools.append(.checklist) }
        if count > 0 { tools.append(.children) }
        if showsQuickMessages { tools.append(.quick) }
        if noticeCount > 0 { tools.append(.notices) }
        return tools
    }

    public var body: some View {
        let tools = visibleShortcuts
        VStack(alignment: .leading, spacing: 6) {
            if let selected, tools.contains(selected) { card(selected) }
            if !tools.isEmpty {
                // Leave the gaps and unused width available to the transcript underneath.
                ViewThatFits(in: .horizontal) {
                    buttons(tools)
                    ScrollView(.horizontal, showsIndicators: false) { buttons(tools) }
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
    }

    private func buttons(_ tools: [ConversationShortcut]) -> some View {
        HStack(spacing: 6) {
            ForEach(tools, id: \.self) { tool in
                shortcutButton(tool)
                    .transition(reduceMotion ? .identity : .opacity.combined(with: .scale(scale: 0.94)))
            }
        }
        .fixedSize()
        .animation(ConversationShortcut.changeAnimation(reduceMotion: reduceMotion), value: tools)
    }

    @ViewBuilder
    private func shortcutButton(_ tool: ConversationShortcut) -> some View {
        switch tool {
        case .queue:
            if let queue = messageQueue?.state.summary {
                pill(tool, "\(queue.count)", paused: queue.paused)
                    .accessibilityIdentifier("message-queue-shortcut")
            }
        case .checklist: pill(tool, checklistBadge ?? "")
        case .children: pill(tool, "\(count)", running: running)
        case .quick: pill(tool)
        case .notices: pill(tool, "\(noticeCount)")
        }
    }

    private func pill(_ tool: ConversationShortcut, _ badge: String = "", running: Bool = false, paused: Bool = false) -> some View {
        Button { selected = selected == tool ? nil : tool } label: {
            HStack(spacing: 4) {
                if running { ProgressView().controlSize(.mini) }
                Image(systemName: tool.symbol)
                    .imageScale(.small)
                    .accessibilityHidden(true)
                Text(LocalizedStringKey(tool.rawValue), bundle: .module)
                if !badge.isEmpty { Text(badge).monospacedDigit() }
                if paused {
                    Image(systemName: "pause.fill").imageScale(.small)
                        .accessibilityLabel(Text("已暂停", bundle: .module))
                }
            }
            .fixedSize().padding(.horizontal, 9).frame(height: 26)
            .foregroundStyle(selected == tool ? Color.accentColor : .primary)
            .contentShape(Capsule())
            #if os(macOS)
            .environment(\.colorScheme, .light)
            #endif
        }
        .buttonStyle(.plain)
        // Keep the capsule and its shadow outside the label's pressed-state effect.
        .shortcutCardBackground(Capsule())
        .accessibilityAddTraits(selected == tool ? .isSelected : [])
    }

    private func card(_ tool: ConversationShortcut) -> some View {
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
                    Text(LocalizedStringKey(tool.rawValue), bundle: .module).font(.headline)
                    Spacer()
                    closeButton
                }
                if tool == .queue, let messageQueue { messageQueue.id(ObjectIdentifier(messageQueue.state)) }
                else { panel(tool, { selected = nil }) }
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
            .buttonStyle(.plain).accessibilityLabel(Text("关闭", bundle: .module))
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
