import Foundation
import SwiftUI
import Testing
import XCTest
@testable import CorptieMac

@Suite(.serialized)
struct MainWindowResizeLayoutTests {
    @Test
    func liveResizeKeepsTheShellNativeAndClipsTheMountedViews() throws {
        let root = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/CopetsMac")
        let runtime = try String(contentsOf: root.appendingPathComponent("Application/MainWindowRuntime.swift"), encoding: .utf8)
        let split = try String(contentsOf: root.appendingPathComponent("ConsoleWindowSplitView.swift"), encoding: .utf8)

        // Native clip geometry follows each window size. Hosted content
        // catches up during a drag, at a pause and at the final mouse-up.
        #expect(!runtime.contains("bitmapImageRepForCachingDisplay"))
        #expect(!runtime.contains("scaleAxesIndependently"))
        #expect(runtime.contains("hostingView.autoresizingMask = [.width, .height]"))
        // Reuse the actual views throughout the drag to preserve focus.
        #expect(!split.contains("cacheDisplay"))
        #expect(!split.contains("bitmapImageRepForCachingDisplay"))
        #expect(!split.contains("NSImageView"))
        #expect(!split.contains("host.view.isHidden = true"))
        #expect(!split.contains("layerContentsRedrawPolicy"))
        // Never detach all four edges: a frame pinned at (0,0,w,h) is anchored
        // at the BOTTOM in AppKit's bottom-left origin, so a shorter window
        // crops the sidebar's top. The top must stay pinned and only the
        // bottom edge may be released, so height changes collapse upward from
        // the bottom instead of pulling content off the top.
        #expect(!split.contains("host.view.frame = frame"))
        #expect(!split.contains("host.view.autoresizingMask = []"))
        #expect(split.contains("host.view.topAnchor.constraint(equalTo: view.topAnchor)"))
        #expect(split.contains("host.view.heightAnchor.constraint(equalToConstant: height)"))
        #expect(split.contains("NSLayoutConstraint.deactivate([bottomConstraint])"))
        #expect(split.contains("NSLayoutConstraint.activate([bottomConstraint])"))
        #expect(split.contains("sidebarController.freezeForLiveResize()"))
        #expect(!split.contains("detailController.freezeForLiveResize()"))
        #expect(!split.contains("detailController.unfreezeAfterLiveResize()"))
        #expect(split.contains("private var pendingSidebar"))
        #expect(split.contains("NSWindow.willStartLiveResizeNotification"))
        #expect(split.contains("NSWindow.didEndLiveResizeNotification"))
        #expect(split.contains("detailController.host.rootView = detail"))
    }

    /// A 25s main-thread sample of a slow drag showed 80% of frames inside
    /// `NSView._layoutSubtreeWithOldSize` → `_recursiveSetDefaultKeyViewLoop`
    /// → `FocusBridge.updateDefaultKeyViewLoop`. AppKit rebuilds the whole
    /// window's Tab chain on every resize frame; its cost grows with the
    /// hosting views a Session accumulates and never drops back when the turn
    /// stops. The window must opt out of automatic rebuilds, skip any explicit
    /// rebuild during a live resize, and pay for exactly one after it ends.
    @Test
    func mainWindowDefersKeyViewLoopRebuildUntilResizeEnds() throws {
        let root = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/CopetsMac")
        let runtime = try String(contentsOf: root.appendingPathComponent("Application/MainWindowRuntime.swift"), encoding: .utf8)
        #expect(!runtime.contains("objc_getClassList"), "Dragging after new views load must never enumerate process-wide classes")
        #expect(runtime.contains("NSWindow.willStartLiveResizeNotification"))
        #expect(runtime.contains("autorecalculatesKeyViewLoop = false"))
        #expect(runtime.contains("override func recalculateKeyViewLoop()"))
        #expect(runtime.contains("guard !inLiveResize else { return }"))
        #expect(runtime.contains("NSWindow.didEndLiveResizeNotification"))
        #expect(runtime.contains("self?.recalculateKeyViewLoop()"))
    }

