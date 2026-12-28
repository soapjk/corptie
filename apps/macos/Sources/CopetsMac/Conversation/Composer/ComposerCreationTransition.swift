import AppKit
import SwiftUI
import Observation

/// One-shot cross-host handoff. No resize observer, display link or retained page snapshot.
@MainActor @Observable
final class ComposerCreationTransition {
    static let shared = ComposerCreationTransition()
    static let duration = 0.48
    static let revealDuration = 0.135
    static let finishDuration = 0.09
    var concealedSessionID: String?
    @ObservationIgnored weak var source: NSView?
    @ObservationIgnored weak var canvas: NSView?
    @ObservationIgnored weak var editor: NSView?
    @ObservationIgnored private weak var toolbar: NSView?
    @ObservationIgnored weak var title: NSView?
    @ObservationIgnored weak var footer: NSView?
    @ObservationIgnored private var overlays: [NSImageView] = []
    @ObservationIgnored private weak var root: NSView?
    @ObservationIgnored private var generation = 0
    @ObservationIgnored private var startedAt: CFTimeInterval?

    func begin(sessionID: String) {
        guard !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion,
              let source, let window = source.window, window.isVisible, !window.inLiveResize, let root = window.contentView,
              let canvas, canvas.window === window, !canvas.isHiddenOrHasHiddenAncestor, !canvas.bounds.isEmpty,
              !source.isHiddenOrHasHiddenAncestor, !source.bounds.isEmpty else { return }
        if let anchor = source as? ComposerTransitionAnchor.Anchor, anchor.requestID != sessionID { return }
        if let anchor = canvas as? ComposerTransitionAnchor.Anchor, anchor.requestID != sessionID { return }
        cancel()
        let frame = source.convert(source.bounds, to: root)
        guard root.bounds.contains(frame) else { return }
        self.root = canvas
        // The prompt and attachments belong to the first row. Never stretch or
        // capture them. Only the empty chrome changes size during the handoff.
        let shell = PassThroughImage(frame: frame)
        shell.onResize = { [weak self, weak shell] in
            guard let self, let shell, self.overlays.first === shell else { return }
            self.cancel()
        }
        shell.wantsLayer = true
        shell.layer?.backgroundColor = NSColor.white.cgColor
        shell.layer?.cornerRadius = 20
        shell.layer?.cornerCurve = .continuous
        overlays = [shell]
        if let editor, editor.window === window {
            let body = editor.convert(editor.bounds, to: root)
            let strip = CGRect(x: frame.minX, y: root.isFlipped ? body.maxY : frame.minY,
                                width: frame.width, height: root.isFlipped ? frame.maxY - body.maxY : body.minY - frame.minY)
            if strip.size.height > 0, strip.height < frame.height, let bar = snapshot(strip, in: root) {
                toolbar = bar
                overlays.append(bar)
            }
        }
        for decoration in [title, footer].compactMap({ $0 }) {
            if decoration.window === window, let view = snapshot(decoration.convert(decoration.bounds, to: root), in: root) {
                overlays.append(view)
            }
        }
        // Read from the content view, but keep transient views inside our own
        // SwiftUI overlay. NSHostingView owns its entire subview hierarchy.
        for view in overlays {
            view.setAccessibilityElement(false)
            view.frame = canvas.convert(view.frame, from: root)
            canvas.addSubview(view, positioned: .above, relativeTo: nil)
        }
        concealedSessionID = sessionID
        let token = generation
        // A failed/cancelled mount cannot leave an invisible input or snapshot behind.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { [weak self] in
            guard let self, self.generation == token, self.startedAt == nil else { return }
            self.cancel()
        }
    }

    func destinationReady(_ view: NSView, sessionID: String) {
        guard concealedSessionID == sessionID, startedAt == nil else { return }
        let token = generation
        DispatchQueue.main.async { [weak self, weak view] in
            guard let self, self.generation == token, self.startedAt == nil,
                  self.concealedSessionID == sessionID, let view, let root = self.root,
                  let window = root.window, view.window === window,
                  let image = self.overlays.first else { return }
            guard !window.inLiveResize, !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else {
                self.cancel()
                return
            }
            let target = view.convert(view.bounds, to: root)
            guard !target.isEmpty, let layer = image.layer else { self.cancel(); return }
            self.startedAt = CACurrentMediaTime()
            let movement = CABasicAnimation(keyPath: "position")
            movement.fromValue = layer.position
            // Only the empty background adapts to the reading lane. The controls
            // translate at native size and the first message owns its own text.
            let resize = CABasicAnimation(keyPath: "bounds.size")
            resize.fromValue = layer.bounds.size

            CATransaction.begin()
            CATransaction.setDisableActions(true)
            CATransaction.setAnimationDuration(Self.duration)
            CATransaction.setAnimationTimingFunction(CAMediaTimingFunction(controlPoints: 0.32, 0.08, 0.20, 1))
            CATransaction.setCompletionBlock { [weak self] in
                MainActor.assumeIsolated {
                    guard let self, self.generation == token else { return }
                    self.cancel()
                }
            }
            image.frame = target
            movement.toValue = layer.position
            layer.add(movement, forKey: "position")
            resize.toValue = layer.bounds.size
            layer.add(resize, forKey: "bounds.size")
            if let bar = self.toolbar, let barLayer = bar.layer {
                let slide = CABasicAnimation(keyPath: "position")
                slide.fromValue = barLayer.position
                bar.setFrameOrigin(CGPoint(x: target.midX - bar.frame.width / 2,
                                           y: root.isFlipped ? target.maxY - bar.frame.height : target.minY))
                slide.toValue = barLayer.position
                barLayer.add(slide, forKey: "position")
            }
            let reveal = Self.duration - Self.revealDuration
            for decoration in self.overlays {
                let fade = CABasicAnimation(keyPath: "opacity")
                fade.duration = Self.revealDuration
                if decoration === image || decoration === self.toolbar {
                    fade.beginTime = CACurrentMediaTime() + reveal
                    fade.fillMode = .backwards
                }
                fade.fromValue = 1
                fade.toValue = 0
                decoration.alphaValue = 0
                decoration.layer?.add(fade, forKey: "opacity")
            }
            CATransaction.commit()
            DispatchQueue.main.asyncAfter(deadline: .now() + reveal) { [weak self] in
                guard let self, self.generation == token else { return }
                self.revealing = true
            }
        }
    }

    /// The real conversation mounts immediately. Only the disposable chrome
    /// finishes its remaining travel above the new page.
    func complete(requestID: String, sessionID: String) {
        guard concealedSessionID == requestID else { return }
        guard let startedAt, root?.window?.isVisible == true,
              !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else { cancel(); return }
        let remaining = Self.duration - (CACurrentMediaTime() - startedAt)
        guard remaining > 0 else { cancel(); return }
        concealedSessionID = sessionID
        revealing = true
        guard remaining > Self.finishDuration else { return }

        generation &+= 1
        let token = generation
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        CATransaction.setAnimationDuration(Self.finishDuration)
        CATransaction.setAnimationTimingFunction(CAMediaTimingFunction(name: .easeOut))
        CATransaction.setCompletionBlock { [weak self] in
            MainActor.assumeIsolated {
                guard let self, self.generation == token else { return }
                self.cancel()
            }
        }
        for view in overlays {
            guard let layer = view.layer else { continue }
            let current = layer.presentation() ?? layer
            layer.removeAllAnimations()
            if view === overlays.first || view === toolbar {
                let slide = CABasicAnimation(keyPath: "position")
                slide.fromValue = current.position
                slide.toValue = layer.position
                layer.add(slide, forKey: "position")
            }
            if view === overlays.first {
                let resize = CABasicAnimation(keyPath: "bounds.size")
                resize.fromValue = current.bounds.size
                resize.toValue = layer.bounds.size
                layer.add(resize, forKey: "bounds.size")
            }
            let fade = CABasicAnimation(keyPath: "opacity")
            fade.fromValue = current.opacity
            fade.toValue = 0
            layer.add(fade, forKey: "opacity")
        }
        CATransaction.commit()
    }

    private(set) var revealing = false

    func cancel(sessionID: String? = nil) {
        if let sessionID, concealedSessionID != sessionID { return }
        generation += 1
        startedAt = nil
        overlays.forEach { $0.layer?.removeAllAnimations(); $0.removeFromSuperview() }
        overlays.removeAll()
        revealing = false
        root = nil
        concealedSessionID = nil
    }

    private func snapshot(_ rect: CGRect, in root: NSView) -> NSImageView? {
        guard !rect.isEmpty, root.bounds.contains(rect),
              let bitmap = root.bitmapImageRepForCachingDisplay(in: rect) else { return nil }
        root.cacheDisplay(in: rect, to: bitmap)
        let image = NSImage(size: rect.size); image.addRepresentation(bitmap)
        let overlay = PassThroughImage(frame: rect)
        overlay.image = image; overlay.imageScaling = .scaleAxesIndependently
        overlay.wantsLayer = true
        return overlay
    }
    private final class PassThroughImage: NSImageView {
        override func hitTest(_ point: NSPoint) -> NSView? { nil }
        override func viewWillStartLiveResize() {
            super.viewWillStartLiveResize()
            onResize?()
        }
        var onResize: (() -> Void)?
    }
}

