import SwiftUI

#if os(macOS)
/// The count and creation target share a single slot. Keep the button mounted
/// for keyboard navigation and VoiceOver, even when the count is visible.
private struct OutlineGroupAction: View {
    let count: Int
    let hovering: Bool
    let label: Text
    let create: (() -> Void)?
    let primary: Bool
    @FocusState private var focused: Bool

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

    var body: some View {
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

/// The entire group owns hover. Title and whitespace share one action and
/// button style, while the trailing control can create independently.
public struct OutlineGroupHeader<Icon: View, Title: View, Status: View>: View {
    private let count: Int
    private let label: Text
    private let value: Text
    private let help: Text
    private let action: (() -> Void)?
    private let createLabel: Text
    private let create: (() -> Void)?
    private let createIsPrimary: Bool
    private let icon: Icon
    private let title: Title
    private let status: Status
    @State private var hovering = false
    @FocusState private var focused: Bool

    public init(count: Int, label: Text, value: Text, help: Text, action: (() -> Void)?,
                createLabel: Text, create: (() -> Void)?, createIsPrimary: Bool = false,
                @ViewBuilder icon: () -> Icon, @ViewBuilder title: () -> Title, @ViewBuilder status: () -> Status) {
        self.count = count
        self.label = label
        self.value = value
        self.help = help
        self.action = createIsPrimary ? create : action
        self.createLabel = createLabel
        self.create = create
        self.createIsPrimary = createIsPrimary
        self.icon = icon()
        self.title = title()
        self.status = status()
    }

    /// Empty BOTs have a single create action. Search can pin histories open.
    public init(botTitle: String, expanded: Bool, count: Int, toggle: (() -> Void)?, create: (() -> Void)?,
                @ViewBuilder icon: () -> Icon, @ViewBuilder status: () -> Status) where Title == Text {
        let name = Text(verbatim: botTitle)
        let createLabel = Text("New chat with \(botTitle)", bundle: .module)
        let label = count == 0 && create != nil ? createLabel : name
        let state = expanded ? Text("Expanded", bundle: .module) : Text("Collapsed", bundle: .module)
        self.init(count: count, label: label, value: count == 0 ? Text("") : state, help: label,
                  action: toggle, createLabel: createLabel, create: create,
                  createIsPrimary: count == 0, icon: icon, title: { name }, status: status)
    }

    private var titleContent: some View {
        HStack(spacing: ProjectOutlineMetrics.headerTitleSpacing) {
            icon.frame(width: ProjectOutlineMetrics.headerIconSize, height: ProjectOutlineMetrics.headerIconSize)
                .accessibilityHidden(true).allowsHitTesting(false)
            title.lineLimit(1)
        }
        .padding(.vertical, ProjectOutlineMetrics.headerPadding)
        .contentShape(Rectangle())
    }

    public var body: some View {
        ProjectOutlineHeaderRow(minimumHeight: ProjectOutlineMetrics.groupHeaderHeight, toggleExpanded: action) {
            if let action {
                Button(action: action) { titleContent }
                    .buttonStyle(ProjectOutlineTitleButtonStyle())
                    .focused($focused)
                    .accessibilityLabel(label)
                    .accessibilityValue(value)
                    .help(help)
            } else {
                titleContent.foregroundStyle(count > 0 ? Color.primary : Color.secondary).help(help)
            }
        } discussion: {
            status.fixedSize().layoutPriority(2)
        } actions: {
            OutlineGroupAction(count: count, hovering: hovering || focused, label: createLabel,
                               create: create, primary: createIsPrimary)
        }
        .padding(.trailing, 3)
        .onHover { hovering = $0 }
        .onDisappear { hovering = false }
        .background(Color.primary.opacity(hovering && (create != nil || action != nil) ? 0.05 : 0),
                    in: RoundedRectangle(cornerRadius: 8))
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
    private let toggleExpanded: (() -> Void)?
    private let title: Title
    private let discussion: Discussion
    private let actions: Actions

    public init(minimumHeight: CGFloat = 28, trailingDiscussion: Bool = false, toggleExpanded: (() -> Void)?,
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
            if let toggleExpanded {
                Button(action: toggleExpanded) {
                    Color.clear.contentShape(Rectangle())
                }
                .buttonStyle(ProjectOutlineTitleButtonStyle())
                .focusable(false)
                .accessibilityHidden(true)
            }
        }
        #if os(iOS)
        .projectOutlineRowFeedback(selected: false)
        #endif
    }
}
