import SwiftUI
#if os(macOS)
import AppKit
import CoreText
import QuartzCore
#endif

/// macOS draws the running title through a Core Animation layer, so the native
/// font weight must be passed explicitly (SwiftUI `Font` has no public NSFont
/// conversion). The same font is used to measure and paint a single line.
public enum ConsoleProjectTitleWeight: Sendable {
    case regular, medium, semibold

    #if os(macOS)
    var native: NSFont.Weight {
        switch self {
        case .regular: return .regular
        case .medium: return .medium
        case .semibold: return .semibold
        }
    }
    #endif
}

public enum ConsoleProjectOutlineMetrics {
    public static let childIndent: CGFloat = 24
    public static let groupCornerRadius: CGFloat = 8
    public static let groupHorizontalInset: CGFloat = 6
    public static let disclosureAnimation = Animation.easeInOut(duration: 0.22)
    public static let workingGradientDuration: Double = 2.6
    public static let workingGradientFrameInterval: Double = 1.0 / 24.0
}

public enum ProjectActivityAnimation {
    public static let duration = 2.6
    public static let frameInterval = 1.0 / 24.0
}
public enum ConsoleProjectFlowingGradientPolicy {
    public static func progress(at date: Date) -> CGFloat {
        let elapsed = date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: ProjectActivityAnimation.duration)
        return CGFloat(elapsed / ProjectActivityAnimation.duration)
    }
}
/// Shared running-title treatment for Project groups and experimental Task cards.
public struct ConsoleProjectTitle: View {
    public init(title: String, isWorking: Bool, isActive: Bool = true,
                fontSize: CGFloat = 13, weight: ConsoleProjectTitleWeight = .regular) {
        self.title = title
        self.isWorking = isWorking
        self.isActive = isActive
        self.fontSize = fontSize
        self.weight = weight
    }
    @Environment(\.accessibilityReduceMotion) private var accessibilityReduceMotion

    let title: String
    let isWorking: Bool
    var isActive = true
    var fontSize: CGFloat = 13
    var weight: ConsoleProjectTitleWeight = .regular

    public var body: some View {
        if isWorking {
            ConsoleFlowingGradientProjectTitle(
                title: title,
                animates: !accessibilityReduceMotion && isActive,
                fontSize: fontSize,
                weight: weight
            )
        } else {
            Text(title)
        }
    }
}

private struct ConsoleFlowingGradientProjectTitle: View {
    let title: String
    let animates: Bool
    var fontSize: CGFloat = 13
    var weight: ConsoleProjectTitleWeight = .regular
    #if os(iOS)
    @Environment(\.scenePhase) private var scenePhase
    @State private var isVisible = false
    #else
    @Environment(\.lineLimit) private var lineLimit
    #endif

    @ViewBuilder
    var body: some View {
        #if os(iOS)
        // Color the glyphs directly: an overlay/mask must never be the only
        // visible copy of a title in a recycled lazy-list row.
        Text(title)
            .keyframeAnimator(initialValue: CGFloat.zero,
                              repeating: animates && isVisible && scenePhase == .active) { content, phase in
                content.foregroundStyle(LinearGradient(
                    colors: [.cyan, .blue, .purple, .pink, .orange, .cyan,
                             .blue, .purple, .pink, .orange, .cyan],
                    startPoint: UnitPoint(x: phase - 1, y: 0.5),
                    endPoint: UnitPoint(x: phase + 1, y: 0.5)))
            } keyframes: { _ in
                LinearKeyframe(CGFloat(1), duration: ProjectActivityAnimation.duration)
            }
            .onAppear { isVisible = true }
            .onDisappear { isVisible = false }
        #else
        if animates {
            let flow = ProjectTitleFlowLayer(title: title, fontSize: fontSize, weight: weight)
                .allowsHitTesting(false)
            Group {
                if lineLimit == 1 {
                    // The single-line mask measures and draws the same Core Text line.
                    flow
                } else {
                    // Task cards keep SwiftUI's wrapping and line-height negotiation.
                    Text(title).foregroundStyle(Color.clear).overlay { flow }
                }
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(title)
        } else {
            // Reduce Motion / inactive pages keep the calm, colour-only state.
            Text(title)
                .foregroundStyle(staticGradient)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(title)
        }
        #endif
    }

    private var staticGradient: LinearGradient {
        LinearGradient(
            colors: [.cyan, .blue, .purple, .pink, .orange],
            startPoint: .leading,
            endPoint: .trailing
        )
    }
}

#if os(macOS)
/// Only the gradient moves. Core Animation needs no per-frame SwiftUI updates.
struct ProjectTitleFlowLayer: NSViewRepresentable {
    let title: String
    let fontSize: CGFloat
    let weight: ConsoleProjectTitleWeight

    func makeNSView(context: Context) -> ProjectTitleFlowLayerView {
        ProjectTitleFlowLayerView()
    }

    func updateNSView(_ nsView: ProjectTitleFlowLayerView, context: Context) {
        nsView.configure(title: title, fontSize: fontSize, weight: weight,
                         lineLimit: context.environment.lineLimit,
                         truncationMode: context.environment.truncationMode)
    }

