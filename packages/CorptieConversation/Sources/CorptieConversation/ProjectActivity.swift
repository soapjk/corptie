import SwiftUI
#if os(macOS)
import AppKit
import QuartzCore
#endif

public enum ConsoleProjectTitleWeight: Sendable {
    case regular, medium, semibold
}

public enum ConsoleProjectOutlineMetrics {
    public static let childIndent: CGFloat = 24
    public static let groupCornerRadius: CGFloat = 8
    public static let groupHorizontalInset: CGFloat = 6
    #if os(macOS)
    public static let disclosureAnimation = Animation.easeOut(duration: 0.16)
    #else
    public static let disclosureAnimation = Animation.easeInOut(duration: 0.22)
    #endif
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
        // Keep SwiftUI's native wrapping, truncation and accessibility. A
        // running title no longer owns a display clock or a second text mask.
        Text(title)
            .foregroundStyle(staticGradient)
            .accessibilityLabel(title)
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
/// Native visibility notifications for lightweight, compositor-only controls.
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
    var tracksVisibility: Bool { true }

    var hasVisibleWindow: Bool {
        window?.isVisible == true
            && window?.isMiniaturized == false
            && window?.occlusionState.contains(.visible) == true
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        refreshVisibilityObservers()
    }

    func refreshVisibilityObservers() {
        stopObservingWindow()
        if tracksVisibility, let window {
            observedWindow = window
            for name in [NSWindow.didChangeOcclusionStateNotification,
                         NSWindow.didMiniaturizeNotification,
                         NSWindow.didDeminiaturizeNotification] {
                NotificationCenter.default.addObserver(
                    self, selector: #selector(windowVisibilityChanged(_:)), name: name, object: window
                )
            }
            let center = NotificationCenter.default
            for name in [NSApplication.didBecomeActiveNotification, NSApplication.didResignActiveNotification] {
                center.addObserver(self, selector: #selector(windowVisibilityChanged(_:)), name: name, object: NSApp)
            }
            if let clip = enclosingScrollView?.contentView {
                center.addObserver(self, selector: #selector(windowVisibilityChanged(_:)),
                                   name: NSView.boundsDidChangeNotification, object: clip)
            }
        }
        updatePlaybackState()
    }

    func stopObservingWindow() {
        if let observedWindow {
            let center = NotificationCenter.default
            center.removeObserver(self, name: nil, object: observedWindow)
            center.removeObserver(self, name: NSApplication.didBecomeActiveNotification, object: NSApp)
            center.removeObserver(self, name: NSApplication.didResignActiveNotification, object: NSApp)
            center.removeObserver(self, name: NSView.boundsDidChangeNotification, object: nil)
            self.observedWindow = nil
        }
    }

    @objc private func windowVisibilityChanged(_ notification: Notification) {
        updatePlaybackState()
    }

    override func viewDidHide() {
        super.viewDidHide()
        updatePlaybackState()
    }

    override func viewDidUnhide() {
        super.viewDidUnhide()
        updatePlaybackState()
    }

    func updatePlaybackState() {}

    deinit {
        NotificationCenter.default.removeObserver(self)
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
    #if os(iOS)
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isVisible = false
    #endif

    public var body: some View {
        Group {
            if isRunning {
                #if os(macOS)
                Circle().fill(Color.green)
                    .frame(width: 7, height: 7)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomTrailing)
                #else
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
                #endif
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
        #if os(iOS)
        .onAppear { isVisible = true }
        .onDisappear { isVisible = false }
        #endif
    }
}
