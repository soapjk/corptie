import SwiftUI
import Testing
#if os(macOS)
import AppKit
import CorptieClientCore
@testable import CorptieConversation

@MainActor
struct TaskActivityIndicatorTests {
    @Test func waitingForInputShowsACircledQuestionInListsAndCards() throws {
        for scheme in [ColorScheme.light, .dark] {
            func render(_ view: some View) throws -> Data {
                let renderer = ImageRenderer(content: view.environment(\.colorScheme, scheme))
                renderer.scale = 2
                return try #require(renderer.nsImage?.tiffRepresentation)
            }
            func listIcon(_ activity: TaskSessionActivity) throws -> Data {
                try render(TaskActivityIndicator.sessionList(activity: activity, lifecycleState: "", isActive: true))
            }
            let question = Image(systemName: "questionmark.circle").foregroundStyle(.orange)
            #expect(try listIcon(.waitingForInput) == render(question))
            #expect(try listIcon(.failed) == render(Image(systemName: "exclamationmark.circle").foregroundStyle(.red)))

            let size = TaskActivityIndicator.size
            let card = try render(TaskActivityIndicator(activity: .waitingForInput))
            #expect(try card == render(question.font(.system(size: 10, weight: .semibold)).frame(width: size, height: size)))
            #expect(try card != render(TaskActivityIndicator(activity: .paused)))
        }
    }

    // A background test process can have every window occluded. Drive the
    // window notifications without forcing the ring to start or stop.
    private final class RingWindow: NSWindow {
        var reportedOcclusion: NSWindow.OcclusionState = [] {
            didSet { NotificationCenter.default.post(name: NSWindow.didChangeOcclusionStateNotification, object: self) }
        }
        override var occlusionState: NSWindow.OcclusionState { reportedOcclusion }
        var minimized = false {
            didSet {
                let name = minimized ? NSWindow.didMiniaturizeNotification : NSWindow.didDeminiaturizeNotification
                NotificationCenter.default.post(name: name, object: self)
            }
        }
        override var isMiniaturized: Bool { minimized }
    }

