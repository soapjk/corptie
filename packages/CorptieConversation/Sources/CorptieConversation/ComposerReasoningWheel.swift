import SwiftUI
#if os(macOS)
import AppKit
#elseif os(iOS)
import UIKit
#endif

enum ReasoningMotion {
    static func animation(reduceMotion: Bool) -> Animation? {
        #if os(macOS)
        reduceMotion ? nil : .easeOut(duration: 0.10)
        #else
        reduceMotion ? nil : .smooth(duration: 0.16)
        #endif
    }
}

/// Only the active label participates in layout. The offscreen rows can be
/// wider without reserving that space in the surrounding toolbar.
struct ComposerReasoningIndicator: View {
    let value: String
    let labels: [String]
    let height: CGFloat
    let fontSize: CGFloat
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        if (2...16).contains(labels.count), let index = labels.firstIndex(of: value) {
            Text(verbatim: value)
                .lineLimit(1)
                .hidden()
                .frame(minWidth: 2 * fontSize, minHeight: height, maxHeight: height)
                .overlay(alignment: .top) {
                    VStack(spacing: 0) {
                        ForEach(labels.indices, id: \.self) { i in
                            Text(verbatim: labels[i]).lineLimit(1).frame(height: height)
                        }
                    }
                    .fixedSize()
                    .offset(y: -height * CGFloat(index))
                    .id(labels)
                }
                .clipped()
                .animation(ReasoningMotion.animation(reduceMotion: reduceMotion), value: index)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(Text(verbatim: value))
        } else {
            Text(verbatim: value)
        }
    }
}

struct ReasoningWheelDelta {
    private var distance: CGFloat = 0
    private var lastTime: TimeInterval = 0

    mutating func step(y: CGFloat, precise: Bool, time: TimeInterval) -> Int? {
        guard y.isFinite, y != 0 else { return nil }
        if !precise || time - lastTime > 0.2 || y.sign != distance.sign { distance = 0 }
        lastTime = time
        if precise {
            distance += y
            guard abs(distance) >= 24 else { return nil }
            distance = 0
        }
        // Positive native deltas move content down. The strip moves down
        // when its index decreases. The OS already applies natural scrolling.
        return y > 0 ? -1 : 1
    }
}

public extension View {
    func composerReasoningWheel(enabled: Bool, step: @escaping (Int) -> Void) -> some View {
        modifier(ReasoningWheelModifier(active: enabled, step: step))
    }
}

private struct ReasoningWheelModifier: ViewModifier {
    @Environment(\.isEnabled) private var enabled
    let active: Bool
    let step: (Int) -> Void

    #if os(iOS)
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private func move(_ direction: Int) {
        withAnimation(ReasoningMotion.animation(reduceMotion: reduceMotion)) { step(direction) }
    }
    #endif

    func body(content: Content) -> some View {
        #if os(macOS)
        content.background {
            // ComposerReasoningIndicator animates the level locally.
            if enabled && active { WheelReader(step: step) }
        }
        #elseif os(iOS)
        if #available(iOS 18, *) {
            content.gesture(PointerWheel(enabled: enabled && active, step: move))
        } else { content }
        #else
        content
        #endif
    }
}

#if os(macOS)
private struct WheelReader: NSViewRepresentable {
    let step: (Int) -> Void

    func makeNSView(context: Context) -> ReasoningWheelView { ReasoningWheelView() }
    func updateNSView(_ view: ReasoningWheelView, context: Context) { view.step = step }
    static func dismantleNSView(_ view: ReasoningWheelView, coordinator: ()) { view.stop() }
}

/// Mounted only during hover. The SwiftUI button retains clicks and keyboard focus.
final class ReasoningWheelView: NSView {
    var step: ((Int) -> Void)?
    private var monitor: Any?
    private var delta = ReasoningWheelDelta()

    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        stop()
        guard window != nil else { return }
        monitor = NSEvent.addLocalMonitorForEvents(matching: .scrollWheel) { [weak self] event in
            self?.consume(event) == true ? nil : event
        }
    }

    func stop() {
        if let monitor { NSEvent.removeMonitor(monitor) }
        monitor = nil
        delta = ReasoningWheelDelta()
    }

    func consume(_ event: NSEvent) -> Bool {
        guard let window, window === event.window, !isHiddenOrHasHiddenAncestor,
              visibleRect.contains(convert(event.locationInWindow, from: nil)) else { return false }
        return handleWheel(event)
    }

    func handleWheel(_ event: NSEvent) -> Bool {
        guard event.type == .scrollWheel,
              event.modifierFlags.intersection([.command, .option, .control, .shift]).isEmpty,
              abs(event.scrollingDeltaY) > abs(event.scrollingDeltaX), let step else { return false }
        if !event.momentumPhase.isEmpty { return false }
        if !event.phase.intersection([.began, .cancelled, .ended]).isEmpty { delta = ReasoningWheelDelta() }
        if !event.phase.intersection([.cancelled, .ended]).isEmpty { return false }
        if let direction = delta.step(y: event.scrollingDeltaY, precise: event.hasPreciseScrollingDeltas,
                                      time: event.timestamp) { step(direction) }
        return true
    }
}
#elseif os(iOS)
@available(iOS 18, *)
private struct PointerWheel: UIGestureRecognizerRepresentable {
    let enabled: Bool
    let step: (Int) -> Void
    final class Coordinator { var delta = ReasoningWheelDelta() }
    func makeCoordinator(converter: CoordinateSpaceConverter) -> Coordinator { Coordinator() }

    func makeUIGestureRecognizer(context: Context) -> UIPanGestureRecognizer {
        let pan = UIPanGestureRecognizer()
        pan.allowedTouchTypes = []
        pan.allowedScrollTypesMask = .all
        pan.isEnabled = enabled
        pan.cancelsTouchesInView = false
        return pan
    }

    func updateUIGestureRecognizer(_ pan: UIPanGestureRecognizer, context: Context) {
        if pan.isEnabled != enabled { pan.isEnabled = enabled }
    }

    func handleUIGestureRecognizerAction(_ pan: UIPanGestureRecognizer, context: Context) {
        guard pan.state == .began || pan.state == .changed else { return }
        if pan.state == .began { context.coordinator.delta = ReasoningWheelDelta() }
        let shift = pan.translation(in: pan.view)
        pan.setTranslation(.zero, in: pan.view)
        guard abs(shift.y) > abs(shift.x) else { return }
        if let direction = context.coordinator.delta.step(y: shift.y, precise: true,
                                                          time: ProcessInfo.processInfo.systemUptime) {
            step(direction)
        }
    }
}
#endif
