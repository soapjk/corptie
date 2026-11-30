import SwiftUI
import CorptieClientCore

/// Only these three states allocate a composited animation layer.
public struct LiveUserMessageStatusGlyph: View {
    public let status: UserMessageStatusPresentation
    public init(status: UserMessageStatusPresentation) { self.status = status }
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var visible = false

    public static func hasMotion(_ status: UserMessageStatusPresentation) -> Bool {
        [.queued, .preparing, .processing].contains(status.kind)
    }

    public var body: some View {
        if Self.hasMotion(status) {
            ZStack {
                if visible && !reduceMotion { MotionGlyph(status: status) }
                else { UserMessageStatusGlyph(status: status) }
            }
            .frame(width: UserMessageStatusIcon.symbolSize, height: UserMessageStatusIcon.symbolSize)
            .onAppear { visible = true }
            .onDisappear { visible = false }
        } else {
            UserMessageStatusGlyph(status: status)
        }
    }
}

#if os(macOS)
private struct MotionGlyph: NSViewRepresentable {
    let status: UserMessageStatusPresentation
    func makeNSView(context: Context) -> MotionHost { MotionHost(frame: .zero) }
    func updateNSView(_ view: MotionHost, context: Context) { view.setStatus(status) }
}
private final class MotionHost: NSView {
    let artwork = MotionArtwork()
    override var isFlipped: Bool { true }
    func setStatus(_ status: UserMessageStatusPresentation) {
        wantsLayer = true
        if artwork.container.superlayer !== layer { layer?.addSublayer(artwork.container) }
        artwork.update(status, attached: isDisplayed)
    }
    private var isDisplayed: Bool {
        window?.occlusionState.contains(.visible) == true && !isHiddenOrHasHiddenAncestor
    }
    override func viewWillMove(toWindow newWindow: NSWindow?) {
        if let window {
            NotificationCenter.default.removeObserver(self, name: NSWindow.didChangeOcclusionStateNotification, object: window)
        }
        super.viewWillMove(toWindow: newWindow)
    }
    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if let window {
            NotificationCenter.default.addObserver(self, selector: #selector(updateVisibility),
                name: NSWindow.didChangeOcclusionStateNotification, object: window)
        }
        updateVisibility()
    }
    @objc private func updateVisibility() { artwork.setAttached(isDisplayed) }
    override func viewDidHide() { super.viewDidHide(); artwork.setAttached(false) }
    override func viewDidUnhide() { super.viewDidUnhide(); updateVisibility() }
}
#else
private struct MotionGlyph: UIViewRepresentable {
    let status: UserMessageStatusPresentation
    func makeUIView(context: Context) -> MotionHost { MotionHost(frame: .zero) }
    func updateUIView(_ view: MotionHost, context: Context) {
        if view.artwork.container.superlayer == nil { view.layer.addSublayer(view.artwork.container) }
        view.artwork.update(status, attached: view.isSceneActive)
    }
}
private final class MotionHost: UIView {
    let artwork = MotionArtwork()
    // UIKit-hosted timeline cells can have a different SwiftUI environment
    // from their enclosing scene. The glyph belongs to its actual window.
    var isSceneActive: Bool { window?.windowScene?.activationState == .foregroundActive }

    override func willMove(toWindow newWindow: UIWindow?) {
        if let scene = window?.windowScene {
            NotificationCenter.default.removeObserver(self, name: UIScene.didActivateNotification, object: scene)
            NotificationCenter.default.removeObserver(self, name: UIScene.willDeactivateNotification, object: scene)
        }
        super.willMove(toWindow: newWindow)
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if let scene = window?.windowScene {
            NotificationCenter.default.addObserver(self, selector: #selector(activate),
                name: UIScene.didActivateNotification, object: scene)
            NotificationCenter.default.addObserver(self, selector: #selector(deactivate),
                name: UIScene.willDeactivateNotification, object: scene)
        }
        artwork.setAttached(isSceneActive)
    }

    @objc private func activate() { artwork.setAttached(isSceneActive) }
    @objc private func deactivate() { artwork.setAttached(false) }
}
#endif

/// The compositor moves a cached glyph or three small dots. No timer or frame callback.
@MainActor
final class MotionArtwork {
    let container = CALayer()
    private var kind: UserMessageStatusPresentation.Kind?
    private var dots: [CALayer] = []
    private static var images: [String: CGImage] = [:]
    private let side = UserMessageStatusIcon.symbolSize

    func update(_ status: UserMessageStatusPresentation, attached: Bool) {
        if kind != status.kind {
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            defer { CATransaction.commit() }
            container.removeAllAnimations()
            dots.forEach { $0.removeFromSuperlayer() }
            dots.removeAll()
            kind = status.kind
            container.frame = CGRect(x: 0, y: 0, width: side, height: side)
            let key = status.symbolName
            if Self.images[key] == nil {
                let renderer = ImageRenderer(content: UserMessageStatusGlyph(status: status, hidesDots: true))
                renderer.scale = 3
                Self.images[key] = renderer.cgImage
            }
            container.contents = Self.images[key]
            container.contentsScale = 3
            if kind == .processing {
                for index in 0..<3 {
                    let dot = CALayer()
                    dot.bounds.size = CGSize(width: 1.5, height: 1.5)
                    dot.position = CGPoint(x: side / 2 + CGFloat(index - 1) * 2.5, y: side / 2)
                    dot.cornerRadius = 0.75
                    dot.backgroundColor = CGColor(gray: 0.1, alpha: 1)
                    container.addSublayer(dot)
                    dots.append(dot)
                }
            }
        }
        setAttached(attached)
    }

    func setAttached(_ attached: Bool) {
        guard attached, let kind else {
            container.removeAnimation(forKey: "rotation")
            dots.forEach { $0.removeAnimation(forKey: "wave") }
            return
        }
        if kind == .processing {
            for (index, dot) in dots.enumerated() where dot.animation(forKey: "wave") == nil {
                let wave = CAKeyframeAnimation(keyPath: "transform.translation.y")
                wave.values = [0, -1.6, 0, 0]
                wave.keyTimes = [0, 0.22, 0.44, 1]
                wave.duration = 1.2
                wave.beginTime = dot.convertTime(CACurrentMediaTime(), from: nil) + Double(index) * 0.13
                wave.repeatCount = .infinity
                dot.add(wave, forKey: "wave")
            }
        } else if container.animation(forKey: "rotation") == nil {
            let spin = CAKeyframeAnimation(keyPath: "transform.rotation.z")
            let turn = 2 * Double.pi
            spin.values = kind == .preparing ? [0, 0, Double.pi, Double.pi, turn] : [0, turn]
            spin.keyTimes = kind == .preparing ? [0, 0.32, 0.5, 0.82, 1] : [0, 1]
            spin.duration = kind == .preparing ? 3.2 : 6
            spin.repeatCount = .infinity
            container.add(spin, forKey: "rotation")
        }
    }
}
