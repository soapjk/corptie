import SwiftUI
import CorptieClientCore
import CorptieConversation

/// Telegram iOS uses the closest supported body size, then rounds each
/// chat-list font down independently. The navigation bar stays at 17/13.
struct PadPhoneTypography {
    static let navigationTitle = Font.system(size: 17, weight: .semibold).monospacedDigit()
    static let navigationSubtitle = Font.system(size: 13)
    let bodySize: CGFloat

    init(_ size: DynamicTypeSize) {
        switch size {
        case .xSmall: bodySize = 14
        case .small: bodySize = 15
        case .medium: bodySize = 16
        case .large: bodySize = 17
        // 21 pt is equidistant from 19 and 23. The smaller size wins.
        case .xLarge, .xxLarge: bodySize = 19
        case .xxxLarge: bodySize = 23
        default: bodySize = 26
        }
    }

    var titleSize: CGFloat { floor(bodySize * 16 / 17) }
    var previewSize: CGFloat { floor(bodySize * 15 / 17) }
    var dateSize: CGFloat { floor(bodySize * 14 / 17) }
    var title: Font { .system(size: titleSize, weight: .semibold) }
    var preview: Font { .system(size: previewSize) }
    var date: Font { .system(size: dateSize) }

    static func message(_ role: ConversationSurfaceRole, isPhone: Bool, size: DynamicTypeSize) -> ConversationTypography {
        isPhone ? .chat(bodySize: Self(size).bodySize) : ConversationSkin.defaultSessionSkin.typography(for: role)
    }
}

/// Tablet project headers and session names scale together with Dynamic Type.
enum PadOutlineMetrics {
    static let projectTitle = Font.subheadline.weight(.medium)
    static let sessionTitle = Font.subheadline
    static let avatarSize: CGFloat = 24
    static let groupSpacing: CGFloat = 8
    static let minimumHeight: CGFloat = 44

    static func projectColor(_ scheme: ColorScheme) -> Color {
        .primary.opacity(scheme == .dark ? 0.88 : 0.78)
    }

    static func sessionColor(_ scheme: ColorScheme) -> Color {
        .primary.opacity(scheme == .dark ? 0.82 : 0.70)
    }
}

/// Keep the disclosure and its context menu out of the two action hit areas.
struct PadBotSectionHeader: View {
    let isPhone: Bool
    let expanded: Bool
    let searching: Bool
    let hasUnread: () -> Bool
    let canCollapse: () -> Bool
    let toggle: () -> Void
    let collapse: () -> Void
    let create: () -> Void
    let canCreateChat: () -> Bool
    let createChat: () -> Void

    var body: some View {
        HStack(spacing: 0) {
            disclosure
            Button(action: collapse) {
                Image(systemName: "chevron.up.2")
                    .font(.system(size: isPhone ? 15 : 14, weight: .semibold))
                    .frame(width: 44, height: 44).contentShape(Rectangle())
            }
            .buttonStyle(.corptieInline)
            .accessibilityLabel("全部收起")
            .accessibilityIdentifier("outline-collapse-bots")
            .disabled(searching || !expanded || !canCollapse())

            Button(action: create) {
                Image(systemName: "person.badge.plus")
                    .font(.system(size: isPhone ? 18 : 17, weight: .medium))
                    .frame(width: 44, height: 44).contentShape(Rectangle())
            }
            .buttonStyle(.corptieInline)
            .accessibilityLabel("新建 BOT")
            .accessibilityIdentifier("outline-create-bot")
        }
    }