struct ComposerTransitionAnchor: NSViewRepresentable {
    let sessionID: String?
    enum Decoration { case title, editor, footer, canvas }
    var decoration: Decoration?
    var requestID: String?
    func makeNSView(context: Context) -> Anchor { Anchor() }
    func updateNSView(_ view: Anchor, context: Context) {
        view.sessionID = sessionID
        view.requestID = requestID
        if let sessionID {
            if view.window != nil { ComposerCreationTransition.shared.destinationReady(view, sessionID: sessionID) }
        } else if decoration == .title { ComposerCreationTransition.shared.title = view }
        else if decoration == .editor { ComposerCreationTransition.shared.editor = view }
        else if decoration == .footer { ComposerCreationTransition.shared.footer = view }
        else if decoration == .canvas { ComposerCreationTransition.shared.canvas = view }
        else { ComposerCreationTransition.shared.source = view }
    }
    final class Anchor: NSView {
        var sessionID: String?
        var requestID: String?
        override func hitTest(_ point: NSPoint) -> NSView? { nil }
        override func viewDidHide() {
            super.viewDidHide()
            if ComposerCreationTransition.shared.canvas === self { ComposerCreationTransition.shared.cancel() }
        }
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            if window == nil, ComposerCreationTransition.shared.canvas === self {
                ComposerCreationTransition.shared.cancel()
            }
            if let sessionID, window != nil { ComposerCreationTransition.shared.destinationReady(self, sessionID: sessionID) }
            else if let sessionID { ComposerCreationTransition.shared.cancel(sessionID: sessionID) }
        }
    }
}

extension View {
    func creationTransitionCanvas(requestID: String) -> some View {
        overlay {
            ComposerTransitionAnchor(sessionID: nil, decoration: .canvas, requestID: requestID)
                .allowsHitTesting(false)
                .accessibilityHidden(true)
        }
    }
}
