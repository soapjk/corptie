import AppKit

/// AppKit owns knob geometry, tracking and layer fading. Only the capsule
/// pixels are drawn here, avoiding the inherited bitmap's asymmetric caps.
class ProjectOutlineThinScroller: ConsoleThinScroller {
    fileprivate var overlayPending = false

    override func drawKnobSlot(in slotRect: NSRect, highlight flag: Bool) {}

    override func drawKnob() {
        let knob = rect(for: .knob)
        guard knob.width > 0, knob.height > 0 else { return }
        NSColor.secondaryLabelColor.withAlphaComponent(0.6).setFill()
        NSBezierPath(roundedRect: knob, xRadius: knob.width / 2, yRadius: knob.width / 2).fill()
    }
}

/// Shared by the workbench, main sidebar and secondary navigation columns.
@MainActor
enum ProjectNavigationScrollStyle {
    static let trailingClearance: CGFloat = 4

    /// Appearance only. Each pane retains its content insets, background and scrolling policy.
    static func configureIndicator(_ scroll: NSScrollView) {
        let thumb = (scroll.verticalScroller as? ProjectOutlineThinScroller) ?? ProjectOutlineThinScroller()
        if scroll.verticalScroller !== thumb { scroll.verticalScroller = thumb }
        if thumb.controlSize != .small { thumb.controlSize = .small }
        if !scroll.autohidesScrollers { scroll.autohidesScrollers = true }
        guard scroll.scrollerStyle != .overlay else { return }
        // Changing a SwiftUI outline's viewport during disclosure can re-enter layout.
        // Only a legacy-style list needs a correction after the current layout pass.
        if scroll.documentView is NSOutlineView, !(scroll is ProjectOutlineScrollView) {
            guard !thumb.overlayPending else { return }
            thumb.overlayPending = true
            DispatchQueue.main.async { [weak scroll, weak thumb] in
                guard let thumb else { return }
                thumb.overlayPending = false
                guard let scroll, scroll.window != nil, scroll.hasVerticalScroller,
                      scroll.verticalScroller === thumb, scroll.scrollerStyle != .overlay else { return }
                scroll.scrollerStyle = .overlay
            }
        } else {
            scroll.scrollerStyle = .overlay
        }
    }

    static func configure(_ scroll: NSScrollView, allowsVerticalIndicator: Bool = true) {
        // A transitioning container owns this gate. Never temporarily enable
        // the indicator while applying the shared drawing/fading policy.
        // AppKit may reinstall its preferred scroller when the disclosure
        // finishes. Apply the overlay style to the resulting scroller.
        if scroll.hasVerticalScroller != allowsVerticalIndicator {
            scroll.hasVerticalScroller = allowsVerticalIndicator
        }
        configureIndicator(scroll)
        if scroll.drawsBackground { scroll.drawsBackground = false }
        if scroll.contentView.drawsBackground { scroll.contentView.drawsBackground = false }
        if scroll.borderType != .noBorder { scroll.borderType = .noBorder }
        let insets = NSEdgeInsets(top: 0, left: 0, bottom: 0, right: trailingClearance)
        if scroll.scrollerInsets.top != 0 || scroll.scrollerInsets.left != 0
            || scroll.scrollerInsets.bottom != 0 || scroll.scrollerInsets.right != trailingClearance {
            scroll.scrollerInsets = insets
        }
    }
}
