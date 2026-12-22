import Combine
import AppKit
import SwiftUI
import CorptieClientCore
import CorptieConversation
import XCTest
@testable import CorptieMac

@MainActor
final class SessionSwitchOptimizationTests: XCTestCase {
    func testNativeHostingInvalidatesOnlySelectionConsumers() {
        _ = NSApplication.shared
        let client = BackendClient()
        let selected = SelectionRenderCounter()
        let unrelated = SelectionRenderCounter()
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 400, height: 100),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: HStack {
            SelectionRenderProbe(client: client, counter: selected, readsSelection: true)
            SelectionRenderProbe(client: client, counter: unrelated, readsSelection: false)
        })
        window.orderBack(nil)
        defer { window.close() }
        window.contentView?.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.15))
        let selectedBefore = selected.count
        let unrelatedBefore = unrelated.count
        XCTAssertGreaterThan(selectedBefore, 0)
        XCTAssertGreaterThan(unrelatedBefore, 0)
        client.sessionSelectionController.select("session:render-probe")
        let deadline = Date().addingTimeInterval(1)
        while selected.count == selectedBefore && Date() < deadline {
            window.contentView?.layoutSubtreeIfNeeded()
            RunLoop.main.run(until: Date().addingTimeInterval(0.02))
        }
        XCTAssertGreaterThan(selected.count, selectedBefore)
        XCTAssertEqual(unrelated.count, unrelatedBefore)
    }

    func testWorkspaceContextUpdatesOnlyOwningSessionAndPreservesWarmHosts() throws {
        _ = NSApplication.shared
        let table = AppKitChatTimelineView.makeTableView()
        table.tableColumns[0].width = 480
        let coordinator = AppKitChatTimelineCoordinator(sessionID: "a", baseDirectory: "/tmp/a",
            followsLatest: .constant(false), onToggleExpansion: { _ in })
        func message(_ sessionID: String) -> AppKitChatTimelineRow {
            var row = AppKitChatTimelineRow(id: "message-" + sessionID, contentRevision: 1,
                nativeText: "Cached message", copyText: "Cached message", nativeStyle: .agent,
                title: "", metadata: "", expandableTurnId: nil, isExpanded: false, showsHeader: false)
            row.sessionID = sessionID
            return row
        }
        coordinator.apply(rows: [message("a")])
        let inactiveCell = try XCTUnwrap(coordinator.tableView(table,
            viewFor: table.tableColumns[0], row: 0) as? AppKitSharedMessageTextCell)
        let inactiveHostsBefore = inactiveCell.hostUpdateCount
        coordinator.switchSessionIfNeeded(to: "b", initialPosition: nil)
        coordinator.apply(rows: [message("b")])
        let activeCell = try XCTUnwrap(coordinator.tableView(table,
            viewFor: table.tableColumns[0], row: 0) as? AppKitSharedMessageTextCell)
        XCTAssertFalse(inactiveCell === activeCell)
        let activeHostsBefore = activeCell.hostUpdateCount
        coordinator.updateBaseDirectory("/tmp/b")
        let inactiveHost = try XCTUnwrap(inactiveCell.subviews.compactMap {
            $0 as? NSHostingView<MacSharedMessageTextCard>
        }.first)
        let activeHost = try XCTUnwrap(activeCell.subviews.compactMap {
            $0 as? NSHostingView<MacSharedMessageTextCard>
        }.first)
        XCTAssertEqual(inactiveCell.hostUpdateCount, inactiveHostsBefore)
        XCTAssertEqual(activeCell.hostUpdateCount, activeHostsBefore + 1)
        XCTAssertEqual(inactiveHost.rootView.baseDirectory, "/tmp/a")
        XCTAssertEqual(activeHost.rootView.baseDirectory, "/tmp/b")
        coordinator.updateBaseDirectory(" /tmp/b ")
        XCTAssertEqual(activeCell.hostUpdateCount, activeHostsBefore + 1)
        coordinator.updateBaseDirectory(nil)
        XCTAssertNil(activeHost.rootView.baseDirectory)
        XCTAssertEqual(inactiveHost.rootView.baseDirectory, "/tmp/a")
        coordinator.updateBaseDirectory("/tmp/b")
        let activeHostsAfter = activeCell.hostUpdateCount
        coordinator.switchSessionIfNeeded(to: "a", initialPosition: nil)
        coordinator.updateBaseDirectory("/tmp/a")
        coordinator.apply(rows: [message("a")])
        let returnedCell = try XCTUnwrap(coordinator.tableView(table,
            viewFor: table.tableColumns[0], row: 0) as? AppKitSharedMessageTextCell)
        XCTAssertTrue(returnedCell === inactiveCell)
        XCTAssertEqual(inactiveCell.hostUpdateCount, inactiveHostsBefore,
            "Returning to an unchanged Session must retain its existing host root")
        coordinator.updateBaseDirectory("/tmp/a-renamed")
        XCTAssertEqual(inactiveHost.rootView.baseDirectory, "/tmp/a-renamed")
        XCTAssertEqual(activeHost.rootView.baseDirectory, "/tmp/b")
        XCTAssertEqual(activeCell.hostUpdateCount, activeHostsAfter)
    }

    func testProjectHeaderEqualityRequiresActionScopeAndAllDisplayInputs() {
        let owner = NSObject(), otherOwner = NSObject()
        let project = Project(id: "project:header-equality", workspaceId: "workspace:test", name: "Project",
            description: "", status: "active", profile: "general", tags: [], contributorRoleIds: [],
            createdAt: "", updatedAt: "")
        func header(_ scope: AnyObject?) -> ConsoleProjectOutlineHeader {
            ConsoleProjectOutlineHeader(project: project, isExpanded: false, isSelected: false,
                isWorking: false, hasUnread: false, toggleExpanded: {}, createTask: {}, actionOwner: scope ?? NSObject())
        }
        let baseline = header(owner)
        XCTAssertEqual(baseline, header(owner))
        XCTAssertNotEqual(baseline, header(otherOwner))
        XCTAssertNotEqual(header(nil), header(nil), "Unscoped arbitrary closures cannot safely be skipped")
        let unscoped = header(nil)
        XCTAssertEqual(unscoped, unscoped, "Equality remains reflexive for an unscoped header")
        func changed(_ edit: (inout ConsoleProjectOutlineHeader) -> Void) -> ConsoleProjectOutlineHeader {
            var value = baseline; edit(&value); return value
        }
        XCTAssertNotEqual(baseline, changed { $0.isActive = false })
        let firstDevice = changed { $0.device = .init(id: "A", icon: .mac, name: "Remote") }
        XCTAssertNotEqual(baseline, firstDevice)
        XCTAssertNotEqual(firstDevice, changed { $0.device = .init(id: "B", icon: .mac, name: "Remote") })
        var renamedProject = project; renamedProject.name = "Renamed"
        let renamed = ConsoleProjectOutlineHeader(project: renamedProject, isExpanded: false, isSelected: false,
            isWorking: false, hasUnread: false, toggleExpanded: {}, createTask: {}, actionOwner: owner)
        XCTAssertNotEqual(baseline, renamed)
    }

    func testNativeProjectHeaderSkipsEqualParentUpdatesAndRefreshesChangedInputs() throws {
        let trace = SessionSwitchTrace.shared
        _ = NSApplication.shared
        let owner = NSObject()
        let project = Project(maintenanceBranch: "release/2.x", maintenanceBranchIsMain: false,
            id: "project:header-render", workspaceId: "workspace:test", name: "Project",
            description: "", status: "active", profile: "general", tags: [], contributorRoleIds: [],
            createdAt: "", updatedAt: "")
        func header(expanded: Bool = false, selected: Bool = false, working: Bool = false,
                    unread: Bool = false) -> ConsoleProjectOutlineHeader {
            ConsoleProjectOutlineHeader(project: project, device: .init(id: "remote", icon: .macMini, name: "Mac mini"),
                isExpanded: expanded, isSelected: selected,
                isWorking: working, hasUnread: unread, toggleExpanded: {}, createTask: {}, actionOwner: owner)
        }
        let host = NSHostingView(rootView: header().equatable().id(project.id))
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 400, height: 40),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host; window.orderBack(nil)
        defer { window.close() }
        func pump() {
            host.layoutSubtreeIfNeeded()
            RunLoop.main.run(until: Date().addingTimeInterval(0.1))
        }
        // AppKit window setup and first focus delivery can outlast the four
        // second trace. Measure each input change on an already mounted header.
        pump()
        pump()
        guard trace.begin(sessionID: "fixture:header-render") != nil else {
            throw XCTSkip("Run with Development CORPTIE_SESSION_SWITCH_TRACE=1 for native body counts")
        }
        defer { trace.end(reason: "test") }
        host.rootView = header(working: true).equatable().id(project.id)
        pump()
        let before = try XCTUnwrap(trace.snapshot?.projectHeaders[project.id]?.count)
        XCTAssertGreaterThan(before, 0)
        XCTAssertEqual(trace.projectHeaderInputs[project.id]?.working, true)
        host.rootView = header(working: true).equatable().id(project.id)
        pump()
        XCTAssertEqual(trace.snapshot?.projectHeaders[project.id]?.count, before)
        let changed = [header(), header(expanded: true), header(selected: true),
                       header(working: true), header(unread: true)]
        for value in changed {
            let id = try XCTUnwrap(trace.begin(sessionID: "fixture:header-render"))
            host.rootView = value.equatable().id(project.id)
            pump()
            let observation = try XCTUnwrap(trace.snapshot)
            XCTAssertEqual(observation.id, id)
            XCTAssertGreaterThan(observation.projectHeaders[project.id]?.changedInputs ?? 0, 0,
                "A real display input change must reach the native hosted header")
            XCTAssertEqual(trace.projectHeaderInputs[project.id]?.working, value.isWorking)
        }
    }

    private func singleInstallHarness() -> (SwitchReloadRecordingTable, NSScrollView, AppKitChatTimelineCoordinator) {
        _ = NSApplication.shared
        let table = SwitchReloadRecordingTable(frame: .init(x: 0, y: 0, width: 480, height: 240))
        let column = NSTableColumn(identifier: AppKitChatTimelineCoordinator.columnIdentifier)
        column.width = 480; table.addTableColumn(column); table.headerView = nil
        let scroll = AppKitChatTimelineView.makeScrollView(tableView: table)
        scroll.frame = .init(x: 0, y: 0, width: 480, height: 240)
        let coordinator = AppKitChatTimelineCoordinator(sessionID: "a",
            followsLatest: .constant(false), onToggleExpansion: { _ in })
        coordinator.attach(tableView: table, scrollView: scroll)
        return (table, scroll, coordinator)
    }

    private func installRow(_ id: String) -> AppKitChatTimelineRow {
        AppKitChatTimelineRow(id: id, contentRevision: 1, nativeText: "Message " + id,
            copyText: "Message " + id, nativeStyle: .agent, title: "", metadata: "",
            expandableTurnId: nil, isExpanded: false, showsHeader: false)
    }

    func testDeferredSessionReloadInstallsTargetRowsOnceWithoutEmptyIntermediate() {
        let (table, scroll, coordinator) = singleInstallHarness()
        withExtendedLifetime(scroll) {
            coordinator.apply(rows: [installRow("a")])
            table.reloadRowCounts.removeAll()
            coordinator.switchSessionIfNeeded(to: "b", initialPosition: nil, deferReloadUntilRowsArrive: true)
            XCTAssertTrue(table.reloadRowCounts.isEmpty)
            let target = [installRow("b1"), installRow("b2")]
            coordinator.apply(rows: target)
            XCTAssertEqual(table.reloadRowCounts, [2], "Only the complete target projection should reload")
            XCTAssertEqual(table.numberOfRows, 2)
            coordinator.apply(rows: target)
            XCTAssertEqual(table.reloadRowCounts, [2], "Unchanged same-Session rows should not reload")
        }
    }

    func testDeferredEmptyTargetCanSubsequentlyReceiveItsRows() {
        let (table, scroll, coordinator) = singleInstallHarness()
        withExtendedLifetime(scroll) {
            coordinator.apply(rows: [installRow("a")])
            table.reloadRowCounts.removeAll()
            coordinator.switchSessionIfNeeded(to: "empty", initialPosition: nil, deferReloadUntilRowsArrive: true)
            coordinator.apply(rows: [])
            XCTAssertEqual(table.reloadRowCounts, [0], "A genuinely empty target remains a valid projection")
            XCTAssertEqual(table.numberOfRows, 0)
            coordinator.apply(rows: [installRow("arrived")])
            XCTAssertEqual(table.numberOfRows, 1)
        }
    }

    func testDeferredSavedAnchorUsesTheInstalledTargetRows() {
        let (table, scroll, coordinator) = singleInstallHarness()
        withExtendedLifetime(scroll) {
            coordinator.apply(rows: (0..<40).map { installRow("a-\($0)") })
            let position = AppKitChatTimelinePosition(rowID: "b-18", offset: 3,
                absoluteScrollY: 0, followsLatest: false)
            coordinator.switchSessionIfNeeded(to: "b", initialPosition: position,
                deferReloadUntilRowsArrive: true)
            coordinator.apply(rows: (0..<40).map { installRow("b-\($0)") })
            scroll.layoutSubtreeIfNeeded()
            let expectedY = table.rect(ofRow: 18).minY + 3
            XCTAssertGreaterThan(expectedY, 0)
            XCTAssertEqual(scroll.contentView.bounds.minY, expectedY, accuracy: 4,
                "The first target projection must restore the saved target anchor")
        }
    }

    private func headerInputs(expanded: Bool = false, selected: Bool = false) -> SessionSwitchTrace.ProjectHeaderInputs {
        .init(title: "Project", avatarPath: nil, expanded: expanded, selected: selected,
              working: false, unread: false, chatSelected: false, chatRunning: false,
              unreadChat: false, active: true)
    }

    func testHeaderCountersDistinguishUnchangedChangedAndMissingBaseline() throws {
        let trace = SessionSwitchTrace(enabled: true, clock: { 100 })
        defer { trace.end(reason: "test") }
        trace.recordProjectHeader(projectID: "collapsed", inputs: headerInputs())
        XCTAssertNil(trace.snapshot)
        trace.begin(sessionID: "one")
        trace.recordProjectHeader(projectID: "collapsed", inputs: headerInputs())
        trace.recordProjectHeader(projectID: "collapsed", inputs: headerInputs(selected: true))
        trace.recordProjectHeader(projectID: "new", inputs: headerInputs(expanded: true))
        let metric = try XCTUnwrap(trace.snapshot?.projectHeaders["collapsed"])
        XCTAssertEqual(metric.count, 2)
        XCTAssertEqual(metric.unchangedInputs, 1)
        XCTAssertEqual(metric.changedInputs, 1)
        XCTAssertEqual(metric.collapsed, 2)
        XCTAssertEqual(trace.snapshot?.projectHeaders["new"]?.unknownInputs, 1)
        XCTAssertEqual(trace.snapshot?.projectHeaders["new"]?.collapsed, 0)
        trace.begin(sessionID: "two")
        XCTAssertTrue(trace.snapshot?.projectHeaders.isEmpty == true)
        trace.recordProjectHeader(projectID: "collapsed", inputs: headerInputs(selected: true))
        XCTAssertEqual(trace.snapshot?.projectHeaders["collapsed"]?.unchangedInputs, 1)
    }

    func testEntityCountersAreBoundedAndRejectWrongSessionAndExpiredWork() {
        var now = 100.0
        let trace = SessionSwitchTrace(enabled: true, clock: { now })
        defer { trace.end(reason: "test") }
        trace.begin(sessionID: "one")
        trace.recordDetailPanel(sessionID: "other")
        trace.recordCell(.hostAssigned, sessionID: "other", rowID: "wrong")
        trace.recordCell(.hostAssigned, sessionID: nil, rowID: "missing-session")
        XCTAssertEqual(trace.snapshot?.detailBodies, 0)
        XCTAssertTrue(trace.snapshot?.cells.isEmpty == true)
        for index in 0..<300 {
            trace.recordCell(.miss, sessionID: "one", rowID: "row-\(index)")
        }
        for index in 0..<70 {
            trace.recordProjectHeader(projectID: "project-\(index)", inputs: headerInputs())
        }
        XCTAssertEqual(trace.snapshot?.cells.count, 256)
        XCTAssertEqual(trace.snapshot?.projectHeaders.count, 64)
        XCTAssertLessThanOrEqual(trace.projectHeaderInputs.count, 64)
        XCTAssertEqual(trace.snapshot?.droppedEntities, 50)
        trace.recordCell(.hit, sessionID: "one", rowID: "row-0")
        trace.recordCell(.hostAssigned, sessionID: "one", rowID: "row-0")
        XCTAssertEqual(trace.snapshot?.cells["row-0"]?[.miss], 1)
        XCTAssertEqual(trace.snapshot?.cells["row-0"]?[.hit], 1)
        XCTAssertEqual(trace.snapshot?.cells["row-0"]?[.hostAssigned], 1)
        trace.recordDetailPanel(sessionID: "one")
        now += 5
        trace.recordDetailPanel(sessionID: "one")
        trace.recordCell(.hit, sessionID: "one", rowID: "row-0")
        XCTAssertEqual(trace.snapshot?.detailBodies, 1)
        XCTAssertEqual(trace.snapshot?.cells["row-0"]?[.hit], 1)
    }

    func testDisabledEntityCountersDoNotEvaluateInputsOrReadClock() {
        let trace = SessionSwitchTrace(enabled: false, clock: {
            XCTFail("Disabled counters must not read clock")
            return 0
        })
        func unexpectedInputs() -> SessionSwitchTrace.ProjectHeaderInputs {
            XCTFail("Disabled counters must not evaluate input construction")
            return headerInputs()
        }
        trace.recordProjectHeader(projectID: "project", inputs: unexpectedInputs())
        trace.recordDetailPanel(sessionID: "one")
        trace.recordCell(.miss, sessionID: "one", rowID: "row")
        XCTAssertTrue(trace.projectHeaderInputs.isEmpty)
        XCTAssertNil(trace.snapshot)
    }

    func testSwitchTraceRejectsOldSessionAndSupersededSegments() {
        var now = 100.0
        let trace = SessionSwitchTrace(enabled: true, clock: { now })
        defer { trace.end(reason: "test") }
        let firstID = trace.begin(sessionID: "one", eventTimestamp: 99.9)
        let oldSegment = trace.start(.timelineApply, sessionID: "one")
        now = 100.02
        let secondID = trace.begin(sessionID: "two")
        XCTAssertNotEqual(firstID, secondID)
        XCTAssertNil(trace.start(.cardHost, sessionID: "one"))
        trace.mark(.viewportLayout, sessionID: "one")
        trace.finish(oldSegment)
        XCTAssertTrue(trace.snapshot?.metrics.isEmpty == true)
        trace.mark(.viewportLayout, sessionID: "two")
        now = 100.05
        trace.mark(.viewportLayout, sessionID: "two")
        XCTAssertEqual(trace.snapshot?.firstStageMilliseconds[.viewportLayout] ?? -1, 0, accuracy: 0.001)
        XCTAssertEqual(trace.snapshot?.metrics[.viewportLayout]?.count, 2)
    }

    func testSwitchTraceMeasuresNestedWorkWithoutClaimingPaint() {
        var now = 100.0
        let trace = SessionSwitchTrace(enabled: true, clock: { now })
        defer { trace.end(reason: "test") }
        let id = trace.begin(sessionID: "one", eventTimestamp: 99.95)
        XCTAssertEqual(trace.snapshot?.eventQueueMilliseconds ?? -1, 50, accuracy: 0.001)
        trace.ensureSelection(sessionID: "one")
        XCTAssertEqual(trace.snapshot?.id, id)
        let outer = trace.start(.timelineUpdate, sessionID: "one")
        now += 0.01
        let inner = trace.start(.timelineApply, sessionID: "one")
        now += 0.02
        trace.finish(inner)
        now += 0.01
        trace.finish(outer)
        XCTAssertEqual(trace.snapshot?.metrics[.timelineApply]?.totalMilliseconds ?? -1, 20, accuracy: 0.001)
        XCTAssertEqual(trace.snapshot?.metrics[.timelineUpdate]?.totalMilliseconds ?? -1, 40, accuracy: 0.001)
        XCTAssertNil(trace.snapshot?.firstStageMilliseconds[.viewportLayout])
        now += 5
        XCTAssertNil(trace.start(.cardHost))
        trace.mark(.viewportLayout)
        XCTAssertNil(trace.snapshot?.firstStageMilliseconds[.viewportLayout])
    }

    func testSwitchTraceDisabledDoesNotReadClockOrCreateState() {
        let trace = SessionSwitchTrace(enabled: false, clock: {
            XCTFail("Disabled diagnostics must not read the clock")
            return 0
        })
        XCTAssertNil(trace.begin(sessionID: "one", eventTimestamp: 1))
        trace.ensureSelection(sessionID: "one")
        trace.mark(.outlineHit)
        XCTAssertNil(trace.start(.rowMapping))
        trace.finish(nil)
        trace.end(reason: "test")
        XCTAssertNil(trace.snapshot)
    }

    func testSwitchTraceDoesNotInventQueueLatencyForMissingOrFutureEvents() {
        let trace = SessionSwitchTrace(enabled: true, clock: { 100 })
        defer { trace.end(reason: "test") }
        for timestamp in [nil, 0, 101] as [Double?] {
            trace.begin(sessionID: "one", eventTimestamp: timestamp)
            XCTAssertNil(trace.snapshot?.eventQueueMilliseconds)
        }
    }

    func testSwitchTracePreservesBlockingWorkThatOutlastsObservationWindow() {
        var now = 100.0
        let trace = SessionSwitchTrace(enabled: true, clock: { now })
        defer { trace.end(reason: "test") }
        trace.begin(sessionID: "one")
        let segment = trace.start(.timelineApply, sessionID: "one")
        now += 6
        trace.finish(segment)
        XCTAssertEqual(trace.snapshot?.metrics[.timelineApply]?.totalMilliseconds ?? -1, 6000, accuracy: 0.001)
        XCTAssertNil(trace.start(.cardHost))
    }

    func testFullConsoleWarmTaskSwitchUpdatesContentWithoutReplacingSplitRoots() throws {
        _ = NSApplication.shared
        let client = BackendClient.shared
        let store = client.appState
        let prefix = "fixture:console-switch-\(UUID().uuidString)"
        let ids = [prefix + "-one", prefix + "-two"]
        let workerSessionIDs = ids.map { $0 + "-task" }
        let projectIDs = ids.map { $0 + "-project" }
        defer {
            client.sessionSelectionController.clear()
            for id in ids { SessionTimelineRepository.shared.remove(id) }
            _ = store.apply(changeSet: .init(snapshotRequired: false, baseRevision: store.revision,
                revision: store.revision + 1,
                upserts: .init(sessions: [], tasks: [], projects: [], roles: [], skills: [], repositories: [], integrationRuns: []),
                deletes: .init(sessions: ids, tasks: workerSessionIDs, projects: projectIDs, roles: [], skills: [], repositories: [], integrationRuns: [])))
        }
        let fixture = ChatPerformanceFixture.make(configuration: .init(turnCount: 2, rawItemCount: 10, longMessageCharacters: 200))
        func seedFixtures() {
            for index in ids.indices {
                let project = Project(id: projectIDs[index], workspaceId: "workspace:" + projectIDs[index], name: "Switch project \(index)",
                    description: "", status: "active", profile: "general", tags: [], contributorRoleIds: [],
                    createdAt: "2026-10-24", updatedAt: "2026-10-24")
                store.hydrate(projects: [project])
                _ = store.acceptWorkerSession(CorptieWorkerSession(id: workerSessionIDs[index], projectId: projectIDs[index],
                    title: "Switch task \(index)",   priority: "medium",
                    lifecycleState: "todo", mainRoleId: nil, currentSessionId: ids[index], executionStatus: "idle",
                    createdAt: "2026-10-24", updatedAt: "2026-10-24"))
                _ = store.acceptCreatedSession(TaskSession(id: ids[index], title: "Switch task \(index)", agent: "Fixture",
                    roleId: nil, sessionKind: .worker, projectId: projectIDs[index], workerSessionId: workerSessionIDs[index], status: .complete,
                    progress: 1, summary: "", suggestedOptions: nil, suggestedPrompt: nil, activityStatus: nil,
                    updatedAt: "2026-10-24", accent: .cyan, archived: false, pinned: false, sortOrder: 0, capabilities: nil, external: nil))
                client.storeCachedDetail(fixture.detail, for: ids[index], timelineRevision: 0)
            }
        }
        seedFixtures()
        store.reportStateStreamConnected()
        client.sessionSelectionController.select(ids[0])
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1480, height: 900),
            styleMask: [.titled, .resizable], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        // Route to the fixture explicitly so initial Console restoration does
        // not replace it with a persisted user selection or an empty default.
        let router = AppTabRouter()
        router.pendingSessionId = ids[0]
        // The window owns the shared split. Mount the same sidebar slot and
        // detail hierarchy as MainWindowContentView while keeping the test router.
        let sidebarController = MainSidebarController()
        let sidebar = TabSidebarState(tab: .console)
        let outline = ConsoleOutlineProjectionStore(defaults: .standard)
        let host = NSHostingView(rootView: ConsoleWindowSplitView(
            mode: .sessionList, isActive: true, sharedSidebar: MainSidebar.shared
        ) {
            MainSidebarSlot(controller: sidebarController)
        } detail: {
            UnifiedConsoleView(outlineProjectionStore: outline).environmentObject(router).environmentObject(sidebar)
                .environment(\.mainSidebarController, SidebarReference(sidebarController))
        })
        host.sizingOptions = []
        window.contentView = host
        window.orderBack(nil)
        defer { window.close() }
        func descendants(_ view: NSView) -> [NSView] { [view] + view.subviews.flatMap(descendants) }
        func pump(_ seconds: TimeInterval) {
            let deadline = Date().addingTimeInterval(seconds)
            repeat {
                host.layoutSubtreeIfNeeded()
                RunLoop.main.run(until: Date().addingTimeInterval(0.02))
            } while Date() < deadline
        }
        func editor() -> NSTextView? {
            descendants(host).compactMap { $0 as? NSTextView }.first { $0.isEditable }
        }
        pump(2)
        // Console activation refreshes entities; this isolated fixture has no
        // HTTP server. After that initial refresh settles, simulate the next
        // authoritative connected-state event before testing the warm UI path.
        // Initial hydration may have replaced this isolated in-memory inventory.
        seedFixtures()
        store.reportStateStreamConnected()
        router.pendingSessionId = ids[0]
        client.sessionSelectionController.select(ids[0])
        pump(0.5)
        let split = try XCTUnwrap(descendants(host).compactMap { $0 as? ConsoleNativeSplitView }.first)
        var responder: NSResponder? = split
        var controller: (any ConsoleSplitContentUpdating)?
        while let current = responder {
            if let value = current as? any ConsoleSplitContentUpdating { controller = value; break }
            responder = current.nextResponder
        }
        let splitController = try XCTUnwrap(controller)
        let firstEditor = try XCTUnwrap(editor(),
            "Warm fixture: online=\(client.isOnline), selected=\(client.selectedSession?.id ?? "nil"), nativeTextViews=\(descendants(host).compactMap { $0 as? NSTextView }.count)")
        firstEditor.insertText("first session draft", replacementRange: NSRange(location: 0, length: firstEditor.string.utf16.count))
        pump(0.4)
        let before = splitController.contentUpdateCount
        client.sessionSelectionController.select(ids[1])
        pump(1)
        XCTAssertEqual(editor()?.string, "")
        XCTAssertEqual(splitController.contentUpdateCount, before,
            "A pure warm Task switch must update pane consumers, not replace native split roots")
        client.sessionSelectionController.select(ids[0])
        pump(1)
        XCTAssertEqual(editor()?.string, "first session draft")
        XCTAssertEqual(splitController.contentUpdateCount, before)
        XCTAssertTrue(descendants(host).contains { $0 === split })

        // Filtering defaults notifications must still propagate a real
        // preference change made by another window using the existing key.
        let defaults = CorptieAppEnvironment.userDefaults
        let sortKey = "console.workOutline.sort"
        let previousSort = defaults.string(forKey: sortKey)
        defer {
            if let previousSort { defaults.set(previousSort, forKey: sortKey) }
            else { defaults.removeObject(forKey: sortKey) }
        }
        // The outline now lives in its own host. The preference must reach
        // that host without causing the window's outer split to be replaced.
        let nextSort = previousSort == "name" ? "updated" : "name"
        let previousCount = outline.computationCount
        defaults.set(nextSort, forKey: sortKey)
        pump(0.4)
        XCTAssertGreaterThan(outline.computationCount, previousCount)
        XCTAssertEqual(outline.preparedKey?.sort.rawValue, nextSort)
        XCTAssertEqual(splitController.contentUpdateCount, before)
        XCTAssertEqual(editor()?.string, "first session draft")
        XCTAssertEqual(client.sessionSelectionController.selectedSessionID, ids[0])
    }

    private func rowsContext(signature: String = "one", source: String = "source",
                             locale: String = "zh_CN", expanded: Set<String> = [],
                             items: [[CodexThreadItem]] = [], allowsFork: Bool = true,
                             workspace: Bool = false) -> PreparedRowsContext {
        PreparedRowsContext(signature: signature, sourceSignature: source, entryIDs: items.flatMap { $0.map(\.id) },
            entryItems: items, expandedTurnIDs: expanded, localeID: locale, languageCode: "zh",
            isWorkspaceCard: workspace, sessionTitle: "Title", workingDirectory: nil,
            allowsFork: allowsFork, forkUnavailableReason: nil)
    }

    func testPreparedRowsEmptyHitAndRenderInputsInvalidate() throws {
        let cache = SessionPresentationCache()
        let context = rowsContext()
        cache.storePreparedRows([], for: "one", context: context, sourceItems: [])
        XCTAssertNotNil(cache.preparedRows(for: "one", context: context), "A prepared empty Session is a hit")
        for changed in [rowsContext(signature: "two"), rowsContext(source: "two"),
                        rowsContext(locale: "en_US"), rowsContext(expanded: ["turn"]),
                        rowsContext(allowsFork: false), rowsContext(workspace: true)] {
            XCTAssertNil(cache.preparedRows(for: "one", context: changed))
        }
        let items = ChatPerformanceFixture.make(configuration: .init(turnCount: 1, rawItemCount: 3,
            longMessageCharacters: 20)).detail.items
        XCTAssertNil(cache.preparedRows(for: "one", context: rowsContext(items: [items])),
            "Payload participates even when callers accidentally reuse a source signature")
    }

    func testPreparedRowsBoundedEvictionPruneAndDisplayInvalidation() {
        let cache = SessionPresentationCache(capacity: 2)
        let context = rowsContext()
        for id in ["one", "two", "three"] {
            cache.storePreparedRows([], for: id, context: context, sourceItems: [])
        }
        XCTAssertNotNil(cache.preparedRows(for: "one", context: context))
        cache.storePreparedRows([], for: "four", context: context, sourceItems: [])
        XCTAssertEqual(cache.preparedRowsCount, 3)
        XCTAssertNil(cache.preparedRows(for: "two", context: context))
        cache.prune(to: ["one", "four"])
        XCTAssertEqual(cache.preparedRowsCount, 2)
        let display = DetailDisplayCache(sessionId: "one", displayItems: [], displayEntries: [],
            totalDisplayEntryCount: 0, visibleMessageLimit: 20, signature: "new", sourceSignature: "new")
        cache.store(display)
        XCTAssertNil(cache.preparedRows(for: "one", context: context))
        cache.storePreparedRows([], for: "one", context: context, sourceItems: [])
        cache.store(display)
        XCTAssertNotNil(cache.preparedRows(for: "one", context: context), "An unchanged display store must preserve prepared rows")
        cache.invalidatePreparedRows(for: "one")
        XCTAssertNil(cache.preparedRows(for: "one", context: context))
    }

    func testPreparedRowsRejectOversizedAndRunningProjections() throws {
        let cache = SessionPresentationCache()
        let fixture = ChatPerformanceFixture.make(configuration: .init(turnCount: 1, rawItemCount: 3,
            longMessageCharacters: 20))
        let item = try XCTUnwrap(fixture.detail.items.first)
        let builder = ConversationNativeRowBuilder(sessionTitle: "Title", workingDirectory: nil,
            allowsFork: true, forkUnavailableReason: nil, imageURL: { _ in nil })
        let row = builder.nativeAppKitRow(.init(kind: .message(item)), expandedTurnIds: [])
        let context = rowsContext(items: [[item]])
        cache.storePreparedRows(Array(repeating: row, count: 257), for: "one", context: context, sourceItems: [item])
        XCTAssertNil(cache.preparedRows(for: "one", context: context))
        cache.storePreparedRows([], for: "one", context: context, sourceItems: Array(repeating: item, count: 2_001))
        XCTAssertNil(cache.preparedRows(for: "one", context: context))
        func decodedItem(text: String, running: Bool = false) throws -> CodexThreadItem {
            try JSONDecoder().decode(CodexThreadItem.self, from: JSONSerialization.data(withJSONObject: [
                "id": "same-id", "turnId": "turn", "turnStatus": running ? "running" : "completed",
                "type": running ? "commandExecution" : "agentMessage", "title": "Fixture",
                "text": text, "status": running ? "inProgress" : "completed"
            ]))
        }
        let large = try decodedItem(text: String(repeating: "x", count: 250_001))
        cache.storePreparedRows([row], for: "one", context: context, sourceItems: [large])
        XCTAssertNil(cache.preparedRows(for: "one", context: context))
        let running = try decodedItem(text: "running", running: true)
        let runningRows = [builder.nativeAppKitRow(.init(kind: .process(turnId: "turn", items: [running])), expandedTurnIds: [])]
        XCTAssertEqual(runningRows.first?.processState, .running)
        cache.storePreparedRows(runningRows, for: "one", context: context, sourceItems: [running])
        XCTAssertNil(cache.preparedRows(for: "one", context: context))
        let old = try decodedItem(text: "old content")
        let new = try decodedItem(text: "new content")
        let oldContext = rowsContext(items: [[old]])
        cache.storePreparedRows([row], for: "one", context: oldContext, sourceItems: [old])
        XCTAssertNil(cache.preparedRows(for: "one", context: rowsContext(items: [[new]])),
            "Same ID, source signature and row count must not conceal a content edit")
    }

    private func task(_ id: String = "task:one", current: String? = nil) -> CorptieWorkerSession {
        var value = CorptieWorkerSession(id: id, projectId: "project:one", title: id,
            priority: "medium", lifecycleState: "todo", mainRoleId: nil, currentSessionId: current,
            executionStatus: "idle", createdAt: "2026-09-01", updatedAt: "2026-09-01")
        value.logicalSessionId = "logical:" + id
        return value
    }

    private func session(_ id: String, workerSessionID: String? = "task:one", archived: Bool = false,
                         updatedAt: String = "2026-09-01", status: TaskStatus = .complete) -> TaskSession {
        var value = TaskSession(id: id, title: id, agent: "Fixture", roleId: nil, sessionKind: .worker,
            projectId: "project:one", workerSessionId: workerSessionID, status: status, progress: 0, summary: "",
            suggestedOptions: nil, suggestedPrompt: nil, activityStatus: nil, updatedAt: updatedAt,
            accent: .cyan, archived: archived, pinned: false, sortOrder: 0, capabilities: nil, external: nil)
        value.logicalSessionId = workerSessionID.map { "logical:" + $0 }
        return value
    }

    func testAmbiguousLogicalOwnerCannotSelectOrAnimateALegacyRow() {
        let sessions = [session("old"), session("latest", updatedAt: "2026-09-03", status: .running),
            session("archived", archived: true), session("foreign", workerSessionID: "task:other")]
        let lookup = TaskSessionLookup(sessions: sessions)
        for current in [nil, "old", "latest", "archived", "foreign", "missing", " latest ", ""] as [String?] {
            var task = task(current: current)
            task.executionStatus = "running"
            XCTAssertEqual(lookup.session(for: task), ConsoleTaskSelectionPolicy.session(for: task, in: sessions))
            XCTAssertNil(lookup.session(for: task))
            XCTAssertEqual(lookup.activity(for: task), .noSession)
        }
    }

    func testIndexRefreshesForContentRebindingDeletionAndReorder() {
        let store = SessionIndexStore()
        let first = [session("one"), session("two", workerSessionID: "task:two")]
        store.replaceAll(with: first)
        XCTAssertEqual(store.taskSessionLookup.session(for: task())?.id, "one")
        let rebound = [session("two", workerSessionID: "task:one", status: .running)]
        store.replaceAll(with: rebound)
        XCTAssertEqual(store.taskSessionLookup.session(for: task())?.id, "two")
        XCTAssertEqual(store.taskSessionLookup.activity(for: task()), .processing)
        store.beginReorder()
        store.replaceAll(with: [session("two", workerSessionID: "task:other")])
        XCTAssertNil(store.taskSessionLookup.session(for: task()))
        store.endReorder(authoritativeSessions: [])
        XCTAssertNil(store.taskSessionLookup.session(for: task()))
    }

    func testRepeatedSelectionDoesNotPruneCollectionsAndArchivePinsAreReleased() {
        let client = BackendClient()
        client.retainResidentSessionCaches(activeSessionIDs: ["active"])
        let before = client.residentCachePruneCount
        for index in 0..<100 {
            client.sessionSelectionController.select("archive-\(index)")
            client.retainResidentSessionCaches()
        }
        XCTAssertEqual(client.residentCachePruneCount, before)
        client.sessionSelectionController.clear()
        client.retainResidentSessionCaches()
        client.retainResidentSessionCaches(activeSessionIDs: ["replacement"])
        XCTAssertEqual(client.residentCachePruneCount, before + 1)
    }

    func testPinHandoffPreservesDestinationAndReturnsToBoundedStorage() {
        var cache = ResidentSessionCache<Int>(capacity: 1)
        cache.pin(["one"])
        cache.store(1, for: "one")
        cache.setPinned(true, for: "two")
        cache.store(2, for: "two")
        cache.setPinned(false, for: "one")
        XCTAssertNil(cache.peek("one"))
        XCTAssertEqual(cache.peek("two"), 2)
    }

    func testOutlineProjectionIgnoresSelectionAndInvalidatesEachInput() async {
        let store = ConsoleOutlineProjectionStore()
        let base = ConsoleOutlineProjectionKey(entityRevision: 1, sessionRevision: 1, search: "", sort: .standard)
        for _ in 0..<100 {
            await store.prepare(key: base, tasks: [task()], projects: [], sessions: [])
            XCTAssertEqual(store.prepared.tasksByProjectID["project:one"]?.count, 1)
        }
        XCTAssertEqual(store.computationCount, 1)
        XCTAssertFalse(store.lastComputationUsedMainThread)
        for key in [
            ConsoleOutlineProjectionKey(entityRevision: 2, sessionRevision: 1, search: "", sort: .standard),
            ConsoleOutlineProjectionKey(entityRevision: 2, sessionRevision: 2, search: "", sort: .standard),
            ConsoleOutlineProjectionKey(entityRevision: 2, sessionRevision: 2, search: "query", sort: .standard),
            ConsoleOutlineProjectionKey(entityRevision: 2, sessionRevision: 2, search: "query", sort: .updated),
            ConsoleOutlineProjectionKey(entityRevision: 2, sessionRevision: 2, search: "query", sort: .updated,
                expandedWorkerSessionIDs: ["task:parent"])
        ] { await store.prepare(key: key, tasks: [task()], projects: [], sessions: []) }
        XCTAssertEqual(store.computationCount, 6)
    }

    func testProjectionRejectsAnObsoleteInventoryBeforePublishing() async {
        let store = ConsoleOutlineProjectionStore()
        let key = ConsoleOutlineProjectionKey(entityRevision: 1, sessionRevision: 0, search: "", sort: .standard)
        await store.prepare(key: key, tasks: [task()], projects: [], sessions: [], isCurrent: { false })
        XCTAssertNil(store.preparedKey)
        XCTAssertEqual(store.computationCount, 0)
        XCTAssertTrue(store.prepared.projects.isEmpty)
    }

    func testArchiveProjectionPreparesDeduplicatedRowsAndSearchBeforeDisclosure() async {
        var archivedTask = task("task:archive")
        archivedTask.archived = true
        let duplicate = session("duplicate", workerSessionID: archivedTask.id, archived: true)
        let history = session("history", workerSessionID: "task:history", archived: true)
        let rows = [SessionRowModel(session: duplicate), SessionRowModel(session: history)]
        let store = ConsoleOutlineProjectionStore()
        let key = ConsoleOutlineProjectionKey(entityRevision: 1, sessionRevision: 0, search: "", sort: .standard,
            showsArchive: true)
        await store.prepare(key: key, tasks: [archivedTask], projects: [], sessions: [], archivedRows: rows)
        XCTAssertEqual(store.prepared.archivedTasksByProjectID["project:one"]?.map(\.id), [archivedTask.id])
        XCTAssertEqual(store.prepared.archivedRowsByProjectID["project:one"]?.map(\.id), [history.id])
        await store.prepare(key: .init(entityRevision: 1, sessionRevision: 0, search: "history", sort: .standard,
            showsArchive: true), tasks: [archivedTask], projects: [], sessions: [], archivedRows: rows)
        XCTAssertTrue(store.prepared.archivedTasksByProjectID.isEmpty)
        XCTAssertEqual(store.prepared.archivedRowsByProjectID["project:one"]?.map(\.id), [history.id])
    }

    func testTaskLookupBenchmarkReportsEquivalentResults() {
        let sessions = (0..<1000).map { session("session:\($0)", workerSessionID: "task:\($0)") }
        let tasks = (0..<1000).map { task("task:\($0)") }
        let start = ContinuousClock.now
        let scanned = tasks.map { ConsoleTaskSelectionPolicy.session(for: $0, in: sessions)?.id }
        let scanDuration = start.duration(to: .now)
        let indexedStart = ContinuousClock.now
        let lookup = TaskSessionLookup(sessions: sessions)
        let indexed = tasks.map { lookup.session(for: $0)?.id }
        let indexedDuration = indexedStart.duration(to: .now)
        XCTAssertEqual(scanned, indexed)
        print("[perf] task binding 1000x1000 scan=\(scanDuration) index-build-and-lookup=\(indexedDuration)")
    }
}

@MainActor
private final class SelectionRenderCounter {
    var count = 0
}

private struct SelectionRenderProbe: View {
    @ObservedObject var client: BackendClient
    let counter: SelectionRenderCounter
    let readsSelection: Bool

    var body: some View {
        counter.count += 1
        return Text(readsSelection ? (client.selectedSession?.id ?? "none") : (client.isOnline ? "online" : "offline"))
    }
}

@MainActor
private final class SwitchReloadRecordingTable: NSTableView {
    var reloadRowCounts: [Int] = []
    override func reloadData() {
        reloadRowCounts.append(dataSource?.numberOfRows?(in: self) ?? -1)
        super.reloadData()
    }
}
