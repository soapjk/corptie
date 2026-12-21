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
        if phoneGroup { return Self.phoneGroupInset + nesting }
        // On iPad, center the status indicator under the start of the project title.
        let groupInset = ProjectOutlineMetrics.disclosureChevronSize.width + PadOutlineMetrics.avatarSize
            - TaskActivityIndicator.size / 2
        return ProjectOutlineMetrics.rowSpacing + (grouped ? groupInset : 0) + nesting
    }

    private var separatorInset: CGFloat {
        if phoneGroup { return leadingInset(for: nextDepth ?? depth) }
        return titleLeadingInset(card: false)
    }

    func titleLeadingInset(card: Bool) -> CGFloat {
        let inset = leadingInset(for: depth)
        if phoneGroup || card { return inset }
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
                .font(tablet ? PadOutlineMetrics.sessionTitle : fonts.title)
                .multilineTextAlignment(.leading).lineLimit(!tablet && dynamicTypeSize.isAccessibilitySize ? 2 : 1)
            Spacer(minLength: 0)
            time().font(fonts.date).layoutPriority(1)
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    func phoneContent<Time: View, Status: View, Actions: View>(
        _ title: String, dynamicTypeSize: DynamicTypeSize,
        @ViewBuilder time: () -> Time,
        @ViewBuilder status: () -> Status,
        @ViewBuilder actions: () -> Actions
    ) -> some View {
        let fonts = PadPhoneTypography(dynamicTypeSize)
        let largeText = dynamicTypeSize.isAccessibilitySize
        let metadata = largeText ? AnyLayout(VStackLayout(alignment: .trailing, spacing: 0))
                                 : AnyLayout(HStackLayout(spacing: 6))
        return VStack(alignment: .leading, spacing: 0) {
            heading(title, dynamicTypeSize: dynamicTypeSize, time: time)

            metadata {
                status()
                    .font(fonts.preview)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
                actions().font(fonts.date)
            }
            .frame(minHeight: PadOutlineMetrics.minimumHeight)
        }
        .padding(.top, 10)
        .padding(.leading, leadingInset(for: depth))
        .padding(.trailing, Self.phoneGroupInset)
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