    func sizeThatFits(
        _ proposal: ProposedViewSize,
        nsView: ProjectTitleFlowLayerView,
        context: Context
    ) -> CGSize? {
        if let size = nsView.singleLineSize {
            return CGSize(width: min(size.width, max(0, proposal.width ?? size.width)), height: size.height)
        }
        // A multiline overlay fills the wrapping Text's frame.
        guard let width = proposal.width, let height = proposal.height else { return nil }
        return CGSize(width: max(0, width), height: max(0, height))
    }
}

/// Shared by the flowing title and the composer's transient activity band.
/// The title pauses its layer clock. Short-lived controls remove their animation.
class ProjectActivityFlowView: NSView {
    static var palette: [NSColor] {
        [.systemTeal, .systemBlue, .systemPurple, .systemPink, .systemOrange]
    }

    static func translation(by distance: CGFloat, duration: CFTimeInterval) -> CABasicAnimation {
        let flow = CABasicAnimation(keyPath: "transform.translation.x")
        flow.fromValue = 0
        flow.toValue = distance
        flow.duration = duration
        flow.repeatCount = .infinity
        flow.timingFunction = CAMediaTimingFunction(name: .linear)
        flow.isRemovedOnCompletion = false
        return flow
    }

    private weak var observedWindow: NSWindow?

    var hasVisibleWindow: Bool {
        window?.isVisible == true
            && window?.isMiniaturized == false
            && window?.occlusionState.contains(.visible) == true
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        stopObservingWindow()
        if let window {
            observedWindow = window
            for name in [NSWindow.didChangeOcclusionStateNotification,
                         NSWindow.didMiniaturizeNotification,
                         NSWindow.didDeminiaturizeNotification] {
                NotificationCenter.default.addObserver(
                    self, selector: #selector(windowVisibilityChanged(_:)), name: name, object: window
                )
            }
        }
        updatePlaybackState()
    }

    func stopObservingWindow() {
        if let observedWindow {
            NotificationCenter.default.removeObserver(self, name: nil, object: observedWindow)
            self.observedWindow = nil
        }
    }

    @objc private func windowVisibilityChanged(_ notification: Notification) {
        updatePlaybackState()
    }

    func updatePlaybackState() {}

    deinit {
        NotificationCenter.default.removeObserver(self)
    }
}

/// Let Core Text truncate to the final badge-constrained width. A CATextLayer
/// performing its own truncation inside a SwiftUI Text frame can draw no glyphs.
private final class ProjectTitleLineMask: CALayer {
    private var line: CTLine?
    private var token: CTLine?
    private var truncation = CTLineTruncationType.middle
    private var baselineOffset: CGFloat = 0
    private(set) var size: CGSize = .zero

    func configure(title: String, font: NSFont, mode: Text.TruncationMode) {
        let attributes: [NSAttributedString.Key: Any] = [.font: font]
        let line = CTLineCreateWithAttributedString(NSAttributedString(string: title, attributes: attributes))
        self.line = line
        token = CTLineCreateWithAttributedString(NSAttributedString(string: "…", attributes: attributes))
        truncation = switch mode {
        case .head: .start
        case .middle: .middle
        default: .end
        }
        var ascent: CGFloat = 0, descent: CGFloat = 0, leading: CGFloat = 0
        let width = CTLineGetTypographicBounds(line, &ascent, &descent, &leading)
        size = CGSize(width: ceil(width), height: ceil(ascent + descent + leading))
        baselineOffset = (ascent - descent) / 2
        needsDisplayOnBoundsChange = true
        setNeedsDisplay()
    }

    override func draw(in context: CGContext) {
        guard let line, let token else { return }
        let visible = CTLineCreateTruncatedLine(line, bounds.width, truncation, token) ?? token
        if contentsAreFlipped() {
            context.translateBy(x: 0, y: bounds.height)
            context.scaleBy(x: 1, y: -1)
        }
        let baseline = ((bounds.midY - baselineOffset) * contentsScale).rounded() / contentsScale
        context.textPosition = CGPoint(x: 0, y: baseline)
        CTLineDraw(visible, context)
    }
}

final class ProjectTitleFlowLayerView: ProjectActivityFlowView {
    private enum Key {
        static let flow = "corptie.project-title.flow"
    }

    private struct Label: Equatable {
        let title: String
        let fontSize: CGFloat
        let weight: ConsoleProjectTitleWeight
        let singleLine: Bool
        let truncation: Text.TruncationMode
    }

    private let masked = CALayer()
    private let gradient = CAGradientLayer()
    private var label: Label?
    private var renderedWidth: CGFloat = 0
    private var renderedBounds: CGRect?

    var singleLineSize: CGSize? { (masked.mask as? ProjectTitleLineMask)?.size }

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        setUp()
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        setUp()
    }

    override var isFlipped: Bool { true }

    /// Diagnostics only: the CA animation must exist for a running title and
    /// its layer clock must be stopped when the view has no visible window.
    var hasFlowAnimation: Bool { gradient.animation(forKey: Key.flow) != nil }
    var isPlaybackPaused: Bool { masked.speed == 0 }

