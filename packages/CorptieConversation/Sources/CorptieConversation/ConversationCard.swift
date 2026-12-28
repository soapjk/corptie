import SwiftUI

public enum ConversationCardSurface: Sendable {
    case message
    case solidWhite
    case modelPicker
}

public enum ConversationCardToggle: Sendable {
    case rectangle, circle
}

private struct CardBody<Content: View>: View {
    let content: Content
    let surface: ConversationCardSurface

    @ViewBuilder var body: some View {
        #if os(iOS)
        if surface == .modelPicker {
            content
                .environment(\.colorScheme, .light)
                .background(Color.white)
                .clipShape(RoundedRectangle(cornerRadius: 32, style: .continuous))
        } else {
            opaqueCard
        }
        #else
        opaqueCard
        #endif
    }

    private var opaqueCard: some View {
        content
            .background(surface == .message ? WorkbenchCanvasSurface.defaultColor : Color.white)
            .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
    }
}

/// Only mount this button while there is a detail to present. Losing the
/// action removes both the card anchor and its local presentation state.
struct ConversationCardButton<Label: View, Detail: View>: View {
    @ViewBuilder let label: () -> Label
    @ViewBuilder let detail: (_ dismiss: @escaping () -> Void) -> Detail
    @State private var presented = false

    var body: some View {
        Button { presented = true } label: { label() }
            .buttonStyle(.corptieInline)
            .conversationCard(isPresented: $presented) {
                detail { presented = false }
            }
    }
}

public extension View {
    func conversationCard<Content: View>(isPresented: Binding<Bool>, anchor: UnitPoint? = nil,
                                         above: Bool = false, alignLeading: Bool = false,
                                         mobileAlignment: Alignment = .center,
                                         surface: ConversationCardSurface = .message,
                                         dismissOnDeactivate: (@MainActor () -> Bool)? = nil,
                                         toggle: ConversationCardToggle? = nil,
                                         onMobileDismiss: (() -> Void)? = nil,
                                         @ViewBuilder content: @escaping () -> Content) -> some View {
        #if os(macOS)
        background {
            if isPresented.wrappedValue {
                CardAnchor(presented: isPresented, point: anchor, above: above,
                           alignLeading: alignLeading, surface: surface,
                           dismissOnDeactivate: dismissOnDeactivate, toggle: toggle, content: content())
            }
        }
        #else
        let close = {
            if dismissOnDeactivate?() != false { isPresented.wrappedValue = false }
        }
        return fullScreenCover(isPresented: isPresented, onDismiss: onMobileDismiss) {
            ZStack(alignment: mobileAlignment) {
                Color.black.opacity(0.15).ignoresSafeArea()
                    .onTapGesture(perform: close)
                    .accessibilityHidden(true)
                CardBody(content: content(), surface: surface)
                    .contentShape(Rectangle())
                    .shadow(color: .black.opacity(0.16), radius: 10, y: 3)
                    .padding(surface == .modelPicker ? 12 : 10)
                Button("关闭", systemImage: "xmark", action: close)
                    .buttonStyle(.corptieInline)
                    .keyboardShortcut(.cancelAction)
                    .frame(width: 0, height: 0).clipped().opacity(0).accessibilityHidden(true)
            }
            .accessibilityAction(.escape, close)
            .presentationBackground(.clear)
        }
        #endif
    }
}

#if os(macOS)
import AppKit

/// Animate the child window's existing content layer about the *placed* edge.
/// The model stays at its final geometry for AppKit layout and keyboard focus.
enum CardMotion {
    static let key = "corptie.card"

    static func transform(scale: CGFloat, pivot: CGPoint) -> CATransform3D {
        var value = CATransform3DMakeScale(scale, scale, 1)
        value.m41 = pivot.x * (1 - scale)
        value.m42 = pivot.y * (1 - scale)
        return value
    }

