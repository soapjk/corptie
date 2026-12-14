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

    public var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            let queue = messageQueue?.state.summary
            if let selected, selected != .queue || queue?.isVisible == true { card(selected) }
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    if let queue, queue.isVisible {
                        pill(.queue, "\(queue.count)", paused: queue.paused)
                            .accessibilityIdentifier("message-queue-shortcut")
                    }
                    if let checklistBadge { pill(.checklist, checklistBadge) }
                    if count > 0 { pill(.children, "\(count)", running: running) }
                    if showsQuickMessages { pill(.quick) }
                    if noticeCount > 0 { pill(.notices, "\(noticeCount)") }
                }
            }
            .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
            .fixedSize(horizontal: false, vertical: true)
            .onChange(of: queue?.isVisible) { _, visible in
                if selected == .queue && visible != true { selected = nil }
            }
            .font(.caption.weight(.medium))
            .accessibilityElement(children: .contain)
            .accessibilityLabel(Text("快捷按钮", bundle: .module))
        }
        .padding(.bottom, 4)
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
            #if os(macOS)
            // Inside the horizontal scroller a card shadow would be clipped at the pill edges.
            .background(ConversationControlFill(), in: Capsule())
            #else
            .shortcutCardBackground(Capsule())
            #endif
        }
        .buttonStyle(.corptieShaped)
        .accessibilityAddTraits(selected == tool ? .isSelected : [])
        .onDisappear { if selected == tool { selected = nil } }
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
            .buttonStyle(.corptieInline).accessibilityLabel(Text("关闭", bundle: .module))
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
