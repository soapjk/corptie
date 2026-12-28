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

/// Screen and canvas both use AppKit's bottom-left origin. Only the hosting
/// layer moves. A three-point gutter keeps its near edge inside the window.
enum CardMotion {
    static let key = "corptie.card"
    static let travel: CGFloat = 3
    typealias Sample = (offset: CGFloat, opacity: Float)

    static func offset(frame: CGRect, anchor: CGRect) -> CGFloat {
        if frame.minY - anchor.maxY >= 4 { return -travel }
        if anchor.minY - frame.maxY >= 4 { return travel }
        return 0
    }

    static func animation(opening: Bool, suggestion: Bool, offset: CGFloat,
                          from: Sample? = nil) -> CAAnimationGroup {
        let start: Sample = from ?? (offset: opening ? offset : 0, opacity: opening ? 0 : 1)
        let end: Sample = opening ? (0, 1) : (offset, 0)
        let fade = CABasicAnimation(keyPath: "opacity")
        fade.fromValue = start.opacity
        fade.toValue = end.opacity
        fade.duration = (opening ? (suggestion ? 0.08 : 0.11) : 0.09) * Double(abs(end.opacity - start.opacity))
        fade.timingFunction = opening ? CAMediaTimingFunction(controlPoints: 0, 0, 0.38, 0.9)
                                      : CAMediaTimingFunction(name: .linear)
        fade.fillMode = .both
        let group = CAAnimationGroup()
        group.animations = [fade]
        group.duration = fade.duration
        if !suggestion, offset != 0, start.offset != end.offset {
            let slide = CABasicAnimation(keyPath: "position.y")
            slide.isAdditive = true
            slide.fromValue = start.offset
            slide.toValue = end.offset
            slide.duration = (opening ? 0.15 : 0.09) * Double(abs(start.offset - end.offset) / travel)
            slide.timingFunction = opening ? CAMediaTimingFunction(controlPoints: 0.2, 0.65, 0.3, 1)
                                           : CAMediaTimingFunction(controlPoints: 0.2, 0, 1, 0.9)
            slide.fillMode = .both
            group.animations = [slide, fade]
            group.duration = max(slide.duration, fade.duration)
        }
        group.fillMode = .forwards
        group.isRemovedOnCompletion = opening
        return group
    }
}

private final class CardCanvas: NSView {
    override func hitTest(_ point: NSPoint) -> NSView? {
        // Neither the transparent gutter nor the vacated edge accepts a click.
        guard let host = subviews.first else { return nil }
        let visible = host.layer?.presentation()?.frame ?? host.frame
        guard visible.contains(point) else { return nil }
        return host.hitTest(CGPoint(x: point.x, y: point.y + host.frame.minY - visible.minY))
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
    private var slideOffset: CGFloat = 0
    private var cardLayer: CALayer? { contentView?.subviews.first?.layer }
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
        let previousOffset = retiring?.slideOffset
        retiring?.finishClosing()
        onClose = dismiss
        let root = CardBody(content: content, surface: surface)
        let host: NSHostingView<CardBody<Content>>
        if let existing = contentView?.subviews.first as? NSHostingView<CardBody<Content>> {
            host = existing
            host.rootView = root
        } else {
            let canvas = CardCanvas(frame: .zero)
            canvas.wantsLayer = true
            host = NSHostingView(rootView: root)
            host.sizingOptions = [.intrinsicContentSize]
            host.wantsLayer = true
            canvas.addSubview(host)
            contentView = canvas
        }
        var anchor = owner.convertToScreen(view.convert(view.bounds, to: nil))
        if let point {
            anchor = CGRect(x: anchor.minX + point.x * anchor.width,
                            y: anchor.maxY - point.y * anchor.height, width: 0, height: 0)
        }
        let frame = CardPlacement.frame(size: host.intrinsicContentSize, anchor: anchor,
                                        area: screen.visibleFrame, above: above, alignLeading: alignLeading)
        let moving = allowsMotion(owner)
        let offset = point == nil && moving ? CardMotion.offset(frame: frame, anchor: anchor) : 0
        let bounds = frame.union(frame.offsetBy(dx: 0, dy: offset))
        let moved = self.frame != bounds || anchor != anchorFrame || slideOffset != offset
        if self.frame != bounds { setFrame(bounds, display: false) }
        let target = CGRect(x: 0, y: frame.minY - bounds.minY, width: frame.width, height: frame.height)
        if host.frame != target { host.frame = target }
        anchorFrame = anchor
        pointAnchor = point != nil
        slideOffset = offset
        if moved || !moving { host.layer?.removeAnimation(forKey: CardMotion.key) }
        guard monitor == nil else { return }
        if moving, let layer = host.layer {
            let from = previousAnchor == anchor && previousOffset == offset ? previous : nil
            let animation = CardMotion.animation(opening: true, suggestion: pointAnchor, offset: offset, from: from)
            if animation.duration > 0 { layer.add(animation, forKey: CardMotion.key) }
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

    private var presentation: CardMotion.Sample? {
        guard let layer = cardLayer, let current = layer.presentation() else { return nil }
        return (current.position.y - layer.position.y, current.opacity)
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
           let layer = cardLayer {
            let animation = CardMotion.animation(opening: false, suggestion: false, offset: slideOffset, from: presentation)
            if animation.duration > 0 {
                animateClosing(animation, on: layer, owner: owner)
            } else {
                finishClosing()
            }
        } else {
            finishClosing()
        }
        if restoreFocus && owner?.isVisible == true { owner?.makeKey() }
        callback?()
    }

    private func animateClosing(_ animation: CAAnimationGroup, on layer: CALayer, owner: NSWindow) {
        Self.closing.object(forKey: owner)?.finishClosing()
        Self.closing.setObject(self, forKey: owner)
        closingOwner = owner
        ignoresMouseEvents = true
        let token = generation
        CATransaction.begin()
        CATransaction.setCompletionBlock { [self] in
            MainActor.assumeIsolated {
                if generation == token { finishClosing() }
            }
        }
        layer.add(animation, forKey: CardMotion.key)
        CATransaction.commit()
    }

    private func finishClosing() {
        generation &+= 1
        if let closingOwner { Self.closing.removeObject(forKey: closingOwner) }
        closingOwner = nil
        NotificationCenter.default.removeObserver(self, name: NSApplication.didResignActiveNotification, object: nil)
        NotificationCenter.default.removeObserver(self, name: NSWindow.willCloseNotification, object: nil)
        cardLayer?.removeAnimation(forKey: CardMotion.key)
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
