import AppKit

/// AppKit owns knob geometry, tracking and layer fading. Only the capsule
/// pixels are drawn here, avoiding the inherited bitmap's asymmetric caps.
class ProjectOutlineThinScroller: ConsoleThinScroller {
    override func drawKnobSlot(in slotRect: NSRect, highlight flag: Bool) {}

    override func drawKnob() {
        let knob = rect(for: .knob)
        guard knob.width > 0, knob.height > 0 else { return }
        NSColor.secondaryLabelColor.withAlphaComponent(0.6).setFill()
        NSBezierPath(roundedRect: knob, xRadius: knob.width / 2, yRadius: knob.width / 2).fill()
    }
}

/// One local policy for all scrollable Project navigation surfaces.
@MainActor
enum ProjectNavigationScrollStyle {
    static let trailingClearance: CGFloat = 4

    /// Appearance only. Each pane retains its content insets, background and scrolling policy.
    static func configureIndicator(_ scroll: NSScrollView, forceOverlay: Bool) {
        if forceOverlay, scroll.scrollerStyle != .overlay { scroll.scrollerStyle = .overlay }
        if !(scroll.verticalScroller is ProjectOutlineThinScroller) {
            scroll.verticalScroller = ProjectOutlineThinScroller()
        }
        if !scroll.autohidesScrollers { scroll.autohidesScrollers = true }
    }

    static func configure(_ scroll: NSScrollView, allowsVerticalIndicator: Bool = true) {
        // A transitioning container owns this gate. Never temporarily enable
        // the indicator while applying the shared drawing/fading policy.
        if !allowsVerticalIndicator, scroll.hasVerticalScroller { scroll.hasVerticalScroller = false }
        configureIndicator(scroll, forceOverlay: true)
        if scroll.drawsBackground { scroll.drawsBackground = false }
        if scroll.contentView.drawsBackground { scroll.contentView.drawsBackground = false }
        if scroll.borderType != .noBorder { scroll.borderType = .noBorder }
        let insets = NSEdgeInsets(top: 0, left: 0, bottom: 0, right: trailingClearance)
        if scroll.scrollerInsets.top != 0 || scroll.scrollerInsets.left != 0
            || scroll.scrollerInsets.bottom != 0 || scroll.scrollerInsets.right != trailingClearance {
            scroll.scrollerInsets = insets
        }
        if scroll.hasVerticalScroller != allowsVerticalIndicator {
            scroll.hasVerticalScroller = allowsVerticalIndicator
        }
    }
}