    @MainActor
    @Test
    func keyViewNavigationRebuildsAfterLiveResizeAndRemainsAvailableInOtherWindows() throws {
        final class DragWindow: MainWindow {
            var dragging = false
            override var inLiveResize: Bool { dragging }
        }
        final class KeyView: NSView {
            override var acceptsFirstResponder: Bool { true }
            override var canBecomeKeyView: Bool { true }
        }

        _ = NSApplication.shared
        let frame = NSRect(x: 0, y: 0, width: 340, height: 220)
        let main = DragWindow(contentRect: frame, styleMask: .borderless, backing: .buffered, defer: false)
        let other = NSWindow(contentRect: frame, styleMask: .borderless, backing: .buffered, defer: false)
        defer {
            for window in [main as NSWindow, other] {
                window.isReleasedWhenClosed = false
                window.contentView = nil
                window.close()
            }
        }

        func addControls(to window: NSWindow) -> (NSView, KeyView, KeyView) {
            let content = NSView(frame: frame)
            let first = KeyView(frame: NSRect(x: 20, y: 150, width: 100, height: 24))
            let second = KeyView(frame: NSRect(x: 20, y: 90, width: 100, height: 24))
            content.addSubview(first)
            content.addSubview(second)
            window.contentView = content
            window.initialFirstResponder = first
            return (content, first, second)
        }
        func followKeyLoop(_ window: NSWindow, from first: KeyView, to second: KeyView) throws {
            #expect(window.makeFirstResponder(first))
            let next = try #require(first.nextValidKeyView)
            #expect(next === second)
            #expect(window.makeFirstResponder(next))
            #expect(window.firstResponder === second)
        }

        let (content, first, oldSecond) = addControls(to: main)
        main.recalculateKeyViewLoop()
        try followKeyLoop(main, from: first, to: oldSecond)
        #expect(main.makeFirstResponder(first))

        main.dragging = true
        main.setContentSize(NSSize(width: 450, height: 240))
        let replacement = KeyView(frame: oldSecond.frame)
        oldSecond.removeFromSuperview()
        content.addSubview(replacement)
        main.recalculateKeyViewLoop()
        #expect(main.firstResponder === first)

        let (_, otherFirst, otherSecond) = addControls(to: other)
        other.recalculateKeyViewLoop()
        try followKeyLoop(other, from: otherFirst, to: otherSecond)

        main.dragging = false
        main.recalculateKeyViewLoop()
        try followKeyLoop(main, from: first, to: replacement)
    }

    /// AppKit's implicit animations on layout inputs rewrite the model frame or
    /// constraint constant on every frame. Each write re-solves Auto Layout and
    /// hands the hosted SwiftUI tree a new size proposal, so a 0.2s animation
    /// triggers >100 full layout passes. Animate layer opacity or transform
    /// instead: those are compositor-only and never touch layout.
    @Test
    func noClientSourceAnimatesLayoutInputsFrameByFrame() throws {
        let here = URL(fileURLWithPath: #filePath)
        let macos = here.deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let repo = macos.deletingLastPathComponent()
            .deletingLastPathComponent()
        let directories = [
            macos.appendingPathComponent("Sources/CopetsMac"),
            repo.appendingPathComponent("apps/ipad/Sources"),
            repo.appendingPathComponent("packages/CorptieConversation/Sources"),
            repo.appendingPathComponent("packages/CorptieClientCore/Sources")
        ]
        // NSOutlineView's own row animation (`outline.animator()`), alphaValue
        // and zero-duration groups with allowsImplicitAnimation = false are
        // allowed: none of them rewrites a frame or constraint per frame.
        let forbidden = [
            ".animator().constant",
            ".animator().setFrame(",
            ".animator().frame",
            ".animator().setFrameOrigin(",
            ".animator().setFrameSize(",
            "animate: true"
        ]
        var scanned = 0
        for directory in directories {
            guard let enumerator = FileManager.default.enumerator(
                at: directory, includingPropertiesForKeys: nil,
                options: [.skipsHiddenFiles]) else { continue }
            for case let file as URL in enumerator where file.pathExtension == "swift" {
                let source = try String(contentsOf: file, encoding: .utf8)
                scanned += 1
                for pattern in forbidden {
                    #expect(!source.contains(pattern),
                        "\(file.lastPathComponent) animates a layout input via \(pattern); use a layer opacity/transform animation")
                }
            }
        }
        #expect(scanned > 200, "the guardrail must actually scan the client sources")
    }

