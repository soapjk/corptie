import SwiftUI

/// Keep disclosure and creation as separate keyboard and touch targets.
public struct BotChatHeader: View {
    private let title: String
    private let expanded: Bool
    private let hasChats: Bool
    private let toggle: () -> Void
    private let create: (() -> Void)?

    public init(title: String, expanded: Bool, hasChats: Bool, toggle: @escaping () -> Void,
                create: (() -> Void)?) {
        self.title = title
        self.expanded = expanded
        self.hasChats = hasChats
        self.toggle = toggle
        self.create = create
    }

    public var body: some View {
        #if os(macOS)
        let size: CGFloat = 24
        #else
        let size: CGFloat = 44
        #endif
        HStack(spacing: 4) {
            Button(action: toggle) {
                HStack(spacing: 4) {
                    ProjectOutlineDisclosureChevron(isExpanded: expanded).opacity(hasChats ? 1 : 0)
                    Text(verbatim: title).lineLimit(1).truncationMode(.tail)
                }
                .frame(maxWidth: .infinity, minHeight: size, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(ProjectOutlineRowButtonStyle())
            .projectOutlineRowFeedback(selected: false)
            .disabled(!hasChats)
            .accessibilityLabel(Text(verbatim: title))
            .accessibilityValue(hasChats ? (expanded ? Text("Expanded", bundle: .module) : Text("Collapsed", bundle: .module)) : Text(""))
            if let create {
                Button(action: create) {
                    Image(systemName: "plus")
                        .frame(width: size, height: size).contentShape(Rectangle())
                }
                .buttonStyle(ProjectOutlineRowButtonStyle())
                .projectOutlineRowFeedback(selected: false)
                .accessibilityLabel(Text("New chat with \(title)", bundle: .module))
                .help(Text("New chat with \(title)", bundle: .module))
            }
        }
    }
}

/// Both disclosure targets belong to the same header. On touch screens
/// they report presses to the header instead of drawing two separate fills.
#if os(iOS)
public typealias ProjectOutlineTitleButtonStyle = ProjectOutlineRowButtonStyle
#else
public struct ProjectOutlineTitleButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.isFocused) private var isFocused

    public init() {}

    public func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .underline(isFocused, color: .primary)
            .opacity(isEnabled ? 1 : 0.45)
            .focusEffectDisabled()
    }
}
#endif

/// Shared width negotiation for Project headers. The title wins over dispensable
/// trailing whitespace, while independent actions retain their intrinsic size.
/// The background handles empty-area clicks without a second flexible Button
/// participating in HStack measurement or nesting any of the foreground buttons.
public struct ProjectOutlineHeaderRow<Title: View, Discussion: View, Actions: View>: View {
    private let minimumHeight: CGFloat
    private let trailingDiscussion: Bool
    private let toggleExpanded: () -> Void
    private let title: Title
    private let discussion: Discussion
    private let actions: Actions

    public init(minimumHeight: CGFloat = 28, trailingDiscussion: Bool = false, toggleExpanded: @escaping () -> Void,
                @ViewBuilder title: () -> Title,
                @ViewBuilder discussion: () -> Discussion,
                @ViewBuilder actions: () -> Actions) {
        self.minimumHeight = minimumHeight
        self.trailingDiscussion = trailingDiscussion
        self.toggleExpanded = toggleExpanded
        self.title = title(); self.discussion = discussion(); self.actions = actions()
    }

    public var body: some View {
        HStack(spacing: 0) {
            title.layoutPriority(1)
            if trailingDiscussion { Spacer(minLength: 0).layoutPriority(-1) }
            discussion
            if !trailingDiscussion { Spacer(minLength: 4).layoutPriority(-1) }
            actions.fixedSize(horizontal: true, vertical: false)
                .padding(.leading, trailingDiscussion ? 4 : 0)
        }
        .frame(maxWidth: .infinity, minHeight: minimumHeight, alignment: .leading)
        .background {
            Button(action: toggleExpanded) {
                Color.clear.contentShape(Rectangle())
            }
            .buttonStyle(ProjectOutlineTitleButtonStyle())
            .focusable(false)
            .accessibilityHidden(true)
        }
        #if os(iOS)
        .projectOutlineRowFeedback(selected: false)
        #endif
    }
}