    @Test func onlyTheGroupHeaderMountsAnActivityRing() {
        _ = NSApplication.shared
        let steps = ["a", "b"].map {
            ConversationExecutionStep(id: $0, kind: .action, state: .running,
                title: "Command", detail: nil, sourceType: "commandExecution")
        }
        let phases = ExecutionPhase.project(steps)
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 360, height: 200),
                              styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        defer { window.contentView = nil; window.close() }
        func ringCount(_ view: NSView) -> Int {
            if view is TaskRunningRingView { return 1 }
            return view.subviews.reduce(0) { $0 + ringCount($1) }
        }
        for expanded in [false, true] {
            let card = ProcessCard(presentation: .init(state: .running, count: steps.count),
                phases: phases, languageCode: "zh", layout: .tools, steps: steps,
                expanded: expanded, toggle: {}) {
                ExecutionPhaseList(steps: steps, phases: phases, layout: .tools, live: true,
                    phaseState: nil, languageCode: "zh", failureDetail: nil, changePhases: { _ in }) { _ in
                    EmptyView()
                }
            }
            let host = NSHostingView(rootView: card)
            window.contentView = host
            window.layoutIfNeeded()
            host.layoutSubtreeIfNeeded()
            #expect(ringCount(host) == 1)
        }
    }

    @Test func nativeHostTracksTheViewportAndWindowWithoutTakingFocus() throws {
        _ = NSApplication.shared
        let host = NSHostingView(rootView: TaskActivityIndicator(activity: .processing)
            .environment(\.scenePhase, .background))
        let frame = NSRect(x: 0, y: 0, width: 40, height: 40)
        let scroll = NSScrollView(frame: frame)
        let document = NSView(frame: NSRect(x: 0, y: 0, width: 40, height: 120))
        host.frame = frame
        document.addSubview(host)
        scroll.documentView = document
        let window = RingWindow(contentRect: frame, styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.setFrameOrigin(NSPoint(x: 24, y: 80))
        window.contentView = scroll
        window.ignoresMouseEvents = true
        window.animationBehavior = .none
        window.orderBack(nil)
        window.reportedOcclusion = .visible
        defer { window.contentView = nil; window.close() }
        func settle() {
            window.layoutIfNeeded()
            CATransaction.flush()
            RunLoop.main.run(until: Date().addingTimeInterval(0.1))
        }
        scroll.contentView.scroll(to: .zero)
        settle()
        let view = try #require(findRing(host))
        #expect(!window.isKeyWindow)
        try #require(view.hasVisibleWindow && !view.bounds.intersection(view.visibleRect).isEmpty)
        if NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            #expect(!view.animates)
            #expect(view.ring.animation(forKey: "runningRotation") == nil)
            return
        }
        let animation = try #require(view.ring.animation(forKey: "runningRotation") as? CABasicAnimation)
        #expect(animation.keyPath == "transform.rotation.z")
        #expect(animation.duration == 0.8)
        #expect(animation.repeatCount.isInfinite)
        #expect(view.ring.strokeEnd == 0.75)
        #expect(view.ring.lineCap == CAShapeLayerLineCap.round)
        func checkRotation() throws {
            let current = try #require(view.ring.animation(forKey: "runningRotation"))
            #expect(abs(current.beginTime - animation.beginTime) < 0.000001)
            let a = try #require(view.ring.presentation()?.transform)
            settle()
            let b = try #require(view.ring.presentation()?.transform)
            #expect(abs(atan2(a.m12, a.m11) - atan2(b.m12, b.m11)) > 0.1)
        }
        try checkRotation()
        scroll.contentView.scroll(to: NSPoint(x: 0, y: 20))
        settle()
        let partial = view.visibleRect.intersection(view.bounds)
        #expect(partial.height > 0 && partial.height < view.bounds.height)
        try checkRotation()
        scroll.contentView.scroll(to: NSPoint(x: 0, y: 80))
        settle()
        #expect(!scroll.documentVisibleRect.intersects(host.frame))
        #expect(view.ring.animation(forKey: "runningRotation") == nil)
        scroll.contentView.scroll(to: .zero)
        settle()
        try checkRotation()
        window.reportedOcclusion = []
        settle()
        #expect(view.ring.animation(forKey: "runningRotation") == nil)
        window.reportedOcclusion = .visible
        settle()
        try checkRotation()
        window.minimized = true
        #expect(view.ring.animation(forKey: "runningRotation") == nil)
        window.minimized = false
        settle()
        try checkRotation()
        window.orderOut(nil)
        window.reportedOcclusion = .visible
        #expect(!window.isVisible)
        #expect(view.ring.animation(forKey: "runningRotation") == nil)
        window.orderBack(nil)
        window.reportedOcclusion = .visible
        settle()
        try checkRotation()
        host.rootView = TaskActivityIndicator(activity: .processing, isActive: false)
            .environment(\.scenePhase, .background)
        settle()
        #expect(findRing(host) === view)
        #expect(view.ring.animationKeys()?.isEmpty != false)
    }

    @Test func reusedRowRepairsItsRingOnLayout() throws {
        let view = TaskRunningRingView()
        let window = NSWindow(contentRect: view.frame, styleMask: [.borderless],
                              backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = view
        defer { window.contentView = nil; window.close() }
        view.ring.removeFromSuperlayer()
        view.ring.removeAllAnimations()
        view.needsLayout = true
        view.layoutSubtreeIfNeeded()
        #expect(view.ring.superlayer === view.layer)
        #expect(view.ring.path != nil)
        #expect(view.ring.animation(forKey: "runningRotation") == nil)
        view.setRotating(true)
        view.animates = false
        view.needsLayout = true
        view.layoutSubtreeIfNeeded()
        #expect(view.ring.animation(forKey: "runningRotation") == nil)
    }

    @Test func hiddenDetachedAndDisabledRingsReleaseAnimation() {
        let view = TaskRunningRingView()
        let window = NSWindow(contentRect: view.frame, styleMask: [.borderless],
                              backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        defer { window.contentView = nil; window.close() }
        window.contentView = view
        view.setRotating(true)
        view.animates = false
        #expect(!view.tracksVisibility)
        #expect(view.ring.animation(forKey: "runningRotation") == nil)
        view.animates = true
        #expect(view.tracksVisibility)
        #expect(view.ring.animation(forKey: "runningRotation") == nil)
        view.setRotating(true)
        view.isHidden = true
        #expect(view.ring.animation(forKey: "runningRotation") == nil)
        view.isHidden = false
        view.setRotating(true)
        window.contentView = nil
        #expect(view.ring.animation(forKey: "runningRotation") == nil)
        window.contentView = view
        #expect(view.ring.animation(forKey: "runningRotation") == nil)
    }

    @Test func staggeredAndReattachedRingsShareTheSameMediaTimeOrigin() throws {
        let container = NSView(frame: NSRect(x: 0, y: 0, width: 80, height: 40))
        let window = NSWindow(contentRect: container.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = container
        defer { window.contentView = nil; window.close() }
        let first = TaskRunningRingView()
        container.addSubview(first)
        func origin(_ view: TaskRunningRingView) throws -> Double {
            view.setRotating(true)
            let animation = try #require(view.ring.animation(forKey: "runningRotation"))
            #expect(animation.beginTime != 0)
            return view.ring.convertTime(animation.beginTime, to: nil)
        }
        let expected = try origin(first)
        RunLoop.main.run(until: Date().addingTimeInterval(0.03))
        let second = TaskRunningRingView()
        container.addSubview(second)
        #expect(abs(try origin(second) - expected) < 0.000001)
        second.removeFromSuperview()
        #expect(second.ring.animation(forKey: "runningRotation") == nil)
        RunLoop.main.run(until: Date().addingTimeInterval(0.03))
        container.addSubview(second)
        #expect(abs(try origin(second) - expected) < 0.000001)
        #expect(abs(try origin(first) - expected) < 0.000001)
    }

    private func findRing(_ view: NSView) -> TaskRunningRingView? {
        (view as? TaskRunningRingView) ?? view.subviews.lazy.compactMap(findRing).first
    }
}
#endif