    @Test
    func processClockTimerStaysOutOfEventTrackingModes() throws {
        let here = URL(fileURLWithPath: #filePath)
        let file = here.deletingLastPathComponent().appendingPathComponent("LegacyTimelineHarness.swift")
        let source = try String(contentsOf: file, encoding: .utf8)
        // .common contains NSEventTrackingRunLoopMode: a repeating timer
        // registered there fires on every window drag / live resize frame and
        // dirties the process cell while AppKit composites that same frame.
        #expect(source.contains("RunLoop.main.add(timer, forMode: .default)"))
        #expect(!source.contains("RunLoop.main.add(timer, forMode: .common)"))
        // The elapsed label is a live wall clock: it keeps its own timer so
        // the turn duration advances even when the provider is silent. But it
        // must be a chain of one-shot ticks, not a retained repeating timer
        // that needs an explicit invalidate and can outlive a stopped turn.
        #expect(source.contains("repeats: false"))
        #expect(!source.contains("repeats: true"))
        #expect(source.contains("processClockGeneration"))
    }

    @Test
    func liveElapsedClockKeepsOneSecondCadence() throws {
        let root = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let file = root.appendingPathComponent(
            "packages/CorptieClientCore/Sources/CorptieClientCore/ConversationProcessDuration.swift")
        let source = try String(contentsOf: file, encoding: .utf8)
        // Display precision must match cadence; a sub-second repeating timer
        // on the main thread regresses window drag / live resize frames.
        #expect(source.contains("elapsedRefreshInterval: TimeInterval = 1.0"))
        #expect(!source.contains("1.0 / 100.0"))
        #expect(!source.contains("1.0 / 10.0"))
    }

    @MainActor
    @Test
    func liveResizeOnlyMovesAnchorsAndAppliesTheFinalSizeOnce() {
        final class SizeProbe: NSView {
            var changes = 0
            override func setFrameSize(_ size: NSSize) {
                if frame.size != size { changes += 1 }
                super.setFrameSize(size)
            }
        }
        for edge in [WindowResizeViewport.Edge.top, .bottom] {
            let host = SizeProbe()
            let viewport = WindowResizeViewport(hostedView: host, pinnedTo: edge)
            let start = NSSize(width: 900, height: 640)
            viewport.frame.size = start
            #expect(host.frame == viewport.bounds)
            host.changes = 0
            viewport.viewWillStartLiveResize()
            viewport.viewWillStartLiveResize()
            #expect(viewport.holdsLayout)
            for size in [NSSize(width: 610, height: 640), NSSize(width: 610, height: 490),
                         NSSize(width: 1250, height: 820), NSSize(width: 760, height: 535)] {
                viewport.frame.size = size
                viewport.layoutSubtreeIfNeeded()
                #expect(viewport.bounds.size == size)
                #expect(host.frame.size == start)
                #expect(host.frame.minX == 0)
                if edge == .top {
                    #expect(host.frame.maxY == viewport.bounds.maxY)
                } else {
                    #expect(host.frame.minY == viewport.bounds.minY)
                }
                #expect(host.superview === viewport)
                #expect(!host.isHidden)
            }
            #expect(host.changes == 0)
            viewport.viewDidEndLiveResize()
            viewport.viewDidEndLiveResize()
            #expect(!viewport.holdsLayout)
            #expect(host.frame == viewport.bounds)
            #expect(host.changes == 1)
            viewport.frame.size = start
            #expect(host.frame == viewport.bounds)
        }
    }

    @MainActor
    @Test
    func emptyAndDetachedViewportsNeverKeepAStaleSize() {
        _ = NSApplication.shared
        let host = NSView()
        let viewport = WindowResizeViewport(hostedView: host, pinnedTo: .bottom)
        viewport.viewWillStartLiveResize()
        #expect(!viewport.holdsLayout)
        viewport.frame.size = NSSize(width: 840, height: 650)
        #expect(host.frame == viewport.bounds)
        viewport.viewDidEndLiveResize()

        let window = NSWindow(contentRect: viewport.frame, styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = viewport
        viewport.viewWillStartLiveResize()
        #expect(viewport.holdsLayout)
        window.setContentSize(NSSize(width: 720, height: 510))
        window.contentView = nil
        #expect(!viewport.holdsLayout)
        viewport.frame.size = NSSize(width: 930, height: 660)
        #expect(host.frame == viewport.bounds)
        window.close()
    }

    @MainActor
    @Test
    func liveResizeFollowsEveryNativeSizeAndCoalescesTheInnerLayout() {
        let state = MainWindowResizeState()
        let view = MainWindowSurfaceContainer(rootView: Text("Native layout"), resizeState: state)
        let original = NSSize(width: 980, height: 620)
        view.frame.size = original
        view.viewWillStartLiveResize()
        #expect(state.isLiveResize)
        for index in 0..<180 {
            let target = NSSize(width: 1_100 + index, height: 700 + index % 50)
            view.frame.size = target
            #expect(view.bounds.size == target)
            #expect(view.renderedContentSize == original)
            #expect(view.presentedContentFrame.maxY == view.bounds.maxY)
            #expect(view.contentUsesIdentityTransform)
        }
        view.viewDidEndLiveResize()
        #expect(!state.isLiveResize)
        #expect(view.presentedContentFrame == view.bounds)
    }

    #if DEBUG || CORPTIE_RESIZE_PROFILE
    @MainActor
    @Test
    func firstDirtySizeSetsOneDeadlineUntilRelease() throws {
        _ = NSApplication.shared
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 900, height: 640),
                              styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        defer { window.close() }
        let view = MainWindowSurfaceContainer(rootView: Text("Sampling"), resizeState: MainWindowResizeState())
        let parent = try #require(window.contentView)
        view.frame = parent.bounds
        parent.addSubview(view)
        // Drive one notification at a time, independent of window server timing.
        func resize(_ size: NSSize) {
            view.frame.size = size
            NotificationCenter.default.post(name: NSWindow.didResizeNotification, object: window)
        }
        for (candidate, dx, dy, limit) in [(false, 30, 0, 0.20), (true, 0, 20, 0.20),
                                           (true, 30, 0, 0.15), (true, 30, 20, 0.15)] {
            view.benchmarkFasterConversationResize = candidate
            view.viewWillStartLiveResize()
            let initial = view.bounds.size
            resize(initial)
            #expect(view.pendingResizeDates?.fire == nil)
            resize(NSSize(width: initial.width + CGFloat(dx), height: initial.height + CGFloat(dy)))
            let first = try #require(view.pendingResizeDates)
            let deadline = try #require(first.movableUntil)
            #expect(abs(deadline.timeIntervalSince(first.fire) - (limit - 0.12)) < 0.001)
            resize(NSSize(width: initial.width - 10, height: initial.height))
            let reversed = try #require(view.pendingResizeDates)
            #expect((reversed.movableUntil ?? reversed.fire) == deadline)
            resize(initial)
            view.viewDidEndLiveResize()
            #expect(view.pendingResizeDates?.fire == nil)
            #expect(view.presentedContentFrame == view.bounds)
        }
    }
    #endif

    @MainActor
    @Test
    func continuousLiveResizeSamplesTheLatestBoundsInTrackingMode() {
        _ = NSApplication.shared
        let state = MainWindowResizeState()
        let view = MainWindowSurfaceContainer(rootView: Text("Continuous"), resizeState: state)
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 900, height: 640),
                              styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = view
        defer { window.contentView = nil; window.close() }
        view.viewWillStartLiveResize()
        var previous = view.renderedContentSize
        // The input never pauses for 120 ms. A trailing-only timer would
        // leave the host at its initial size in both directions.
        for direction in [1, -1] {
            var samples = 0
            for step in 1...22 {
                let target = NSSize(width: 900 + direction * step * 9, height: 640 + direction * step * 3)
                #if DEBUG || CORPTIE_RESIZE_PROFILE
                let previousSchedule = view.pendingResizeDates
                #endif
                window.setContentSize(target)
                #if DEBUG || CORPTIE_RESIZE_PROFILE
                if let previousSchedule, previousSchedule.movableUntil == nil {
                    #expect(view.pendingResizeDates?.fire == previousSchedule.fire)
                }
                #endif
                #expect(view.bounds.size == target)
                let next = Date(timeIntervalSinceNow: 0.024)
                while Date() < next && RunLoop.main.run(mode: .eventTracking, before: next) {}
                if view.renderedContentSize != previous {
                    samples += 1
                    #expect(view.renderedContentSize == target)
                    previous = view.renderedContentSize
                }
                #expect(view.presentedContentFrame.maxY == view.bounds.maxY)
            }
            #expect(samples >= 2 && samples < 11)
            #expect(state.isLiveResize && view.holdsLayout)
        }
        window.setContentSize(NSSize(width: 890, height: 635))
        view.viewDidEndLiveResize()
        #expect(view.presentedContentFrame == view.bounds)
        #expect(!state.isLiveResize)
    }

