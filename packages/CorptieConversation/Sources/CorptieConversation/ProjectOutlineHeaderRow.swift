import SwiftUI

#if os(macOS)
/// The count and creation target share a single slot. Keep the button mounted
/// for keyboard navigation and VoiceOver, even when the count is visible.
public struct OutlineGroupAction: View {
    private let count: Int
    private let hovering: Bool
    private let label: Text
    private let create: (() -> Void)?
    private let primary: Bool
    @FocusState private var focused: Bool

    public init(count: Int, hovering: Bool, label: Text, primary: Bool = false, create: (() -> Void)?) {
        self.count = count
        self.hovering = hovering
        self.label = label
        self.primary = primary
        self.create = create
    }

    private var glyph: some View {
        Group {
            if create != nil && (hovering || focused) {
                Image(systemName: "plus").font(.system(size: 13, weight: .medium))
            } else {
                Text(verbatim: String(count)).font(.system(size: 12).monospacedDigit())
                    .lineLimit(1).minimumScaleFactor(0.75)
                    .foregroundStyle(.secondary)
            }
        }
        .frame(width: 24, height: 24)
        .contentShape(Rectangle())
    }

    public var body: some View {
        if let create, !primary {
            Button(action: create) { glyph }
                .buttonStyle(.corptieInline)
                .focused($focused)
                .accessibilityLabel(label)
                .accessibilityValue(Text(verbatim: String(count)))
                .help(label)
        } else {
            glyph.allowsHitTesting(false)
        }
    }
}

/// Empty BOTs have a single create action. Search can pin histories open.
public struct BotChatHeader<Avatar: View>: View {
    private let title: String
    private let expanded: Bool
    private let count: Int
    private let toggle: (() -> Void)?
    private let create: (() -> Void)?
    private let avatar: Avatar
    private let hasUnread: Bool
    private let isProcessing: Bool
    private let isActive: Bool
    @State private var hovering = false
    @FocusState private var focused: Bool

    public init(title: String, expanded: Bool, count: Int, hasUnread: Bool, isProcessing: Bool, isActive: Bool, toggle: (() -> Void)?,
                create: (() -> Void)?, @ViewBuilder avatar: () -> Avatar) {
        self.title = title
        self.expanded = expanded
        self.count = count
        self.toggle = toggle
        self.create = create
        self.avatar = avatar()
        self.hasUnread = hasUnread
        self.isProcessing = isProcessing
        self.isActive = isActive
    }

    private var createLabel: Text { Text("New chat with \(title)", bundle: .module) }
    private var label: some View {
        HStack(spacing: 0) {
            ProjectOutlineDisclosureChevron(isExpanded: expanded)
                .opacity(count > 0 && toggle != nil ? 1 : 0)
                .accessibilityHidden(true)
            avatar.frame(width: ProjectOutlineMetrics.headerIconSize, height: ProjectOutlineMetrics.headerIconSize)
                .accessibilityHidden(true).allowsHitTesting(false)
            HStack(spacing: 6) {
                Text(verbatim: title).lineLimit(1).truncationMode(.tail)
                if !expanded && isProcessing {
                    TaskActivityIndicator(activity: .processing, isActive: isActive, runningColor: .green)
                }
                if !expanded && hasUnread { UnreadSessionDot(color: .blue) }
            }
            .padding(.leading, 8)
            .frame(maxWidth: .infinity, alignment: .leading)
            if count == 0 {
                OutlineGroupAction(count: count, hovering: hovering || focused, label: createLabel,
                                   primary: true, create: create)
            }
        }
        .frame(minHeight: ProjectOutlineMetrics.botHeaderHeight)
        .contentShape(Rectangle())
    }

    public var body: some View {
        HStack(spacing: 4) {
            if let action = count == 0 ? create : toggle {
                Button(action: action) { label }
                    .buttonStyle(.corptieRow)
                    .focused($focused)
                    .accessibilityLabel(count == 0 ? createLabel : Text(verbatim: title))
                    .accessibilityValue(count == 0 ? Text("") : (expanded ? Text("Expanded", bundle: .module) : Text("Collapsed", bundle: .module)))
                    .help(count == 0 ? createLabel : Text(verbatim: title))
            } else {
                label.foregroundStyle(count > 0 ? Color.primary : Color.secondary).help(title)
            }
            if count > 0 {
                OutlineGroupAction(count: count, hovering: hovering || focused, label: createLabel, create: create)
                    .fixedSize()
            }
        }
        .onHover { hovering = $0 }
        .onDisappear { hovering = false }
        .background(Color.primary.opacity(hovering && (create != nil || toggle != nil) ? 0.05 : 0),
                    in: RoundedRectangle(cornerRadius: 8, style: .continuous))
    }
}
#endif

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