    static func animation(opening: Bool, suggestion: Bool, pivot: CGPoint,
                          from: (scale: CGFloat, opacity: Float)? = nil) -> CAAnimationGroup {
        let duration = opening ? (suggestion ? 0.24 : 0.408) : 0.20
        let minimum: CGFloat = suggestion ? 0.82 : 0.42
        let movement: CABasicAnimation
        if opening {
            // Same physical response as TGUIKit's MenuBubbleSpring (ω 20, damping ratio 0.84).
            let spring = CASpringAnimation(keyPath: "transform")
            let frequency: CGFloat = suggestion ? 34 : 20
            spring.mass = 1
            spring.stiffness = frequency * frequency
            spring.damping = 2 * frequency * (suggestion ? 0.89 : 0.84)
            movement = spring
        } else {
            movement = CABasicAnimation(keyPath: "transform")
            movement.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
        }
        movement.fromValue = transform(scale: from?.scale ?? (opening ? minimum : 1), pivot: pivot)
        movement.toValue = transform(scale: opening ? 1 : minimum, pivot: pivot)
        movement.duration = duration
        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = from?.opacity ?? (opening ? Float(0) : Float(1))
        fade.toValue = opening ? 1 : 0
        fade.duration = opening ? (suggestion ? 0.095 : 0.06) : 0.09
        fade.beginTime = opening ? 0 : duration - fade.duration
        fade.fillMode = .both
        fade.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
        let group = CAAnimationGroup()
        group.animations = [movement, fade]
        group.duration = duration
        group.fillMode = .forwards
        group.isRemovedOnCompletion = opening
        return group
    }
}

enum CardPlacement {
    // Let the trigger's Button handle the entire click, including mouse-up.
    static func hitsToggle(_ location: CGPoint, in bounds: CGRect) -> Bool {
        let radius = min(bounds.width, bounds.height) / 2
        let dx = location.x - bounds.midX
        let dy = location.y - bounds.midY
        return radius > 0 && dx * dx + dy * dy <= radius * radius
    }

    static func frame(size: CGSize, anchor: CGRect, area: CGRect, above: Bool, alignLeading: Bool = false) -> CGRect {
        let bounds = area.insetBy(dx: 6, dy: 6)
        let width = min(size.width, bounds.width)
        let height = min(size.height, bounds.height)
        let top = bounds.maxY - anchor.maxY - 5
        let bottom = anchor.minY - bounds.minY - 5
        let useTop = above ? top >= height || top > bottom : bottom < height && top > bottom
        let y = useTop ? anchor.maxY + 5 : anchor.minY - height - 5
        let x = alignLeading ? anchor.minX : anchor.midX - width / 2
        return CGRect(x: min(max(bounds.minX, x), bounds.maxX - width),
                      y: min(max(bounds.minY, y), bounds.maxY - height), width: width, height: height)
    }
}

/// A child window keeps the card outside scroll clipping. Only live cards monitor events.
@MainActor
public final class ConversationCardPanel: NSPanel {
    // A SwiftUI anchor can be dismantled and recreated between two clicks.
    // Never retain a window or look up a presentation belonging to another owner.
    private static let closing = NSMapTable<NSWindow, ConversationCardPanel>.weakToWeakObjects()
    private weak var closingOwner: NSWindow?
    private var generation = 0
    private var pointAnchor = false
    private var pivot = CGPoint.zero
    private var anchorFrame = CGRect.zero
    var reduceMotion = false
    private var monitor: Any?
    private var onClose: (() -> Void)?
    fileprivate var dismissOnDeactivate: (@MainActor () -> Bool)? {
        // A card that handles deactivation itself must stay mounted through
        // the system prompt. Other cards keep NSPanel's normal behavior.
        didSet {
            if dismissOnDeactivate != nil { hidesOnDeactivate = false }
            else if oldValue != nil { hidesOnDeactivate = true }
        }
    }
    public override var canBecomeKey: Bool { !ignoresMouseEvents }