    @MainActor
    @Test
    func pauseCatchesUpThenResumedDragAndDetachUseTheNewestSize() {
        _ = NSApplication.shared
        let state = MainWindowResizeState()
        let view = MainWindowSurfaceContainer(rootView: Text("Pause"), resizeState: state)
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 850, height: 620),
                              styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = view
        defer { window.contentView = nil; window.close() }
        view.viewWillStartLiveResize()
        let initial = view.renderedContentSize
        let paused = NSSize(width: 730, height: 510)
        window.setContentSize(NSSize(width: 780, height: 575))
        window.setContentSize(paused)
        window.layoutIfNeeded()
        #expect(view.bounds.size == paused)
        #expect(view.renderedContentSize == initial)
        // A held mouse runs AppKit's tracking loop, not an idle async task.
        let deadline = Date(timeIntervalSinceNow: 0.22)
        while view.renderedContentSize != paused, Date() < deadline {
            if !RunLoop.main.run(mode: .eventTracking, before: deadline) { break }
        }
        #expect(view.presentedContentFrame == view.bounds)
        #expect(view.holdsLayout)
        #expect(state.isLiveResize)
        let finalSize = NSSize(width: 1160, height: 770)
        window.setContentSize(finalSize)
        #expect(view.bounds.size == finalSize)
        #expect(view.renderedContentSize == paused)
        view.viewDidEndLiveResize()
        #expect(view.presentedContentFrame == view.bounds)
        view.viewWillStartLiveResize()
        window.setContentSize(NSSize(width: 790, height: 550))
        window.contentView = nil
        #expect(!state.isLiveResize)
        #expect(!view.holdsLayout)
        view.frame.size = NSSize(width: 980, height: 640)
        RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.18))
        #expect(view.presentedContentFrame == view.bounds)
    }

    @MainActor
    @Test
    func programmaticResizeUsesTheSameImmediateNativeLayout() {
        let state = MainWindowResizeState()
        let view = MainWindowSurfaceContainer(rootView: Image(systemName: "rectangle"), resizeState: state)
        for size in [NSSize(width: 980, height: 620), NSSize(width: 1240, height: 760),
                     NSSize(width: 1000, height: 700)] {
            view.frame.size = size
            #expect(view.renderedContentSize == size)
            #expect(view.contentUsesIdentityTransform)
            #expect(!state.isLiveResize)
        }
    }

    @MainActor
    @Test
    func overlappingFullScreenTransitionKeepsImmediateWindowGeometry() {
        _ = NSApplication.shared
        let state = MainWindowResizeState()
        let view = MainWindowSurfaceContainer(rootView: Text("Native transitions"), resizeState: state)
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1100, height: 700),
            styleMask: [.titled, .resizable], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = view
        NotificationCenter.default.post(name: NSWindow.willEnterFullScreenNotification, object: window)
        #expect(state.isLiveResize)
        view.viewWillStartLiveResize()
        NotificationCenter.default.post(name: NSWindow.didEnterFullScreenNotification, object: window)
        #expect(state.isLiveResize)
        view.frame.size = NSSize(width: 1400, height: 800)
        #expect(view.renderedContentSize == view.bounds.size)
        view.viewDidEndLiveResize()
        #expect(!state.isLiveResize)
        window.contentView = nil
    }

    @Test
    func initialWindowSizeUsesLargerScreenAwareBounds() {
        #expect(MainWindowInitialLayout.contentSize(
            for: NSRect(x: 0, y: 0, width: 1_920, height: 1_080)
        ) == NSSize(width: 1_480, height: 900))
        #expect(MainWindowInitialLayout.contentSize(
            for: NSRect(x: 0, y: 0, width: 1_440, height: 860)
        ) == NSSize(width: 1_324, height: 791))
        #expect(MainWindowInitialLayout.contentSize(
            for: NSRect(x: 0, y: 0, width: 1_000, height: 650)
        ) == NSSize(width: 920, height: 598))
        #expect(MainWindowInitialLayout.contentSize(
            for: NSRect(x: 0, y: 0, width: 900, height: 600)
        ) == NSSize(width: 900, height: 560))
    }

    @Test
    func firstRunUsesCompactWindowWithoutChangingWorkbenchDefault() {
        let screen = NSRect(x: 0, y: 0, width: 1440, height: 860)
        #expect(MainWindowInitialLayout.contentSize(for: screen, firstRun: true)
            == NSSize(width: 952, height: 695))
        #expect(MainWindowInitialLayout.contentSize(for: screen) == NSSize(width: 1324, height: 791))
        let smallerScreen = NSRect(x: 0, y: 0, width: 1000, height: 650)
        #expect(MainWindowInitialLayout.contentSize(for: smallerScreen, firstRun: true)
            == NSSize(width: 920, height: 598))
    }

    @Test
    func windowMinimumSizeIsSumOfVisibleColumnMinimums() {
        // The bottom controls fit inside the 352 pt project list, plus divider 1, transcript 360 and padding 12.
        // The toolbar folds to its icon-only compact form below this floor, so
        // the `+` and placeholder stay inside the glass shell at 360pt.
        #expect(MainWindowMinimumSizePolicy.contentMinSize(
            projectColumnCollapsed: false, navigationShowsLabels: false
        ) == NSSize(width: 725, height: 480))
        // Legacy navigation label preferences no longer consume window width.
        #expect(MainWindowMinimumSizePolicy.contentMinSize(projectColumnCollapsed: false,
            navigationShowsLabels: true, projectWidth: 540, dividerThickness: 1).width == 913)
        #expect(MainWindowMinimumSizePolicy.contentMinSize(
            projectColumnCollapsed: true, navigationShowsLabels: false
        ) == NSSize(width: 372, height: 480))
        #expect(MainWindowMinimumSizePolicy.contentMinSize(
            projectColumnCollapsed: true, navigationShowsLabels: true
        ) == NSSize(width: 372, height: 480))
        #expect(MainWindowMinimumSizePolicy.defaultContentMinSize
                == NSSize(width: 725, height: 480))
        // The startup floor is deliberately larger than the resizable floor.
        #expect(MainWindowInitialLayout.minimumContentSize.width
                > MainWindowMinimumSizePolicy.defaultContentMinSize.width)
    }

    @MainActor
    @Test
    func leadingChromeUsesNativeTitlebarAccessoryHierarchy() {
        let chrome = MainWindowLeadingChromeAccessoryController()

        #expect(chrome.layoutAttribute == .left)
        #expect(chrome.hostingView.frame.width == 24)
        #expect(chrome.hostingView.frame.height >= 22)
        #expect(chrome.view === chrome.hostingView)
    }

    @MainActor
    @Test
    func inactiveTabHostsStayHiddenAndRetainStateWithoutReceivingResizeFrames() throws {
        var created: [AppTab: NSView] = [:]
        let container = MainTabPageContainer(animationDuration: 0) { tab in
            let page = NSView(frame: .zero)
            created[tab] = page
            return page
        }
        container.frame = NSRect(x: 0, y: 0, width: 1_200, height: 700)
        container.select(.console)
        container.layoutSubtreeIfNeeded()
        container.select(.automations)
        container.layoutSubtreeIfNeeded()
        let hiddenConsoleFrame = try #require(created[.console]?.frame)

        container.frame.size = NSSize(width: 1_450, height: 860)
        container.layoutSubtreeIfNeeded()

        #expect(container.cachedPageCount == 2)
        #expect(container.attachedPageCount == 2)
        #expect(container.visibleTabs == [.automations])
        #expect(created[.console]?.frame == hiddenConsoleFrame)
        #expect(created[.automations]?.frame == container.bounds)
        #expect(created[.console]?.superview === container)
        #expect(created[.console]?.isHidden == true)
        #expect(created[.automations]?.superview === container)
    }

    @Test
    func mainWindowTopEdgeDoubleClickTogglesZoom() {
        #expect(MainWindowTitlebarZoomPolicy.shouldToggleZoom(
            clickCount: 2,
            locationY: 758,
            contentHeight: 760
        ))
        #expect(MainWindowTitlebarZoomPolicy.shouldToggleZoom(
            clickCount: 2,
            locationY: 748,
            contentHeight: 760
        ))
    }

    @Test
    func titlebarZoomPolicyIgnoresSingleClicksAndPageContent() {
        #expect(!MainWindowTitlebarZoomPolicy.shouldToggleZoom(
            clickCount: 1,
            locationY: 758,
            contentHeight: 760
        ))
        #expect(!MainWindowTitlebarZoomPolicy.shouldToggleZoom(
            clickCount: 2,
            locationY: 747,
            contentHeight: 760
        ))
        #expect(!MainWindowTitlebarZoomPolicy.shouldToggleZoom(
            clickCount: 2,
            locationY: 0,
            contentHeight: 0
        ))
    }

    @Test
    func automationsTabExposesCategoriesRiskRoutingHistoryAndManagementControls() throws {
        let source = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/CopetsMac/AutomationsView.swift")
        let contents = try String(contentsOf: source, encoding: .utf8)
        for required in [
            "case all", "case running", "case failed", "case history",
            "创建时间", "上次执行时间", "预计下次执行时间", "过期时间", "Times use system time zone: %@",
            "生效中", "已取消", "已完成", "已过期", "异常", "Last Result", "Risk", "Run History",
            "bindingId", "routingVersion", "Run Now", "Retry", "Cancel"
        ] {
            #expect(contents.contains(required))
        }
        #expect(contents.contains("if automation.scheduleType.hasPredictableNextRun"))
        #expect(contents.contains("ScheduledSessionManagementTimeFormatting.string"))
        #expect(contents.contains("GridItem(.flexible(), alignment: .top)"))
        #expect(contents.contains("if isShowingDetails { details }"))
        #expect(contents.contains("compactActionButton"))
        let emptyStateStart = try #require(contents.range(of: "ContentUnavailableView {"))
        let emptyStateEnd = try #require(contents.range(of: "} else {", range: emptyStateStart.upperBound..<contents.endIndex))
        let emptyState = contents[emptyStateStart.lowerBound..<emptyStateEnd.lowerBound]
        #expect(emptyState.contains(".frame(maxWidth: .infinity, maxHeight: .infinity)"))
    }

    @Test
    func splitViewColumnLimitsDoNotChangeForEveryAnimatedWindowWidth() throws {
        let sourceRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/CopetsMac")

        let legacyBoard = try String(
            contentsOf: sourceRoot.appendingPathComponent("WarRoomView.swift"),
            encoding: .utf8
        )
        let unifiedConsole = try String(
            contentsOf: sourceRoot.appendingPathComponent("UnifiedConsoleView.swift"),
            encoding: .utf8
        )
        #expect(legacyBoard.contains("max: TwoPaneLayoutMetrics.sidebarMaximumWidth"))
        let nativeSplit = try String(contentsOf: sourceRoot.appendingPathComponent("ConsoleWindowSplitView.swift"), encoding: .utf8)
        #expect(unifiedConsole.contains(".mainSidebar(.console,"))
        #expect(nativeSplit.contains("sidebar.minimumThickness = MainWindowMinimumSizePolicy.projectColumnMinimumWidth"))
        #expect(nativeSplit.contains("sidebar.maximumThickness = 900"))
        #expect(!unifiedConsole.contains("navigationResizeHandle"))
        #expect(!legacyBoard.contains("w * 0.34"))
        #expect(!unifiedConsole.contains("w * 0.34"))
    }

    /// Guard the idle-churn cut at both ends: a durable revision bump or a
    /// metadata-only snapshot must not advance the presentation version, and
    /// hidden pages must not keep an offscreen hosting tree per cached cell.
    @MainActor
    @Test
    func idleBackgroundEventsNeverRebuildTheDisplayProjection() throws {
        let root = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/CopetsMac")
        let coordinator = try String(contentsOf: URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("LegacyTimelineHarness.swift"), encoding: .utf8)
        let sharedCell = try String(contentsOf: root.appendingPathComponent("MacSharedMessageTextCard.swift"), encoding: .utf8)

        var detail = ChatPerformanceFixture.make(configuration: .init(turnCount: 2, rawItemCount: 12, longMessageCharacters: 64)).detail
        let timeline = SessionTimelineState(sessionID: detail.id)
        timeline.apply(detail, timelineRevision: 1)
        let displayedRevision = timeline.presentationRevision
        detail.lastAgentMessageSequence = 42
        timeline.apply(detail, timelineRevision: 2)
        #expect(timeline.timelineRevision == 2)
        #expect(timeline.detail?.lastAgentMessageSequence == 42)
        #expect(timeline.presentationRevision == displayedRevision)

        #expect(coordinator.contains("releaseDetachedCells()"))
        #expect(coordinator.contains("cellCacheCapacity"))
        #expect(!coordinator.contains("cellRecency.count > 96"))
        #expect(coordinator.contains("evicted.releaseRenderingResources()"))

        #expect(sharedCell.contains("func releaseRenderingResources()"))
        #expect(sharedCell.contains("NSLayoutConstraint.deactivate(hostEdges)"))
        #expect(sharedCell.contains("guard window == nil, superview == nil else { return }"))
    }
}