    private var disclosure: some View {
        Button(action: toggle) {
            HStack(spacing: 5) {
                Text("BOT").font(.subheadline.weight(.semibold))
                Image(systemName: expanded || searching ? "chevron.down" : "chevron.right")
                    .font(.caption2.weight(.bold))
                if !expanded && !searching && hasUnread() { UnreadSessionDot() }
            }
            .foregroundStyle(.secondary)
            .padding(.leading, 8)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(ProjectOutlineRowButtonStyle())
        .projectOutlineRowFeedback(selected: false)
        .accessibilityLabel("BOT")
        .accessibilityValue(expanded || searching ? PadL10n("已展开") : PadL10n("已折叠"))
        .accessibilityIdentifier("outline-chat-header")
        .contextMenu {
            Button(action: createChat) { Label("新建 Chat", systemImage: "plus.bubble") }
                .disabled(!canCreateChat())
                .accessibilityIdentifier("outline-create-chat")
        }
    }
}

/// Read the notification index here so a badge change only invalidates the bell.
struct PadOutlineNotificationButton: View {
    let isPhone: Bool
    let hasUnread: () -> Bool
    let open: () -> Void

    var body: some View {
        let unread = hasUnread()
        Button(action: open) {
            if isPhone {
                Image(systemName: "bell").frame(width: 44, height: 44).contentShape(Rectangle())
            } else {
                PlatformProjectOutlineToolbarGlyph(symbol: "bell")
                    .frame(maxWidth: .infinity, maxHeight: .infinity).contentShape(Rectangle())
            }
        }
        .overlay(alignment: .topTrailing) {
            if unread {
                UnreadSessionDot(label: PadL10n("有未读通知"))
                    .padding(3).accessibilityHidden(true).allowsHitTesting(false)
            }
        }
        .accessibilityLabel("通知")
        .accessibilityValue(unread ? PadL10n("有未读通知") : "")
        .accessibilityIdentifier("outline-notifications")
    }
}

struct PadPhoneChildProgress: View {
    let hierarchy: TaskHierarchySummary?
    let count: Int
    let isActive: Bool

    var warning: String? {
        guard let hierarchy else { return nil }
        if let batch = hierarchy.reclamationBatch, batch.total > batch.completed {
            return hierarchy.disclosureSummary()
        }
        return (hierarchy.decisionChildCount ?? 0) > 0 ? hierarchy.disclosureSummary() : nil
    }

    var progress: String? { count > 0 ? "\(hierarchy?.completedChildCount ?? 0)/\(count)" : nil }

    var body: some View {
        HStack(spacing: 5) {
            if let warning {
                Text(warning).foregroundStyle(.orange)
            } else {
                if (hierarchy?.runningChildCount ?? 0) > 0 {
                    TaskActivityIndicator(activity: .processing, isActive: isActive, runningColor: .green)
                        .accessibilityHidden(true)
                }
                Text("子会话")
                if let progress { Text(progress) }
            }
        }
        .monospacedDigit()
    }
}

/// Keep content insets inside the primary button and all feedback outside it.
struct PadSessionListRow: ViewModifier {
    static let titleInset = TaskActivityIndicator.size + ProjectOutlineMetrics.rowSpacing
    static let avatarSize: CGFloat = 38
    static let phoneGroupInset: CGFloat = 16
    let grouped: Bool
    let selected: Bool
    let showsSeparator: Bool
    var tablet = false
    var depth = 0
    var showsProjectAvatar = false
    var nextDepth: Int?
    @Environment(\.pixelLength) private var pixelLength

    var phoneGroup: Bool { grouped && !tablet }

    private func leadingInset(for depth: Int) -> CGFloat {
        let nesting = CGFloat(min(depth, 6)) * ConsoleProjectOutlineMetrics.childIndent
        if grouped { return (tablet ? 37 : 46) + nesting }
        return ProjectOutlineMetrics.rowSpacing + nesting
    }

    private var separatorInset: CGFloat {
        if grouped { return leadingInset(for: nextDepth ?? depth) }
        return titleLeadingInset(card: false)
    }

    func titleLeadingInset(card: Bool) -> CGFloat {
        let inset = leadingInset(for: depth)
        if grouped || card { return inset }
        return inset + (showsProjectAvatar ? Self.avatarSize + ProjectOutlineMetrics.rowSpacing : Self.titleInset)
    }

