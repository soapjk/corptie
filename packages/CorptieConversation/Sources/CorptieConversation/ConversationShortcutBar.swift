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
    case checklist = "清单", children = "子任务", quick = "快捷消息", notices = "通知"

    var symbol: String {
        switch self {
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
    @ViewBuilder let quickMessages: (ConversationQuickPanel) -> Quick
    @ViewBuilder let panel: (ConversationShortcut, @escaping () -> Void) -> Panel
    @State private var selected: ConversationShortcut?

    public init(checklistBadge: String?, childCount: Int, runningChildren: Bool, noticeCount: Int, showsQuickMessages: Bool,
                @ViewBuilder quickMessages: @escaping (ConversationQuickPanel) -> Quick,
                @ViewBuilder panel: @escaping (ConversationShortcut, @escaping () -> Void) -> Panel) {
        self.checklistBadge = checklistBadge
        self.count = childCount
        self.running = runningChildren
        self.noticeCount = noticeCount
        self.showsQuickMessages = showsQuickMessages
        self.quickMessages = quickMessages
        self.panel = panel
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let selected { card(selected) }
            HStack(spacing: 6) {
                if let checklistBadge {
                    pill(.checklist, checklistBadge)
                }
                if count > 0 {
                    pill(.children, "\(count)", running: running)
                }
                if showsQuickMessages { pill(.quick) }
                if noticeCount > 0 { pill(.notices, "\(noticeCount)") }
                Spacer(minLength: 0)
            }
            .font(.caption.weight(.medium))
            .accessibilityElement(children: .contain)
            .accessibilityLabel("快捷按钮")
        }
        .padding(.bottom, 4)
    }

    private func pill(_ tool: ConversationShortcut, _ badge: String = "", running: Bool = false) -> some View {
        Button { selected = selected == tool ? nil : tool } label: {
            HStack(spacing: 4) {
                if running { ProgressView().controlSize(.mini) }
                Image(systemName: tool.symbol)
                    .imageScale(.small)
                    .accessibilityHidden(true)
                Text(tool.rawValue)
                if !badge.isEmpty { Text(badge).monospacedDigit() }
            }
            .fixedSize().padding(.horizontal, 9).frame(height: 26)
            .foregroundStyle(selected == tool ? Color.accentColor : .primary)
            .shortcutCardBackground(Capsule())
            #if os(macOS)
            .environment(\.colorScheme, .light)
            #endif
        }
        .buttonStyle(.plain)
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
                    Text(tool.rawValue).font(.headline)
                    Spacer()
                    closeButton
                }
                panel(tool, { selected = nil })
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
            .buttonStyle(.plain).accessibilityLabel("关闭")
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
