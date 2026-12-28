import AppKit
import Combine
import CorptieConversation
import QuartzCore
import SwiftUI
import XCTest
@testable import CorptieMac

/// Opt-in, synthetic main-thread experiment. Run this test alone in Release with
/// CORPTIE_RESIZE_BENCHMARK=1 and CORPTIE_BACKEND_PORT=1 (offline draft).
/// Geometry and mounted controls are assertions. Timings are diagnostics, not FPS.
@MainActor
final class NewSessionResizeBenchmarkTests: XCTestCase {
    private final class DragWindow: MainWindow {
        var dragging = false
        override var inLiveResize: Bool { dragging }
        // Keep the synthetic window transparent, but exercise the visible sidebar.
        override var occlusionState: NSWindow.OcclusionState { .visible }
    }

    private enum Scenario: String, CaseIterable {
        case emptySplit, draft, staticRows, rings, scheduled, flowingTitle, widthOnly, heightOnly
        case globalUpdates, globalUpdatesNoRows, noChrome, directTabs

        var hasRows: Bool { self != .emptySplit && self != .draft && self != .globalUpdatesNoRows }
        var hasChrome: Bool { self != .noChrome && self != .directTabs }
        var publishes: Bool { self == .globalUpdates || self == .globalUpdatesNoRows }
    }

    private struct Tabs: NSViewRepresentable {
        let page: MainTabPageContainer
        func makeNSView(context: Context) -> MainTabPageContainer { page }
        func updateNSView(_ view: MainTabPageContainer, context: Context) {}
        func sizeThatFits(_ proposal: ProposedViewSize, nsView: MainTabPageContainer,
                          context: Context) -> CGSize? {
            proposal.replacingUnspecifiedDimensions(by: CGSize(width: 1000, height: 700))
        }
    }

    func testNewSessionResizeCosts() throws {
        let environment = ProcessInfo.processInfo.environment
        guard environment["CORPTIE_RESIZE_BENCHMARK"] == "1" else {
            throw XCTSkip("Set CORPTIE_RESIZE_BENCHMARK=1 and CORPTIE_BACKEND_PORT=1")
        }
        _ = NSApplication.shared
        guard CorptieAppEnvironment.isDevelopment, CorptieAppEnvironment.backendPort == 1 else {
            return XCTFail("Use an isolated development test process with the backend disabled")
        }
        let scenarios = Scenario.allCases
        // Counterbalance cold-start, background activity and thermal drift.
        for scenario in scenarios + Array(scenarios.reversed()) {
            try autoreleasepool { try measureResize(scenario) }
        }
    }

    private final class Updates: ObservableObject {
        @Published var revision = 0
    }

    private struct UpdatingSidebar<Content: View>: View {
        @ObservedObject var updates: Updates
        let content: (Int) -> Content
        var body: some View { content(updates.revision) }
    }

    private func sidebar(_ scenario: Scenario, revision: Int = 0) -> some View {
        let rows = (0..<120).map { index in
            SessionRowModel(session: TaskSession(
                id: "test-\(index)", title: "Synthetic session \(index)", agent: "Fixture",
                roleId: nil, sessionKind: .assistantChat, status: index.isMultiple(of: 3) ? .running : .complete,
                hasPendingScheduledWake: scenario == .scheduled && index.isMultiple(of: 7),
                progress: 0.5, summary: "", suggestedOptions: nil, suggestedPrompt: nil,
                activityStatus: nil, updatedAt: "2026-01-01T00:00:00Z", accent: .violet,
                archived: false, pinned: false, sortOrder: Double(index), capabilities: nil, external: nil
            ))
        }
        let header = AnyView(ConsoleProjectTitle(title: "Chat", isWorking: scenario == .flowingTitle))
        let group = ConsoleNativeOutlineGroup(id: "assistant", header: header,
            rows: revision == 0 ? rows : Array(rows.dropLast(revision)), isExpanded: true,
            structureRevision: revision, rowHeight: { _ in 42 })
        return ConsoleNativeOutline(groups: { [group] }) { row in
            ConsoleSidebarSessionRow(row: row, isActive: scenario != .staticRows, isSelected: false,
                select: { _ in }, menuContent: { _, _ in EmptyView() })
                .modifier(ConsoleSessionCardSurface(isSelected: false))
                .environmentObject(BackendClient.shared)
        }
    }

