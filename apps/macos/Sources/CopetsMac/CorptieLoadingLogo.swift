import AppKit
import CorptieConversation
import QuartzCore
import SwiftUI

/// Native startup mark with window-aware playback.
struct CorptieLoadingLogo: NSViewRepresentable {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeNSView(context: Context) -> CorptieLoadingLogoView {
        let view = CorptieLoadingLogoView()
        view.configure(reduceMotion: reduceMotion)
        return view
    }

    func updateNSView(_ view: CorptieLoadingLogoView, context: Context) {
        view.configure(reduceMotion: reduceMotion)
    }

    static func dismantleNSView(_ view: CorptieLoadingLogoView, coordinator: ()) {
        view.stopAnimations()
    }
}

final class CorptieLoadingLogoView: NSView {
    private let artwork = CorptieStartupTieLayer()
    private var reduceMotion = false

    override var isFlipped: Bool { true }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer = CALayer()
        layer?.isGeometryFlipped = true
        layer?.addSublayer(artwork)
        setAccessibilityElement(true)
        setAccessibilityRole(.image)
        setAccessibilityLabel("Corptie")
    }

    required init?(coder: NSCoder) { nil }

    override func layout() {
        super.layout()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        artwork.position = CGPoint(x: bounds.midX, y: bounds.midY)
        let scale = min(bounds.width, bounds.height) / CorptieStartupTieLayer.designSize
        artwork.setAffineTransform(CGAffineTransform(scaleX: scale, y: scale))
        CATransaction.commit()
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        NotificationCenter.default.removeObserver(self)
        if let window {
            for name in [NSWindow.didChangeOcclusionStateNotification,
                         NSWindow.didMiniaturizeNotification,
                         NSWindow.didDeminiaturizeNotification] {
                NotificationCenter.default.addObserver(self, selector: #selector(updatePlayback),
                                                       name: name, object: window)
            }
        }
        updatePlayback()
    }

    deinit { NotificationCenter.default.removeObserver(self) }

    func configure(reduceMotion: Bool) {
        self.reduceMotion = reduceMotion
        updatePlayback()
    }

    func stopAnimations() {
        artwork.setAnimating(false)
    }

    @objc private func updatePlayback() {
        guard !reduceMotion, window?.isVisible == true,
              window?.isMiniaturized == false,
              window?.occlusionState.contains(.visible) == true else {
            stopAnimations()
            return
        }
        artwork.setAnimating(true)
    }
}
