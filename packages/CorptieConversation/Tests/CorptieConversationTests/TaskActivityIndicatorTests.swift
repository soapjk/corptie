import SwiftUI
import Testing
#if os(macOS)
import AppKit
@testable import CorptieConversation

@MainActor
struct TaskActivityIndicatorTests {
    @Test func nativeHostRespectsAppVisibilityAndSelection() throws {
        let host = NSHostingView(rootView: TaskActivityIndicator(activity: .processing)
            .environment(\.scenePhase, .background))
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 40, height: 40),
                              styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderBack(nil)
        defer { window.contentView = nil; window.close() }
        host.layoutSubtreeIfNeeded()
        let view = try #require(findRing(host))
        view.updatePlaybackState()
        let visible = NSApp.isActive && view.hasVisibleWindow && !view.visibleRect.isEmpty
        #expect((view.ring.animation(forKey: "runningRotation") != nil) == (visible && view.animates))
        // Exercise the compositor without activating a background test application.
        view.setRotating(true)
        let animation = try #require(view.ring.animation(forKey: "runningRotation") as? CABasicAnimation)
        #expect(animation.keyPath == "transform.rotation.z")
        #expect(animation.duration == 0.8)
        #expect(animation.repeatCount.isInfinite)
        #expect(view.ring.strokeEnd == 0.75)
        #expect(view.ring.lineCap == CAShapeLayerLineCap.round)
        CATransaction.flush()
        func presentedAngle() throws -> Double {
            let transform = try #require(view.ring.presentation()?.transform)
            return atan2(transform.m12, transform.m11)
        }
        let beginTime = animation.beginTime
        view.setRotating(true)
        #expect(view.ring.animation(forKey: "runningRotation")?.beginTime == beginTime)
        if visible && view.animates {
            RunLoop.main.run(until: Date().addingTimeInterval(0.1))
            let initialAngle = try presentedAngle()
            RunLoop.main.run(until: Date().addingTimeInterval(0.15))
            #expect(abs(try presentedAngle() - initialAngle) > 0.1)
        }
        view.updatePlaybackState()
        host.rootView = TaskActivityIndicator(activity: .processing, isActive: false)
            .environment(\.scenePhase, .background)
        host.layoutSubtreeIfNeeded()
        #expect(try #require(findRing(host)) === view)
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

    @Test func hiddenDetachedAndUnselectedRingsReleaseAnimation() {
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
