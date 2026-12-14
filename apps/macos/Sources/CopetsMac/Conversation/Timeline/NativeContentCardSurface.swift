import AppKit
import CorptieConversation

/// Plain translucent color; no per-card backdrop or blur compositor.
@MainActor
final class NativeContentCardSurface: NSView {
    private var tintView: NSView?
    private var skin = ConversationSkin.codexFlat
    private var role = ConversationSurfaceRole.structured
    private var tint: NSColor = .clear
    private var tintOpacity: CGFloat = CGFloat(ConversationContentSurfacePolicy.tintOpacity)
    private var radius: CGFloat = 14
    private var isMessage = true
    private static let surfaces = NSHashTable<NativeContentCardSurface>.weakObjects()
    private static let accessibilityObserver: NSObjectProtocol = NSWorkspace.shared.notificationCenter.addObserver(
        forName: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification, object: nil, queue: .main
    ) { _ in
        MainActor.assumeIsolated {
            for surface in surfaces.allObjects { surface.refreshAppearance() }
        }
    }

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        Self.surfaces.add(self)
        _ = Self.accessibilityObserver
        refreshAppearance()
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    func configure(tint: NSColor, opacity: CGFloat = CGFloat(ConversationContentSurfacePolicy.tintOpacity), radius: CGFloat = 14, isMessage: Bool = true) {
        // Rebound timeline rows commonly retain the same semantic style.
        // Appearance and accessibility changes have their own refresh path.
        guard !self.tint.isEqual(tint) || tintOpacity != opacity || self.radius != radius || self.isMessage != isMessage else { return }
        self.tint = tint
        tintOpacity = opacity
        self.radius = radius
        self.isMessage = isMessage
        refreshAppearance()
    }

    func updateSkin(_ skin: ConversationSkin, role: ConversationSurfaceRole) {
        guard self.skin != skin || self.role != role else { return }
        self.skin = skin; self.role = role
        refreshAppearance()
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        refreshAppearance()
    }

    func refreshAppearance(reduceTransparency: Bool? = nil, increasedContrast: Bool? = nil) {
        let style = skin.surface(for: role)
        layer?.cornerRadius = radius
        if style == .plain {
            tintView?.isHidden = true
            layer?.backgroundColor = NSColor.clear.cgColor
            return
        }
        let contrast = increasedContrast ?? NSWorkspace.shared.accessibilityDisplayShouldIncreaseContrast
        effectiveAppearance.performAsCurrentDrawingAppearance {
            if style != .legacy {
                tintView?.isHidden = true
                let alpha = ConversationContentSurfacePolicy.neutralFillOpacity(increasedContrast: contrast)
                layer?.backgroundColor = NSColor.labelColor.withAlphaComponent(CGFloat(alpha)).cgColor
                return
            }
            let opaque = reduceTransparency ?? NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency
            let dark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            let opacity = ConversationContentSurfacePolicy.backgroundOpacity(dark: dark,
                reduceTransparency: opaque, increasedContrast: contrast, isMessage: isMessage)
            let semantic = tintOpacity == CGFloat(ConversationContentSurfacePolicy.tintOpacity)
            let base = semantic ? tint : NSColor.textBackgroundColor
            layer?.backgroundColor = base.withAlphaComponent(isMessage && role == .user ? 1 : opacity).cgColor
            if semantic {
                tintView?.isHidden = true
                return
            }
            let overlay = tintBackground()
            overlay.isHidden = false
            overlay.layer?.backgroundColor = tint.withAlphaComponent(tintOpacity).cgColor
            overlay.layer?.cornerRadius = radius
        }
    }

    // Only two-tone cards need a second layer. A reused cell may already contain text.
    private func tintBackground() -> NSView {
        if let tintView { return tintView }
        let view = NSView(frame: bounds)
        view.autoresizingMask = [.width, .height]
        view.wantsLayer = true
        view.layer?.masksToBounds = true
        tintView = view
        addSubview(view, positioned: .below, relativeTo: nil)
        return view
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        let hit = super.hitTest(point)
        if let tintView, hit === tintView { return self }
        return hit
    }
}
