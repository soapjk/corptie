import AppKit
import SwiftUI

/// Desktop workbench geometry shared by the native transcript and SwiftUI composer.
enum WorkbenchStyle {
    static let readingWidth: CGFloat = 760
    /// Narrowest gutter left on each side of the text lane. Wide viewports
    /// centre the lane and grow this gutter; narrow ones clamp it here.
    static let readingInset: CGFloat = 20
    static let canvas = Color(nsColor: .textBackgroundColor)
    static let sidebarColor = adaptive(light: 0.985, dark: 0.115)
    static let projectColumnColor = adaptive(light: 0.980, dark: 0.15)
    static let navigationColor = adaptive(light: 0.965, dark: 0.095)
    static let sidebarControlTint = NSColor(name: nil) { appearance in
        let white: CGFloat
        switch appearance.bestMatch(from: [.accessibilityHighContrastDarkAqua, .accessibilityHighContrastAqua, .darkAqua, .aqua]) {
        case .accessibilityHighContrastDarkAqua: white = 1
        case .accessibilityHighContrastAqua: white = 0
        case .darkAqua: white = 174 / 255
        default: white = 119 / 255
        }
        return NSColor(srgbRed: white, green: white, blue: white, alpha: 1)
    }

    static func lane(viewportWidth: CGFloat) -> CGRect {
        let viewport = max(0, viewportWidth.isFinite ? viewportWidth : 0)
        let inset = readingInset
        let width = min(readingWidth, max(0, viewport - inset * 2))
        return CGRect(x: (viewport - width) / 2, y: 0, width: width, height: 0)
    }

    private static func adaptive(light: CGFloat, dark: CGFloat) -> Color {
        Color(nsColor: NSColor(name: nil) { appearance in
            NSColor(white: appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? dark : light, alpha: 1)
        })
    }
}


/// One horizontal layout for the checklist and input dock.
struct WorkbenchReadingLane: ViewModifier {
    let compact: Bool
    func body(content: Content) -> some View {
        content.frame(maxWidth: compact ? .infinity : WorkbenchStyle.readingWidth)
            .padding(.horizontal, compact ? 0 : WorkbenchStyle.readingInset)
            .frame(maxWidth: .infinity)
    }
}

/// On standard pages the native transcript owns the *whole* detail width. The
/// centred reading lane is applied to its table by
/// `AppKitChatTimelineCoordinator`, which keeps the trailing gutter free for
/// the overlay scroller instead of letting the indicator paint over the last
/// message card. Compact/floating pages keep their narrow, full-width table.
struct WorkbenchTimelineViewport: ViewModifier {
    func body(content: Content) -> some View {
        content.frame(maxWidth: .infinity)
    }
}
