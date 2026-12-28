#if os(macOS)
import AppKit
import QuartzCore
import SwiftUI

/// Mount as a background only while the control is waiting. The label retains
/// its native sizing and contrast, independent of the moving layer.
public struct ConsoleActivitySweep: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public init() {}

    public var body: some View {
        ActivitySweepLayer(reduceMotion: reduceMotion)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
    }
}

private struct ActivitySweepLayer: NSViewRepresentable {
    let reduceMotion: Bool

    func makeNSView(context: Context) -> ActivitySweepLayerView {
        ActivitySweepLayerView(reduceMotion: reduceMotion)
    }

    func updateNSView(_ view: ActivitySweepLayerView, context: Context) {
        view.reduceMotion = reduceMotion
    }

    static func dismantleNSView(_ view: ActivitySweepLayerView, coordinator: ()) {
        view.stopObservingWindow()
        view.reduceMotion = true
    }

    func sizeThatFits(_ proposal: ProposedViewSize, nsView: ActivitySweepLayerView, context: Context) -> CGSize? {
        guard let width = proposal.width, let height = proposal.height,
              width.isFinite, height.isFinite else { return nil }
        return CGSize(width: width, height: height)
    }
}

final class ActivitySweepLayerView: ProjectActivityFlowView {
    private let band = CAGradientLayer()
    private static let key = "corptie.activity.sweep"
    private var renderedSize = CGSize.zero
    private var isAnimating = false
    var reduceMotion: Bool {
        didSet {
            if oldValue != reduceMotion { updatePlaybackState() }
        }
    }

    init(reduceMotion: Bool) {
        self.reduceMotion = reduceMotion
        super.init(frame: .zero)
        wantsLayer = true
        layer = CALayer()
        layer?.masksToBounds = true
        layer?.cornerRadius = 5
        band.startPoint = CGPoint(x: 0, y: 0.5)
        band.endPoint = CGPoint(x: 1, y: 0.5)
        band.opacity = 0.46
        layer?.addSublayer(band)
        applyPalette()
    }

    required init?(coder: NSCoder) { nil }

    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        applyPalette()
    }

    private func applyPalette() {
        let colors = Self.palette
        guard let first = colors.first, let last = colors.last else { return }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        layer?.backgroundColor = NSColor.systemGray.withAlphaComponent(0.12).cgColor
        band.colors = ([first.withAlphaComponent(0)] + colors + [last.withAlphaComponent(0)]).map(\.cgColor)
        CATransaction.commit()
    }

    override func layout() {
        super.layout()
        // Visibility is driven by native notifications. Don't query the hosting
        // view's visible rect again on each layout of an unchanged button.
        if renderedSize != bounds.size { updatePlaybackState() }
    }

    override func updatePlaybackState() {
        let running = !reduceMotion && hasVisibleWindow && !isHiddenOrHasHiddenAncestor
            && !bounds.isEmpty && (enclosingScrollView == nil || !visibleRect.isEmpty)
        guard renderedSize != bounds.size || isAnimating != running else { return }
        renderedSize = bounds.size
        isAnimating = running
        let width = min(22, max(10, bounds.width * 0.26))
        // A centred, stationary band also signals a pending change with Reduce Motion.
        let frame = CGRect(x: running ? -width : (bounds.width - width) / 2,
                           y: 0, width: width, height: bounds.height)
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        defer { CATransaction.commit() }
        band.removeAnimation(forKey: Self.key)
        band.frame = frame
        guard running else { return }
        let travel = bounds.width + width
        let sweep = Self.translation(by: travel, duration: 1.05)
        // Show the leading half on the first frame, even for short requests.
        sweep.timeOffset = sweep.duration * width / (2 * travel)
        band.add(sweep, forKey: Self.key)
    }
}
#endif