    public init() {
        super.init(contentRect: .zero, styleMask: [.borderless], backing: .buffered, defer: false)
        isReleasedWhenClosed = false
        isOpaque = false
        backgroundColor = .clear
        hasShadow = true
        animationBehavior = .none
    }

    public func show<Content: View>(_ content: Content, at view: NSView, point: UnitPoint? = nil,
                                    above: Bool = false, alignLeading: Bool = false,
                                    surface: ConversationCardSurface = .message, toggle: ConversationCardToggle? = nil, dismiss: (() -> Void)? = nil) {
        guard let owner = view.window, let screen = owner.screen else { return }
        let retiring = Self.closing.object(forKey: owner)
        let previous = retiring?.presentation
        let previousAnchor = retiring?.anchorFrame
        retiring?.finishClosing()
        onClose = dismiss
        let root = CardBody(content: content, surface: surface)
        if let host = contentView as? NSHostingView<CardBody<Content>> {
            host.rootView = root
        } else {
            let host = NSHostingView(rootView: root)
            host.sizingOptions = [.intrinsicContentSize]
            host.wantsLayer = true
            contentView = host
        }
        var anchor = owner.convertToScreen(view.convert(view.bounds, to: nil))
        if let point {
            anchor = CGRect(x: anchor.minX + point.x * anchor.width,
                            y: anchor.maxY - point.y * anchor.height, width: 0, height: 0)
        }
        let frame = CardPlacement.frame(size: contentView?.intrinsicContentSize ?? .zero, anchor: anchor,
                                        area: screen.visibleFrame, above: above, alignLeading: alignLeading)
        let moved = self.frame != frame || anchor != anchorFrame
        if self.frame != frame { setFrame(frame, display: false) }
        anchorFrame = anchor
        pointAnchor = point != nil
        if moved, let host = contentView, let layer = host.layer {
            // Conversion through the hosting view handles flipped coordinates and screen edges.
            let center = convertPoint(fromScreen: CGPoint(x: anchor.midX, y: anchor.midY))
            let p = host.convert(center, from: nil)
            let size = frame.size
            pivot = CGPoint(x: min(size.width, max(0, p.x)) - size.width * layer.anchorPoint.x,
                            y: min(size.height, max(0, p.y)) - size.height * layer.anchorPoint.y)
            layer.removeAnimation(forKey: CardMotion.key)
        }
        if reduceMotion { contentView?.layer?.removeAnimation(forKey: CardMotion.key) }
        guard monitor == nil else { return }
        if allowsMotion(owner), let layer = contentView?.layer {
            let from = previousAnchor == anchor ? previous : nil
            layer.add(CardMotion.animation(opening: true, suggestion: pointAnchor, pivot: pivot, from: from),
                      forKey: CardMotion.key)
        }
        owner.addChildWindow(self, ordered: .above)
        if point == nil { makeKeyAndOrderFront(nil) } else { orderFront(nil) }
        NotificationCenter.default.addObserver(self, selector: #selector(deactivated),
            name: NSApplication.didResignActiveNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(deactivated),
            name: NSWindow.willCloseNotification, object: owner)
        monitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown, .keyDown]) { [weak self, weak owner, weak view] event in
            // A project settings sheet owns Escape and pointer events until it closes.
            guard let self, self.attachedSheet == nil else { return event }
            if event.type == .keyDown {
                // Key-window promotion can lag behind delivery to the hosted search field.
                if event.keyCode == 53, event.window === self || self.isKeyWindow
                    || (point != nil && event.window === owner) {
                    self.close()
                    return nil
                }
            } else if event.window !== self && event.window?.parent !== self {
                if let toggle, event.type == .leftMouseDown, let owner, event.window === owner,
                   let view, view.window === owner {
                    let location = view.convert(event.locationInWindow, from: nil)
                    if toggle == .circle ? CardPlacement.hitsToggle(location, in: view.bounds) : view.bounds.contains(location) {
                        return event
                    }
                }
                self.close()
            }
            return event
        }
    }

    @objc private func deactivated(_ notification: Notification) {
        if notification.name == NSApplication.didResignActiveNotification,
           attachedSheet != nil || dismissOnDeactivate?() == false { return }
        dismiss(animated: false)
    }

    public override func close() {
        dismiss(animated: true)
    }

    private func allowsMotion(_ owner: NSWindow) -> Bool {
        !reduceMotion && owner.isVisible && !owner.inLiveResize && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
    }

    private var presentation: (scale: CGFloat, opacity: Float)? {
        guard let layer = contentView?.layer?.presentation() else { return nil }
        return (layer.transform.m11, layer.opacity)
    }

    private func dismiss(animated: Bool) {
        guard !ignoresMouseEvents else {
            if !animated { finishClosing() }
            return
        }
        if let monitor { NSEvent.removeMonitor(monitor) }
        monitor = nil
        let owner = parent
        let restoreFocus = isKeyWindow
        let callback = onClose
        onClose = nil
        dismissOnDeactivate = nil
        owner?.removeChildWindow(self)
        // Release interaction immediately. Cursor suggestions and sheets must disappear synchronously.
        if animated, !pointAnchor, attachedSheet == nil, isVisible, let owner, allowsMotion(owner),
           let layer = contentView?.layer {
            Self.closing.object(forKey: owner)?.finishClosing()
            Self.closing.setObject(self, forKey: owner)
            closingOwner = owner
            ignoresMouseEvents = true
            let token = generation
            let animation = CardMotion.animation(opening: false, suggestion: false, pivot: pivot, from: presentation)
            CATransaction.begin()
            CATransaction.setCompletionBlock { [self] in
                MainActor.assumeIsolated {
                    if generation == token { finishClosing() }
                }
            }
            layer.add(animation, forKey: CardMotion.key)
            CATransaction.commit()
        } else {
            finishClosing()
        }
        if restoreFocus && owner?.isVisible == true { owner?.makeKey() }
        callback?()
    }

    private func finishClosing() {
        generation &+= 1
        if let closingOwner { Self.closing.removeObject(forKey: closingOwner) }
        closingOwner = nil
        NotificationCenter.default.removeObserver(self, name: NSApplication.didResignActiveNotification, object: nil)
        NotificationCenter.default.removeObserver(self, name: NSWindow.willCloseNotification, object: nil)
        contentView?.layer?.removeAnimation(forKey: CardMotion.key)
        super.close()
        contentView = nil
        ignoresMouseEvents = false
    }

    fileprivate func detach() {
        onClose = nil
        close()
    }
}

private final class AnchorView: NSView {
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
}

private struct CardAnchor<Content: View>: NSViewRepresentable {
    @Binding var presented: Bool
    let point: UnitPoint?
    let above: Bool
    let alignLeading: Bool
    let surface: ConversationCardSurface
    let dismissOnDeactivate: (@MainActor () -> Bool)?
    let toggle: ConversationCardToggle?
    let content: Content

    func makeCoordinator() -> ConversationCardPanel { ConversationCardPanel() }
    func makeNSView(context: Context) -> NSView { AnchorView() }

    func updateNSView(_ view: NSView, context: Context) {
        let panel = context.coordinator
        let environment = context.environment
        DispatchQueue.main.async { [weak view, weak panel] in
            guard let view, presented else { return }
            panel?.reduceMotion = environment.accessibilityReduceMotion
            panel?.dismissOnDeactivate = dismissOnDeactivate
            panel?.show(content.environment(\.self, environment), at: view, point: point, above: above,
                        alignLeading: alignLeading, surface: surface, toggle: toggle) {
                presented = false
            }
        }
    }

    static func dismantleNSView(_ view: NSView, coordinator: ConversationCardPanel) {
        coordinator.detach()
    }
}
#endif
