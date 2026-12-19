import SwiftUI
import CorptieConversation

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

/// Keep content insets inside the primary button and all feedback outside it.
struct PadSessionListRow: ViewModifier {
    static let titleInset = TaskActivityIndicator.size + ProjectOutlineMetrics.rowSpacing
    static let avatarSize: CGFloat = 38
    let grouped: Bool
    let selected: Bool
    let showsSeparator: Bool
    var tablet = false
    var depth = 0
    var showsProjectAvatar = false
    @Environment(\.pixelLength) private var pixelLength

    private var leading: CGFloat {
        // On iPad, center the status indicator under the start of the project title.
        let groupInset = tablet
            ? ProjectOutlineMetrics.disclosureChevronSize.width + PadOutlineMetrics.avatarSize - TaskActivityIndicator.size / 2
            : ConsoleProjectOutlineMetrics.childIndent
        return ProjectOutlineMetrics.rowSpacing + (grouped ? groupInset : 0)
            + CGFloat(min(depth, 6)) * ConsoleProjectOutlineMetrics.childIndent
    }

    func label<Label: View>(@ViewBuilder _ content: () -> Label) -> some View {
        content()
            .padding(.leading, leading)
            .padding(.trailing, ProjectOutlineMetrics.rowSpacing)
            .frame(maxWidth: .infinity, minHeight: PadOutlineMetrics.minimumHeight, alignment: .leading)
            .contentShape(Rectangle())
    }

    func body(content: Content) -> some View {
        content
            .projectOutlineRowFeedback(selected: selected)
            .overlay(alignment: .bottom) {
                if showsSeparator {
                    Rectangle()
                        .fill(.primary.opacity(0.15))
                        .frame(height: pixelLength)
                        .padding(.leading, leading + (showsProjectAvatar
                            ? Self.avatarSize + ProjectOutlineMetrics.rowSpacing : Self.titleInset))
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
