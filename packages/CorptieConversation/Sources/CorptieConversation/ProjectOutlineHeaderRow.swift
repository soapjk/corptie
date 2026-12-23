import SwiftUI

/// A BOT without history has one action. With history, creation stays independent
/// of disclosure, including when search results are pinned open.
public struct BotChatHeader<Avatar: View>: View {
    private let title: String
    private let expanded: Bool
    private let hasChats: Bool
    private let toggle: (() -> Void)?
    private let create: (() -> Void)?
    private let avatar: Avatar

    #if os(macOS)
    @State private var hovering = false
    @FocusState private var hasFocus: Bool
    private let actionSize: CGFloat = 24
    private var showAction: Bool { hovering || hasFocus }
    #else
    private let actionSize: CGFloat = 44
    private var showAction: Bool { true }
    #endif

    public init(title: String, expanded: Bool, hasChats: Bool, toggle: (() -> Void)?,
                create: (() -> Void)?, @ViewBuilder avatar: () -> Avatar) {
        self.title = title
        self.expanded = expanded
        self.hasChats = hasChats
        self.toggle = toggle
        self.create = create
        self.avatar = avatar()
    }

    private var primaryAction: (() -> Void)? { hasChats ? toggle : create }
    private var createLabel: Text { Text("New chat with \(title)", bundle: .module) }

    private var plus: some View {
        Image(systemName: "plus")
            .frame(width: actionSize, height: actionSize)
            .contentShape(Rectangle())
    }

    private var label: some View {
        HStack(spacing: 0) {
            avatar
                .frame(width: ProjectOutlineMetrics.headerIconSize, height: ProjectOutlineMetrics.headerIconSize)
                .accessibilityHidden(true)
                .allowsHitTesting(false)
            Text(verbatim: title)
                .lineLimit(1).truncationMode(.tail)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.leading, 10)
                .padding(.trailing, hasChats && create != nil ? actionSize + 4 : 0)
            if hasChats, toggle != nil {
                ProjectOutlineDisclosureChevron(isExpanded: expanded)
            } else if !hasChats, create != nil {
                plus.opacity(showAction ? 1 : 0)
            }
        }
        .frame(minHeight: ProjectOutlineMetrics.botHeaderHeight)
        .contentShape(Rectangle())
    }

    public var body: some View {
        ZStack(alignment: .trailing) {
            if let action = primaryAction {
                Button(action: action) { label }
                    .buttonStyle(.corptieRow)
                    .accessibilityLabel(hasChats ? Text(verbatim: title) : createLabel)
                    .accessibilityValue(hasChats ? (expanded ? Text("Expanded", bundle: .module) : Text("Collapsed", bundle: .module)) : Text(""))
                    .help(hasChats ? Text(verbatim: title) : createLabel)
            } else {
                label.foregroundStyle(hasChats ? Color.primary : Color.secondary)
                    .help(title)
            }
            if hasChats, let create {
                // Hide only the glyph. The button stays in keyboard and VoiceOver order.
                Button(action: create) { plus.opacity(showAction ? 1 : 0).contentShape(Rectangle()) }
                    .buttonStyle(.corptieInline)
                    #if os(macOS)
                    .background {
                        if showAction { RoundedRectangle(cornerRadius: 6).fill(.background) }
                    }
                    #endif
                    .accessibilityLabel(createLabel)
                    .help(createLabel)
                    .padding(.trailing, toggle == nil ? 0 : ProjectOutlineMetrics.disclosureChevronSize.width + 2)
            }
        }
        #if os(macOS)
        .focused($hasFocus)
        .onHover { hovering = $0 }
        .onDisappear { hovering = false }
        .background(Color.primary.opacity(hovering && (create != nil || primaryAction != nil) ? 0.05 : 0),
                    in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        #endif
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
