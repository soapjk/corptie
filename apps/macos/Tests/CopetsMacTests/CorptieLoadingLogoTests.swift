import AppKit
import QuartzCore
import Testing
@testable import CorptieMac

struct CorptieLoadingLogoTests {
    @Test @MainActor
    func startupTieMovesWithWindowVisibilityAndMotionPreference() throws {
        let view = CorptieLoadingLogoView(frame: CGRect(x: 0, y: 0, width: 128, height: 128))
        let window = LogoVisibilityWindow(contentRect: view.bounds, styleMask: [.borderless],
                                          backing: .buffered, defer: false)
        window.contentView = view
        let artwork = try #require(view.layer?.sublayers?.first)
        #expect(artwork.sublayers?.count == 1)
        #expect(artwork.backgroundColor == nil)
        let tie = try #require(artwork.sublayers?.last)
        let knot = try #require(tie.sublayers?.last as? CAShapeLayer)
        let fabric = try #require(tie.sublayers?[1])
        let blade = try #require(fabric.mask as? CAShapeLayer)
        view.configure(reduceMotion: false)
        let motion = try #require(blade.animation(forKey: "flutter") as? CAKeyframeAnimation)
        #expect(motion.keyPath == "path")
        #expect(motion.duration == 1.6)
        #expect(knot.animationKeys()?.isEmpty != false)
        view.configure(reduceMotion: true)
        #expect(blade.animationKeys()?.isEmpty != false)
        view.configure(reduceMotion: false)
        window.visibleForTest = false
        NotificationCenter.default.post(name: NSWindow.didChangeOcclusionStateNotification, object: window)
        #expect(blade.animationKeys()?.isEmpty != false)
        window.visibleForTest = true
        NotificationCenter.default.post(name: NSWindow.didChangeOcclusionStateNotification, object: window)
        #expect(blade.animationKeys()?.count == 1)
        view.removeFromSuperview()
        #expect(blade.animationKeys()?.isEmpty != false)
    }
}

// WindowServer may report every test window as occluded on a background host.
// Supply deterministic visibility to exercise the real notification/layer path.
private final class LogoVisibilityWindow: NSWindow {
    var visibleForTest = true
    override var isVisible: Bool { visibleForTest }
    override var occlusionState: NSWindow.OcclusionState { visibleForTest ? [.visible] : [] }
}
