import SwiftUI
import CorptieConversation

/// Keep the separator in the title column, clear of the activity indicator.
struct PadSessionListRow: ViewModifier {
    static let titleInset = TaskActivityIndicator.size + ProjectOutlineMetrics.rowSpacing
    let grouped: Bool
    let selected: Bool
    let showsSeparator: Bool
    @Environment(\.pixelLength) private var pixelLength

    func body(content: Content) -> some View {
        let leading = ProjectOutlineMetrics.rowSpacing + (grouped ? ConsoleProjectOutlineMetrics.childIndent : 0)
        content
            .padding(.leading, leading)
            .padding(.trailing, ProjectOutlineMetrics.rowSpacing)
            .background {
                if selected {
                    Color.indigo.opacity(0.13)
                        .overlay(alignment: .leading) { Color.indigo.frame(width: 3) }
                }
            }
            .overlay(alignment: .bottom) {
                if showsSeparator {
                    Rectangle()
                        .fill(.primary.opacity(0.15))
                        .frame(height: pixelLength)
                        .padding(.leading, leading + Self.titleInset)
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
