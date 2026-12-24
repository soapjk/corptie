import Foundation

/// Geometry of the owned native scroll view, not a SwiftUI lazy-stack estimate.
struct PadNativeTimelineGeometry: Equatable {
    let contentHeight: CGFloat
    let viewportHeight: CGFloat
    let topInset: CGFloat
    let bottomInset: CGFloat
    let offset: CGFloat

    var minimum: CGFloat { -topInset }
    var maximum: CGFloat { max(minimum, contentHeight - viewportHeight + bottomInset) }
    var remaining: CGFloat { max(0, maximum - min(maximum, max(minimum, offset))) }
    var isAtBottom: Bool { viewportHeight > 0 && remaining <= 0.5 }
    /// Holding space below the last row can absorb a small, transient shrink.
    /// It must never put the entire readable viewport below the actual stack.
    func readingExtentHidesContent(naturalHeight: CGFloat) -> Bool {
        viewportHeight > topInset + bottomInset && naturalHeight.isFinite &&
            naturalHeight >= 0 && naturalHeight <= offset + topInset
    }
    static func keyboardIntersectsWindow(frame: CGRect, bounds: CGRect) -> Bool {
        let intersection = bounds.intersection(frame)
        return !intersection.isNull && intersection.height > 1
    }
    func showsJump(hasMessages: Bool, keyboardVisible: Bool, keyboardChanging: Bool) -> Bool {
        hasMessages && viewportHeight > 0 && !keyboardVisible && !keyboardChanging && !isAtBottom
    }
}

/// A lazy layout can briefly report no rows between two valid passes. Confirm
/// the gap before moving anything, then allow at most one further repair until
/// a message returns or a new user interaction takes ownership.
@MainActor
final class PadTimelineVisibilityRecovery {
    enum Attempt { case restore, retry }
    private var pending: Task<Void, Never>?

    nonisolated static func isVisible(_ frame: CGRect, in viewport: CGRect) -> Bool {
        !frame.isEmpty && !frame.isInfinite && !viewport.isEmpty && !frame.intersection(viewport).isEmpty
    }

    func reset() {
        pending?.cancel()
        pending = nil
    }

    @discardableResult
    func schedule(repairIfStillMissing: @escaping @MainActor (Attempt) -> Bool) -> Task<Void, Never> {
        if let pending { return pending }
        let task = Task { [weak self] in
            for attempt in [Attempt.restore, .retry] {
                do { try await Task.sleep(for: .milliseconds(attempt == .restore ? 32 : 80)) }
                catch { return }
                guard !Task.isCancelled, self != nil else { return }
                guard repairIfStillMissing(attempt) else {
                    self?.reset()
                    return
                }
            }
            // Keep the completed task as the latch for this uninterrupted gap.
        }
        pending = task
        return task
    }
}