    private func setUp() {
        wantsLayer = true
        layer = CALayer()
        layer?.masksToBounds = true
        masked.masksToBounds = true
        masked.addSublayer(gradient)
        layer?.addSublayer(masked)

        gradient.startPoint = CGPoint(x: 0, y: 0.5)
        gradient.endPoint = CGPoint(x: 1, y: 0.5)
        applyPalette()
    }

    /// Two identical colour cycles plus a closing stop: translating the
    /// gradient by exactly one cycle width reproduces the same image, so the
    /// repeating animation has no visible seam.
    private func applyPalette() {
        let cycle = Self.palette
        let colors = (cycle + cycle + [cycle[0]]).map(\.cgColor)
        gradient.colors = colors
        gradient.locations = (0...10).map { NSNumber(value: Double($0) / 10.0) }
    }

    func configure(title: String, fontSize: CGFloat, weight: ConsoleProjectTitleWeight,
                   lineLimit: Int? = nil, truncationMode: Text.TruncationMode = .tail) {
        let next = Label(title: title, fontSize: fontSize, weight: weight,
                         singleLine: lineLimit == 1, truncation: truncationMode)
        guard label != next else { return }
        label = next
        let font = NSFont.systemFont(ofSize: fontSize, weight: weight.native)
        let textMask: CALayer
        if next.singleLine {
            let mask = ProjectTitleLineMask()
            mask.configure(title: title, font: font, mode: truncationMode)
            textMask = mask
        } else {
            let mask = CATextLayer()
            mask.isWrapped = true
            mask.alignmentMode = .left
            mask.contentsGravity = .center
            mask.truncationMode = switch truncationMode {
            case .head: .start
            case .middle: .middle
            default: .end
            }
            mask.font = font
            mask.fontSize = fontSize
            mask.string = title
            textMask = mask
        }
        textMask.contentsScale = window?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2
        textMask.frame = bounds
        masked.mask = textMask
        layoutLayers()
    }

    override func layout() {
        super.layout()
        layoutLayers()
    }

    private func layoutLayers() {
        guard renderedBounds != bounds else { return }
        renderedBounds = bounds
        let width = bounds.width
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        masked.frame = bounds
        masked.mask?.frame = bounds
        gradient.frame = CGRect(x: -width, y: 0, width: width * 2, height: bounds.height)
        CATransaction.commit()
        guard abs(renderedWidth - width) > 0.5 else { return }
        renderedWidth = width
        refreshAnimation()
    }

    private func refreshAnimation() {
        gradient.removeAnimation(forKey: Key.flow)
        gradient.transform = CATransform3DIdentity
        guard bounds.width > 0 else { return }
        let flow = Self.translation(by: bounds.width, duration: ProjectActivityAnimation.duration)
        gradient.add(flow, forKey: Key.flow)
        updatePlaybackState()
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        updateMaskScale()
    }

    override func viewDidChangeBackingProperties() {
        super.viewDidChangeBackingProperties()
        updateMaskScale()
    }

    private func updateMaskScale() {
        guard let scale = window?.backingScaleFactor, let mask = masked.mask,
              mask.contentsScale != scale else { return }
        mask.contentsScale = scale
        mask.setNeedsDisplay()
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        applyPalette()
    }

    override func updatePlaybackState() {
        setPlaybackState(shouldRun: hasVisibleWindow)
    }

    /// Pause/resume on the layer clock instead of removing the animation, so
    /// a hidden or miniaturised window pays nothing and resumes in place.
    private func setPlaybackState(shouldRun: Bool) {
        if shouldRun, masked.speed == 0 {
            let pausedTime = masked.timeOffset
            masked.speed = 1
            masked.timeOffset = 0
            masked.beginTime = 0
            masked.beginTime = masked.convertTime(CACurrentMediaTime(), from: nil) - pausedTime
        } else if !shouldRun, masked.speed != 0 {
            let pausedTime = masked.convertTime(CACurrentMediaTime(), from: nil)
            masked.speed = 0
            masked.timeOffset = pausedTime
        }
    }
}
#endif


/// An isolated, paint-only overlay: never changes button geometry or hit testing.
public struct ConsoleDiscussionActivityIndicator: View {
    public init(isRunning: Bool, isActive: Bool = true) {
        self.isRunning = isRunning
        self.isActive = isActive
    }
    let isRunning: Bool
    var isActive = true
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isVisible = false

    public var body: some View {
        Group {
            if isRunning {
                TimelineView(.animation(
                    minimumInterval: ProjectActivityAnimation.frameInterval,
                    paused: !isVisible || !isActive || reduceMotion
                )) { context in
                    let progress = reduceMotion ? 0 : ConsoleProjectFlowingGradientPolicy.progress(at: context.date)
                    Circle()
                        .fill(AngularGradient(
                            colors: [.cyan, .blue, .purple, .pink, .orange, .cyan],
                            center: .center,
                            angle: .degrees(Double(progress) * 360)
                        ))
                        .frame(width: 7, height: 7)
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomTrailing)
                }
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
        .onAppear { isVisible = true }
        .onDisappear { isVisible = false }
    }
}