@MainActor
final class MainWindowTitlebarDispatchTests: XCTestCase {
    // AppKit fixtures are retained through bundle teardown for the same reason
    // as ApplicationTerminationUITests: Objective-C invalid-object checking can
    // otherwise over-release a window after Swift Testing's autorelease pool.
    private static var retainedWindows: [NSWindow] = []

    func testTopEdgeDoubleClickDispatchesAppKitZoomAndRestore() throws {
        _ = NSApplication.shared
        let window = MainWindow(
            contentRect: NSRect(x: 200, y: 200, width: 900, height: 600),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        window.animationBehavior = .none
        let resizeState = MainWindowResizeState()
        let hostingView = LiveResizeHostingView(
            rootView: Text("Zoom contract"),
            resizeState: resizeState
        )
        window.contentView = hostingView
        Self.retainedWindows.append(window)
        window.makeKeyAndOrderFront(nil)

        func doubleClick(eventNumber: Int) throws -> NSEvent {
            try XCTUnwrap(NSEvent.mouseEvent(
                with: .leftMouseDown,
                location: NSPoint(
                    x: window.contentView?.bounds.midX ?? 450,
                    y: (window.contentView?.bounds.maxY ?? 600) - 4
                ),
                modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: window.windowNumber,
                context: nil,
                eventNumber: eventNumber,
                clickCount: 2,
                pressure: 1
            ))
        }

        XCTAssertFalse(window.isZoomed)
        window.sendEvent(try doubleClick(eventNumber: 1))
        RunLoop.current.run(until: Date().addingTimeInterval(0.1))
        XCTAssertTrue(window.isZoomed)
        XCTAssertEqual(hostingView.renderedContentSize, hostingView.bounds.size)
        XCTAssertTrue(hostingView.contentUsesIdentityTransform)

        window.sendEvent(try doubleClick(eventNumber: 2))
        RunLoop.current.run(until: Date().addingTimeInterval(0.1))
        XCTAssertFalse(window.isZoomed)
        XCTAssertEqual(hostingView.renderedContentSize, hostingView.bounds.size)
        XCTAssertTrue(hostingView.contentUsesIdentityTransform)
        window.orderOut(nil)
    }

    /// A 60s idle main-thread sample showed 94% of frames inside AppKit's
    /// display cycle: `NSWindow layoutIfNeeded` -> `_layoutSubtreeWithOldSize`
    /// -> `NSHostingView.layout()` -> `ViewGraph.updateOutputs` ->
    /// `RepeatAnimation.animate`. The trigger was a decorative
    /// `.animation(...repeatForever...)` on an always-mounted status light.
    /// Once started, that animation never stops on its own, so stopping an
    /// execution does not restore smoothness and the growing view tree makes
    /// every layout pass more expensive. Decorative pulses must live on the
    /// compositor instead.
    func testDecorativeIndicatorsNeverRunRepeatForeverSwiftUIAnimations() throws {
        let root = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/CopetsMac")
        let paths = [
            "SessionStatusLight.swift",
            "Conversation/ConversationMetadataViews.swift"
        ]
        for path in paths {
            let source = try String(contentsOf: root.appendingPathComponent(path), encoding: .utf8)
            XCTAssertFalse(source.contains("repeatForever"),
                           "\(path) must not schedule an infinite SwiftUI animation")
            XCTAssertFalse(source.contains("breathPhase"),
                           "\(path) must not drive a pulse through SwiftUI @State")
        }
        let light = try String(contentsOf: root.appendingPathComponent("SessionStatusLight.swift"), encoding: .utf8)
        XCTAssertTrue(light.contains("CABasicAnimation(keyPath: \"opacity\")"))
        XCTAssertTrue(light.contains("pulse.repeatCount = .infinity"))
        XCTAssertTrue(light.contains("removeAnimation(forKey:"))
        XCTAssertTrue(light.contains("NSViewRepresentable"))
    }

    /// The first guardrail only inspected two files under Sources/CopetsMac and
    /// missed infinite SwiftUI animations shipped by the shared
    /// CorptieConversation package that macOS renders (MessageStatusGlow on
    /// every user message, ConsoleWorkTitle on running work rows). Scan every
    /// Swift file that actually goes into the macOS build.
    func testNoInfiniteSwiftUIAnimationShipsInMacOSBuild() throws {
        let repo = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let roots = [
            repo.appendingPathComponent("apps/macos/Sources/CopetsMac"),
            repo.appendingPathComponent("packages/CorptieConversation/Sources/CorptieConversation")
        ]
        for root in roots {
            guard let enumerator = FileManager.default.enumerator(
                at: root, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles]
            ) else {
                XCTFail("Cannot enumerate \(root.path)")
                continue
            }
            for case let url as URL in enumerator where url.pathExtension == "swift" {
                let source = try String(contentsOf: url, encoding: .utf8)
                XCTAssertFalse(source.contains("repeatForever"),
                               "\(url.lastPathComponent) schedules an infinite SwiftUI animation")
            }
        }
    }
}