    func label<Label: View>(@ViewBuilder _ content: () -> Label) -> some View {
        content()
            .padding(.leading, leadingInset(for: depth))
            .padding(.trailing, ProjectOutlineMetrics.rowSpacing)
            .frame(maxWidth: .infinity, minHeight: PadOutlineMetrics.minimumHeight, alignment: .leading)
            .contentShape(Rectangle())
    }

    /// Keep the title independent of the width of the child-session controls.
    func heading<Time: View>(_ title: String, dynamicTypeSize: DynamicTypeSize, @ViewBuilder time: () -> Time) -> some View {
        let fonts = PadPhoneTypography(dynamicTypeSize)
        return HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(title)
                .font(tablet ? .subheadline : .system(size: fonts.previewSize, weight: .medium))
                .multilineTextAlignment(.leading).lineLimit(!tablet && dynamicTypeSize.isAccessibilitySize ? 2 : 1)
            Spacer(minLength: 0)
            time().font(.caption).layoutPriority(1)
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    func groupedContent<Time: View, Status: View, Actions: View>(
        _ title: String, dynamicTypeSize: DynamicTypeSize,
        @ViewBuilder time: () -> Time,
        @ViewBuilder status: () -> Status,
        @ViewBuilder actions: () -> Actions
    ) -> some View {
        let largeText = dynamicTypeSize.isAccessibilitySize
        let metadata = largeText ? AnyLayout(VStackLayout(alignment: .trailing, spacing: 0))
                                 : AnyLayout(HStackLayout(spacing: 6))
        return VStack(alignment: .leading, spacing: 3) {
            heading(title, dynamicTypeSize: dynamicTypeSize, time: time)

            metadata {
                status()
                    .font(tablet ? .caption : .footnote)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
                actions().font(.caption)
            }
        }
        .padding(.vertical, 5)
        .frame(minHeight: tablet ? 48 : 55)
        .padding(.leading, leadingInset(for: depth))
        .padding(.trailing, tablet ? 12 : Self.phoneGroupInset)
    }

    func body(content: Content) -> some View {
        content
            .projectOutlineRowFeedback(selected: selected)
            .overlay(alignment: .topLeading) {
                if phoneGroup && depth > 0 {
                    Path { path in
                        path.move(to: .zero)
                        path.addLine(to: CGPoint(x: 0, y: 11))
                        path.addQuadCurve(to: CGPoint(x: 7, y: 18), control: CGPoint(x: 0, y: 18))
                        path.addLine(to: CGPoint(x: 11, y: 18))
                    }
                    .stroke(.tertiary, lineWidth: 1)
                    .frame(width: 11, height: 18)
                    .padding(.leading, leadingInset(for: depth) - 19)
                    .padding(.top, 6)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
                }
            }
            .overlay(alignment: .bottom) {
                if showsSeparator {
                    Rectangle()
                        .fill(.primary.opacity(phoneGroup ? 0.11 : 0.15))
                        .frame(height: pixelLength)
                        .padding(.leading, separatorInset)
                        .padding(.trailing, phoneGroup ? Self.phoneGroupInset : 0)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                }
            }
    }
}

/// Mobile surfaces target the latest iOS/iPadOS and use native system APIs.
extension View {
    /// Apply to each page *inside* the compact workspace's NavigationStack.
    /// Keep a single system background during a compact page transition.
    @ViewBuilder
    func padWorkspaceNavigationBackground() -> some View {
        #if os(iOS)
        containerBackground(.clear, for: .navigation)
        #else
        self
        #endif
    }

    @ViewBuilder
    func padGlassSurface<S: Shape>(
        in shape: S,
        tint: Color? = nil,
        interactive: Bool = false,
        fallbackUsesMaterial: Bool = true,
        variant: PlatformGlassVariant = .regular
    ) -> some View {
        platformGlassSurface(in: shape, tint: tint, interactive: interactive,
                             fallbackUsesMaterial: fallbackUsesMaterial, variant: variant)
    }
}
