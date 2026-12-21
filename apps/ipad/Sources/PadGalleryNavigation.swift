import Foundation

enum PadGalleryNavigation {
    enum Gesture { case page, dismiss, pan, ignore }

    // Decide once when a pan begins. A zoomed photo owns the whole gesture.
    static func gesture(velocity: CGPoint, zoomed: Bool) -> Gesture {
        if zoomed { return .pan }
        if abs(velocity.x) > abs(velocity.y) { return .page }
        return velocity.y > abs(velocity.x) ? .dismiss : .ignore
    }

    static func shouldDismiss(distance: CGFloat, velocity: CGFloat) -> Bool {
        distance >= 120 || (distance >= 48 && velocity > 800)
    }

    static func previewIndices(selection: Int, count: Int) -> Range<Int> {
        max(0, selection - 1)..<min(count, selection + 2)
    }
}