    #if DEBUG || CORPTIE_RESIZE_PROFILE
    func testResizeWithClientPublications() throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["CORPTIE_MAIN_RESIZE_PROBE"] == "1")
        _ = NSApplication.shared
        guard CorptieAppEnvironment.isDevelopment, CorptieAppEnvironment.backendPort == 1 else {
            return XCTFail("Requires isolated offline development mode")
        }
        try measureResize(.rings, publishClient: true)
    }

    func testOutlineResizeUpdates() throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["CORPTIE_MAIN_RESIZE_PROBE"] == "1")
        _ = NSApplication.shared
        guard CorptieAppEnvironment.isDevelopment, CorptieAppEnvironment.backendPort == 1 else {
            return XCTFail("Requires isolated offline development mode")
        }
        for native in [true, false, false, true] {
            try autoreleasepool { try measureResize(.rings, immediate: native) }
        }
    }
    #endif

    private func measureResize(_ scenario: Scenario, immediate: Bool? = nil, publishClient: Bool = false) throws {
        #if DEBUG || CORPTIE_RESIZE_PROFILE
        var evaluations = 0
        if publishClient { ConsoleSessionRowProbe.onBody = { evaluations += 1 } }
        defer { if publishClient { ConsoleSessionRowProbe.onBody = nil } }
        #endif
        let state = MainWindowResizeState()
        let draft = UnifiedCreationDraft()
        let updates = Updates()
        let list = sidebar(scenario)
        let page = MainTabPageContainer { _ in
            let split = ConsoleWindowSplitView(mode: .sessionList, isActive: true) {
                if immediate != nil {
                UpdatingSidebar(updates: updates) { revision in self.sidebar(scenario, revision: revision) }
            } else if scenario.hasRows { list } else { Color.clear }
            } detail: {
                if scenario == .emptySplit {
                    Color.clear
                } else {
                    UnifiedConversationCreateView(draft: draft) { _, _ in XCTFail("Unexpected submission") }
                }
            }
            let host = MainTabHostingView(rootView: split.ignoresSafeArea(.container, edges: .top))
            host.sizingOptions = []
            host.layerContentsRedrawPolicy = .onSetNeedsDisplay
            return host
        }
        page.select(.console, animated: false)
        let inset = scenario.hasChrome ? MainNavigationRailLayout.width : 0
        let initial = NSRect(x: 40, y: 160, width: 1110 + inset, height: 760)
        let window = DragWindow(contentRect: initial, styleMask: [.titled, .resizable, .fullSizeContentView],
            backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.preservesContentDuringLiveResize = true
        window.ignoresMouseEvents = true
        window.alphaValue = 0
        defer {
            window.orderOut(nil)
            window.contentView = nil
            window.close()
            RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.02))
        }

        // Keep the tab/split proposals identical when taking the outer host or
        // its chrome out of the experiment. No app launch or production store.
        if scenario == .directTabs {
            window.contentView = page
        } else {
            let root = Tabs(page: page)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .padding(.leading, inset)
                .overlay(alignment: .leading) {
                    if scenario.hasChrome {
                        MainWindowNavigationRail(selection: .constant(.console)).frame(width: inset)
                    }
                }
                .ignoresSafeArea(.container, edges: .top)
                .background(WorkbenchStyle.canvas)
                .overlay(alignment: .topTrailing) {
                    if scenario.hasChrome {
                        MainWindowTaskSurfaceView().padding(.top, 5)
                            .padding(.trailing, MainWindowLayoutMetrics.titlebarTrailingInset)
                    }
                }
                .background { WindowDragArea() }
                .environmentObject(state)
            let surface = MainWindowSurfaceContainer(rootView: root, resizeState: state)
            surface.frame = try XCTUnwrap(window.contentView).bounds
            window.contentView = surface
        }
        window.orderBack(nil)
        NotificationCenter.default.post(name: NSWindow.didChangeOcclusionStateNotification, object: window)
        window.layoutIfNeeded()
        RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.20))
        window.layoutIfNeeded()
        let views = descendants(page)
        let sidebar = try XCTUnwrap(views.first { $0.identifier?.rawValue == "console.sidebar.content" })
        let detail = try XCTUnwrap(views.first { $0.identifier?.rawValue == "console.detail.content" })
        let held = sidebar.bounds.size
        XCTAssertGreaterThan(held.height, 400)
        XCTAssertEqual(page.bounds.width, 1110, accuracy: 1)
        XCTAssertEqual(draft.isPresented, scenario != .emptySplit)
        let mounted = descendants(sidebar).compactMap { $0 as? NSTableRowView }.count
        let rings = descendants(sidebar).filter { NSStringFromClass(type(of: $0)).hasSuffix(".TaskRunningRingView") }
        let rotations = rings.flatMap { $0.layer?.sublayers ?? [] }
            .filter { $0.animation(forKey: "runningRotation") != nil }.count
        if scenario.hasRows {
            XCTAssertGreaterThan(mounted, 5)
            XCTAssertLessThan(mounted, 120)
            // The fixture keeps every row unselected. Only visible, active rings spin.
            XCTAssertFalse(rings.isEmpty)
            let plays = scenario != .staticRows && !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
            let visible = rings.filter { !$0.isHiddenOrHasHiddenAncestor && !$0.visibleRect.intersection($0.bounds).isEmpty }
            XCTAssertFalse(visible.isEmpty)
            XCTAssertEqual(rotations, plays ? visible.count : 0)
        } else {
            XCTAssertEqual(mounted, 0)
        }
        #if DEBUG || CORPTIE_RESIZE_PROFILE
        let outline = descendants(sidebar).compactMap { $0 as? ConsoleNativeOutlineView }.first
        if let immediate {
            let target = try XCTUnwrap(outline)
            target.immediateResizeUpdates = immediate
            XCTAssertEqual(target.numberOfRows, 121)
            XCTAssertGreaterThan(target.mountedRows, 0)
        }
        var mountedAtStart = 0, removedAtStart = 0
        var added = 0, removed = 0
        #endif
        window.dragging = true
        window.contentView?.viewWillStartLiveResize()
        let viewports = views.compactMap { $0 as? WindowResizeViewport }.filter { !$0.isHiddenOrHasHiddenAncestor }
        viewports.forEach { $0.viewWillStartLiveResize() }
        NotificationCenter.default.post(name: NSWindow.willStartLiveResizeNotification, object: window)
        var sync = [Double](), cpu = [Double](), publications = [Double]()
        var widths = Set<Int>()
        var widthChanges = 0
        var lastWidth = detail.bounds.width
        for frame in -12..<72 {
            #if DEBUG || CORPTIE_RESIZE_PROFILE
            if frame == 0 {
                if publishClient {
                    XCTAssertGreaterThan(evaluations, 0)
                    evaluations = 0
                }
                mountedAtStart = outline?.mountedRows ?? 0
                removedAtStart = outline?.removedRows ?? 0
            }
            #endif
            let phase = Double(frame) * .pi / 18
            let size = NSSize(
                width: initial.width + (scenario == .heightOnly ? 0 : (175 * sin(phase)).rounded()),
                height: initial.height + (scenario == .widthOnly ? 0 : (90 * sin(phase)).rounded()))
            let rect = NSRect(origin: NSPoint(x: initial.minX, y: initial.maxY - size.height), size: size)
            let publish = (scenario.publishes || publishClient) && frame.isMultiple(of: 4)
            let next = Date(timeIntervalSinceNow: 1.0 / 60)
            let startCPU = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)
            let start = CACurrentMediaTime()
            if immediate != nil, frame >= 0, frame.isMultiple(of: 6) { updates.revision += 1 }
            if publish {
                if publishClient { BackendClient.shared.objectWillChange.send() }
                else { AppStateStore.shared.objectWillChange.send() }
            }
            window.setFrame(rect, display: false)
            window.layoutIfNeeded()
            window.displayIfNeeded()
            CATransaction.flush()
            let elapsed = (CACurrentMediaTime() - start) * 1000
            // Include deferred layout and timer callbacks in thread CPU, not
            // the run loop's idle wait. Synchronous cost excludes this turn.
            RunLoop.main.run(until: next)
            let used = Double(clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID) - startCPU) / 1e6
            if frame >= 0 {
                sync.append(elapsed)
                cpu.append(used)
                if publish { publications.append(used) }
            }
            widths.insert(Int(detail.bounds.width))
            if lastWidth != detail.bounds.width {
                widthChanges += 1
                lastWidth = detail.bounds.width
            }
            XCTAssertEqual(window.contentView?.bounds.size, size)
            XCTAssertEqual(sidebar.bounds.size, held)
            XCTAssertEqual(detail.bounds.height, page.bounds.height, accuracy: 1)
        }
        #if DEBUG || CORPTIE_RESIZE_PROFILE
        if publishClient {
            print("MAIN-RESIZE publications=\(publications.count) rowBodies=\(evaluations)")
            XCTAssertEqual(publications.count, 18)
            XCTAssertEqual(evaluations, 0)
        }
        if let outline, immediate != nil {
            XCTAssertEqual(outline.numberOfRows, immediate == true ? 109 : 121)
            added = outline.mountedRows - mountedAtStart
            removed = outline.removedRows - removedAtStart
        }
        #endif
        let releaseStart = CACurrentMediaTime()
        window.dragging = false
        viewports.forEach { $0.viewDidEndLiveResize() }
        window.contentView?.viewDidEndLiveResize()
        NotificationCenter.default.post(name: NSWindow.didEndLiveResizeNotification, object: window)
        window.layoutIfNeeded()
        XCTAssertEqual(sidebar.bounds.height, page.bounds.height, accuracy: 1)
        #if DEBUG || CORPTIE_RESIZE_PROFILE
        if let outline, let immediate {
            XCTAssertEqual(outline.numberOfRows, 109)
            // Tail-only changes below the viewport must leave mounted rows
            // intact both during the gesture and at the final commit.
            XCTAssertEqual(added, 0)
            XCTAssertEqual(removed, 0)
            func checkViewport() {
                window.layoutIfNeeded()
                window.displayIfNeeded()
                let range = outline.rows(in: outline.visibleRect)
                XCTAssertGreaterThan(range.length, 5)
                for index in range.location..<NSMaxRange(range) {
                    XCTAssertNotNil(outline.rowView(atRow: index, makeIfNecessary: false))
                }
            }
            checkViewport()
            CATransaction.flush()
            XCTAssertEqual(outline.mountedRows, mountedAtStart)
            XCTAssertEqual(outline.removedRows, removedAtStart)
            print("MAIN-RESIZE immediate=\(immediate) releaseThroughFlushMs=\((CACurrentMediaTime() - releaseStart) * 1000)")
            outline.scrollRowToVisible(100)
            checkViewport()
            XCTAssertTrue(NSLocationInRange(100, outline.rows(in: outline.visibleRect)))
            print("MAIN-RESIZE immediate=\(immediate) added=\(added) removed=\(removed)")
        }
        #endif
        if scenario == .heightOnly {
            XCTAssertEqual(widths.count, 1)
        } else if window.contentView is WindowResizeViewport {
            XCTAssertGreaterThan(widthChanges, 1)
            XCTAssertLessThan(widthChanges, cpu.count / 2)
        } else {
            XCTAssertGreaterThan(widths.count, 10)
        }
        func summary(_ values: [Double]) -> String {
            let ordered = values.sorted()
            return [0.5, 0.95].map { String(format: "%.3f", ordered[Int(ceil(Double(ordered.count) * $0)) - 1]) }
                .joined(separator: "/")
        }
        print("RESIZE \(scenario.rawValue) rows=\(mounted) rotations=\(rotations) n=\(cpu.count) "
            + "p50/p95_ms sync=\(summary(sync)) mainCPU=\(summary(cpu)) "
            + "publicationCPU=\(publications.isEmpty ? "-" : summary(publications))")
    }

    private func descendants(_ view: NSView) -> [NSView] {
        [view] + view.subviews.flatMap { descendants($0) }
    }
}
