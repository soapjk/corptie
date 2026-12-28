import SwiftUI
import XCTest
import CorptieClientCore
@testable import CorptieMac

@MainActor
final class ProcessCardMigrationTests: XCTestCase {
    func testInPlaceProcessExpansionRekeysTheCachedCell() throws {
        _ = NSApplication.shared
        let table = AppKitChatTimelineView.makeTableView()
        let scroll = AppKitChatTimelineView.makeScrollView(tableView: table)
        let coordinator = AppKitChatTimelineView.Coordinator(followsLatest: .constant(false),
            useSharedProcessCards: true, onToggleExpansion: { _ in })
        coordinator.attach(tableView: table, scrollView: scroll)
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 480, height: 600),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.contentView = scroll
        defer { window.orderOut(nil) }
        coordinator.apply(rows: [row(expanded: false)])
        window.contentView?.layoutSubtreeIfNeeded()
        for revision in [1, 0, 1, 0, 1] {
            let current = try XCTUnwrap(table.view(atColumn: 0, row: 0, makeIfNecessary: true) as? AppKitSharedMessageTextCell)
            let model = row(expanded: revision == 1, revision: revision, stepCount: 40)
            coordinator.apply(rows: [model])
            let count = current.contentConfigurationCount
            let cached = try XCTUnwrap(coordinator.tableView(table, viewFor: table.tableColumns[0], row: 0) as? AppKitSharedMessageTextCell)
            XCTAssertTrue(cached === current, "In-place changes must move the cache key, not create a second cell")
            XCTAssertEqual(cached.contentConfigurationCount, count, "A valid cache hit must not reconfigure content")
            XCTAssertTrue(cached.updateLayoutIfContentUnchanged(model, availableWidth: table.tableColumns[0].width))
            table.layoutSubtreeIfNeeded()
            XCTAssertFalse(coordinator.responds(to: #selector(NSTableViewDelegate.tableView(_:heightOfRow:))))
            let height = table.rect(ofRow: 0).height
            XCTAssertTrue(height.isFinite)
            if model.isExpanded {
                XCTAssertEqual(table.numberOfRows, 2)
                XCTAssertLessThan(height, 600)
            }
            else { XCTAssertLessThan(height, 100) }
        }
    }

    func testStaleCachedProcessContentIsRepairedBeforeReturningCell() throws {
        _ = NSApplication.shared
        let table = AppKitChatTimelineView.makeTableView()
        let scroll = AppKitChatTimelineView.makeScrollView(tableView: table)
        var toggled: String?
        let coordinator = AppKitChatTimelineView.Coordinator(followsLatest: .constant(false),
            useSharedProcessCards: true, onToggleExpansion: { toggled = $0 })
        coordinator.attach(tableView: table, scrollView: scroll)
        let expected = row(expanded: false, revision: 0)
        coordinator.apply(rows: [expected])
        let cell = try XCTUnwrap(coordinator.tableView(table, viewFor: table.tableColumns[0], row: 0) as? AppKitSharedMessageTextCell)
        // Simulate an AppKit reuse/in-place mutation after the cache entry was installed.
        cell.setContent(row(expanded: true, revision: 1, turn: "other"), availableWidth: 480, onToggleExpansion: { _ in })
        let repaired = try XCTUnwrap(coordinator.tableView(table, viewFor: table.tableColumns[0], row: 0) as? AppKitSharedMessageTextCell)
        XCTAssertTrue(repaired.updateLayoutIfContentUnchanged(expected, availableWidth: table.tableColumns[0].width))
        repaired.toggleRepresentedProcess()
        XCTAssertEqual(toggled, "turn")
    }

    func testSharedUserMessageCardRetainsProcessingStatus() throws {
        let queued = try XCTUnwrap(UserMessageStatusPresentation(
            authoritativeStatus: "queued", legacyStatus: nil, queuePosition: 2
        ))
        let row = AppKitChatTimelineRow(
            id: "user-status", contentRevision: 1, nativeText: "Hello", copyText: "Hello",
            nativeStyle: .user, title: "", metadata: "", expandableTurnId: nil,
            isExpanded: false, showsHeader: false, messageStatus: queued
        )
        XCTAssertTrue(MacSharedMessageTextCard.supports(row))
        let layout = LegacyTimelineLayoutReference.shared.layout(for: row, columnWidth: 400)
        let card = MacSharedMessageTextCard(row: row, layout: layout)
        XCTAssertEqual(card.presentedMessageStatus, queued)
        XCTAssertTrue(row.showsMessageStatusBar)
    }

    func testTelegramProcessSecondsAdvanceWithoutNewRows() async throws {
        let row = AppKitChatTimelineRow(id: "live-clock", contentRevision: 1, nativeText: "", copyText: "",
            nativeStyle: .process, title: "", metadata: "", expandableTurnId: "turn", isExpanded: false,
            processCount: 5, processStartedAt: Date().addingTimeInterval(-12), processState: .running)
        let timeline = AppKitChatTimelineView(sessionID: "clock", rows: [row], scrollToBottomRevision: 0,
            canAdvanceProcessClock: true, followsLatest: .constant(true), onToggleExpansion: { _ in })
        let host = NSHostingView(rootView: timeline)
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 480, height: 400),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.contentView = host
        window.orderBack(nil)
        defer { window.orderOut(nil); window.contentView = nil }
        func cell(in view: NSView) -> AppKitSharedMessageTextCell? {
            if let match = view as? AppKitSharedMessageTextCell { return match }
            for child in view.subviews { if let match = cell(in: child) { return match } }
            return nil
        }
        try await Task.sleep(for: .milliseconds(1350))
        let mounted = try XCTUnwrap(cell(in: host))
        XCTAssertTrue(mounted.processClockActive)
        let first = try XCTUnwrap(mounted.displayedProcessElapsed)
        let updates = mounted.hostUpdateCount
        try await Task.sleep(for: .milliseconds(1200))
        XCTAssertNotEqual(mounted.displayedProcessElapsed, first)
        XCTAssertEqual(mounted.hostUpdateCount, updates)
    }

    func testSharedProcessCellUpdatesElapsedTextWithoutRemeasuring() {
        _ = NSApplication.shared
        let start = Date(timeIntervalSince1970: 1_000)
        let process = AppKitChatTimelineRow(
            id: "shared-clock", contentRevision: 1, nativeText: "", copyText: "",
            nativeStyle: .process, title: "", metadata: "", expandableTurnId: "turn",
            isExpanded: false, processCount: 1, processDuration: "4.0s",
            processStartedAt: start, processState: .running
        )
        let cell = AppKitSharedMessageTextCell(identifier: .init("shared-clock"))
        cell.setContent(process, availableWidth: 320, onToggleExpansion: { _ in })
        let configurations = cell.contentConfigurationCount
        let widthUpdates = cell.widthLayoutUpdateCount
        let hostUpdates = cell.hostUpdateCount
        cell.refreshProcessElapsed(now: start.addingTimeInterval(5))
        XCTAssertEqual(cell.displayedProcessElapsed, "5s")
        cell.refreshProcessElapsed(now: start.addingTimeInterval(6))
        XCTAssertEqual(cell.displayedProcessElapsed, "6s")
        XCTAssertEqual(cell.contentConfigurationCount, configurations)
        XCTAssertEqual(cell.widthLayoutUpdateCount, widthUpdates)
        let tickStart = ProcessInfo.processInfo.systemUptime
        for tick in 0..<1000 {
            cell.refreshProcessElapsed(now: start.addingTimeInterval(6 + Double(tick) * ConversationProcessPresentation.elapsedRefreshInterval))
        }
        XCTAssertEqual(cell.hostUpdateCount, hostUpdates, "Clock ticks only invalidate the summary text leaf")
        XCTAssertEqual(cell.widthLayoutUpdateCount, widthUpdates)
        print("PROCESS_CLOCK 1000 localized ticks ms=\((ProcessInfo.processInfo.systemUptime - tickStart) * 1000)")
    }

    func testThousandProcessRowsReuseAndScrollWithinNativeBudget() throws {
        guard ProcessInfo.processInfo.environment["CORPTIE_PROCESS_AB"] == "1" else {
            throw XCTSkip("Opt-in real-list performance gate")
        }
        _ = NSApplication.shared
        let rows = (0..<1000).map { row(expanded: $0.isMultiple(of: 4), turn: "turn-\($0)") }
        let frame = CGRect(x: 0, y: 0, width: 480, height: 600)
        // The legacy coordinator deliberately nils cell identifiers for its
        // semantic cache. Keep it as the native reference only. Exercise the
        // app's actual NSTableView reuse path on the shared-card side.
        let native = AppKitChatTimelineView.makeTableView()
        let scroll = AppKitChatTimelineView.makeScrollView(tableView: native)
        let coordinator = AppKitChatTimelineView.Coordinator(followsLatest: .constant(false),
            useSharedProcessCards: false, onToggleExpansion: { _ in })
        coordinator.attach(tableView: native, scrollView: scroll)
        let nativeWindow = NSWindow(contentRect: frame, styleMask: .borderless, backing: .buffered, defer: false)
        nativeWindow.contentView = scroll
        nativeWindow.layoutIfNeeded()
        coordinator.apply(rows: rows)
        scroll.layoutSubtreeIfNeeded()

        let host = NSHostingView(rootView: AppKitChatTimelineView(sessionID: "process-scroll", rows: rows,
            scrollToBottomRevision: 0, followsLatest: .constant(false), onToggleExpansion: { _ in },
            initialPosition: .init(rowID: rows[0].id, offset: 0, absoluteScrollY: 0, followsLatest: false))
            .frame(width: frame.width, height: frame.height))
        let sharedWindow = NSWindow(contentRect: frame, styleMask: .borderless, backing: .buffered, defer: false)
        sharedWindow.contentView = host
        defer {
            nativeWindow.contentView = nil
            sharedWindow.contentView = nil
            withExtendedLifetime(coordinator) {}
        }
        sharedWindow.layoutIfNeeded()
        RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.05))
        host.layoutSubtreeIfNeeded()
        let timeline = try XCTUnwrap(descendants(host, as: TelegramTimelineTableView.self).first)
        let shared = try XCTUnwrap(descendants(timeline, as: NSTableView.self).first)
        XCTAssertEqual(native.numberOfRows, rows.count)
        // Row zero is the bottom clearance. Message rows are newest first.
        XCTAssertEqual(shared.numberOfRows, rows.count + 1)
        var nativeTimes: [Double] = [], sharedTimes: [Double] = []
        var sharedCells = Set<ObjectIdentifier>()
        var observedRows = Set<String>()
        for iteration in 0..<80 {
            let index = iteration * 37 % 1000
            func measure(_ target: NSTableView) -> Double {
                let start = ProcessInfo.processInfo.systemUptime
                target.scrollRowToVisible(target === native ? index : rows.count - index)
                target.window?.contentView?.layoutSubtreeIfNeeded()
                return (ProcessInfo.processInfo.systemUptime - start) * 1_000
            }
            let a: Double, b: Double
            if iteration.isMultiple(of: 2) { a = measure(native); b = measure(shared) }
            else { b = measure(shared); a = measure(native) }
            if iteration >= 20 { nativeTimes.append(a); sharedTimes.append(b) }
            let visible = shared.rows(in: shared.visibleRect)
            guard visible.location != NSNotFound, NSMaxRange(visible) <= rows.count + 1 else {
                return XCTFail("Invalid production table range: \(visible)")
            }
            XCTAssertGreaterThan(visible.length, 0)
            for index in visible.location..<NSMaxRange(visible) where index > 0 {
                let wrapper = try XCTUnwrap(shared.view(atColumn: 0, row: index, makeIfNecessary: false))
                let cell = try XCTUnwrap(wrapper.subviews.compactMap { $0 as? AppKitSharedMessageTextCell }.first)
                let card = try XCTUnwrap(cell.subviews.compactMap { $0 as? NSHostingView<MacSharedMessageTextCard> }.first)
                let model = rows[rows.count - index]
                XCTAssertEqual(card.rootView.row.id, model.id)
                XCTAssertEqual(card.rootView.row.isExpanded, model.isExpanded)
                observedRows.insert(model.id)
                sharedCells.insert(ObjectIdentifier(cell))
            }
            RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.001))
        }
        nativeTimes.sort(); sharedTimes.sort()
        print("PROCESS_LIST n=60 native_p50=\(nativeTimes[30]) native_p95=\(nativeTimes[57]) shared_p50=\(sharedTimes[30]) shared_p95=\(sharedTimes[57]) observed_shared_cells=\(sharedCells.count) observed_rows=\(observedRows.count)")
        XCTAssertGreaterThan(observedRows.count, 150, "The scroll samples must span more rows than the cell budget")
        XCTAssertLessThan(sharedCells.count, 150, "Do not materialize all 1000 rows")
        XCTAssertLessThanOrEqual(sharedTimes[57], nativeTimes[57] * 1.5 + 1)
    }
    private func row(expanded: Bool, revision: Int = 0, turn: String = "turn", raw: Bool = true, stepCount: Int = 1) -> AppKitChatTimelineRow {
        AppKitChatTimelineRow(id: "process:\(turn)", contentRevision: revision,
            nativeText: "Read source\nresult \(revision)", rawStatusText: raw ? String(repeating: "item_status: completed \(revision)\n", count: 50) : "",
            copyText: "", nativeStyle: .process, title: "", metadata: "",
            expandableTurnId: turn, isExpanded: expanded, processCount: stepCount,
            processDuration: "4.2s", processState: .running,
            processSteps: (0..<stepCount).map { .init(id: "step-\($0)", kind: .action, state: .running, title: "Read source", detail: "source.swift · result \(revision)") },
            processCurrentStepTitle: "Read source \(revision)", showsHeader: false)
    }

    private func descendants<T: NSView>(_ view: NSView, as type: T.Type) -> [T] {
        (view as? T).map { [$0] } ?? view.subviews.flatMap { descendants($0, as: type) }
    }

    func testRealCoordinatorExpandsSharedProcessAndRetainsBoundedSelectableRawStatus() throws {
        _ = NSApplication.shared
        let table = AppKitChatTimelineView.makeTableView()
        let scroll = AppKitChatTimelineView.makeScrollView(tableView: table)
        var toggled: [String] = []
        let coordinator = AppKitChatTimelineView.Coordinator(followsLatest: .constant(false),
            onToggleExpansion: { toggled.append($0) })
        coordinator.attach(tableView: table, scrollView: scroll)
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 480, height: 600),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.contentView = scroll
        coordinator.apply(rows: [row(expanded: false)])
        window.contentView?.layoutSubtreeIfNeeded()
        let collapsed = try XCTUnwrap(table.view(atColumn: 0, row: 0, makeIfNecessary: true) as? AppKitSharedMessageTextCell)
        collapsed.toggleRepresentedProcess()
        XCTAssertEqual(toggled, ["turn"])
        XCTAssertTrue(descendants(collapsed, as: NativeTimelineTextView.self).isEmpty)
        coordinator.apply(rows: [row(expanded: true, revision: 1)])
        window.contentView?.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.02))
        let expanded = try XCTUnwrap(table.view(atColumn: 0, row: 0, makeIfNecessary: true) as? AppKitSharedMessageTextCell)
        XCTAssertEqual(descendants(expanded, as: NativeTimelineTextView.self).filter {
            $0.identifier?.rawValue == "chat.timeline.body"
        }.count, 0)
        XCTAssertEqual(table.numberOfRows, 2)
        let raw = try XCTUnwrap(descendants(expanded, as: NSTextView.self).first { $0.identifier?.rawValue == "chat.timeline.raw-status" })
        XCTAssertTrue(raw.isSelectable)
        XCTAssertFalse(raw.isEditable)
        XCTAssertEqual(raw.string, row(expanded: true, revision: 1).rawStatusText)
        let rawScroll = try XCTUnwrap(raw.enclosingScrollView)
        XCTAssertLessThanOrEqual(rawScroll.bounds.height, 160)
        XCTAssertGreaterThan(rawScroll.bounds.height, 0)
        expanded.setContent(row(expanded: true, revision: 2, turn: "other"), availableWidth: 480,
            onToggleExpansion: { toggled.append($0) })
        expanded.toggleRepresentedProcess()
        XCTAssertEqual(toggled.last, "other")
        window.orderOut(nil)
    }

    func testNativeVersusSharedProcessRenderingPerformanceAndSnapshots() throws {
        guard ProcessInfo.processInfo.environment["CORPTIE_PROCESS_AB"] == "1" else {
            throw XCTSkip("Opt-in process card rendering/visual comparison")
        }
        _ = NSApplication.shared
        let native = AppKitChatNativeTextCell(identifier: .init("native-process"))
        let shared = AppKitSharedMessageTextCell(identifier: .init("shared-process"))
        let nativeWindow = NSWindow(contentRect: .init(x: 0, y: 0, width: 480, height: 600),
            styleMask: [.borderless], backing: .buffered, defer: false)
        let sharedWindow = NSWindow(contentRect: nativeWindow.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        nativeWindow.contentView = NSView(frame: nativeWindow.contentView!.bounds)
        sharedWindow.contentView = NSView(frame: sharedWindow.contentView!.bounds)
        nativeWindow.contentView!.addSubview(native)
        sharedWindow.contentView!.addSubview(shared)
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("corptie-process-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        for expanded in [false, true] {
            var oldTimes: [Double] = [], newTimes: [Double] = []
            for index in 0..<80 {
                let model = row(expanded: expanded, revision: index)
                let layout = LegacyTimelineLayoutReference.shared.layout(for: model, columnWidth: 480)
                func measure(_ cell: NSTableCellView & AppKitChatRowRendering) -> Double {
                    let start = ProcessInfo.processInfo.systemUptime
                    cell.frame = .init(x: 0, y: 0, width: 480, height: layout.rowHeight)
                    cell.setContent(model, availableWidth: 480, baseDirectory: nil,
                        onToggleExpansion: { _ in }, onAction: { _ in })
                    cell.layoutSubtreeIfNeeded()
                    return (ProcessInfo.processInfo.systemUptime - start) * 1_000
                }
                let times = index.isMultiple(of: 2) ? (measure(native), measure(shared)) : {
                    let s = measure(shared); return (measure(native), s)
                }()
                if index >= 20 { oldTimes.append(times.0); newTimes.append(times.1) }
            }
            oldTimes.sort(); newTimes.sort()
            print("PROCESS_AB expanded=\(expanded) native_p95=\(oldTimes[57]) shared_p95=\(newTimes[57])")
            XCTAssertLessThanOrEqual(newTimes[57], oldTimes[57] * 1.5 + 0.5)
            for (name, cell) in [("native", native as NSTableCellView), ("shared", shared as NSTableCellView)] {
                let bitmap = try XCTUnwrap(cell.bitmapImageRepForCachingDisplay(in: cell.bounds))
                cell.cacheDisplay(in: cell.bounds, to: bitmap)
                let path = directory.appendingPathComponent("\(name)-\(expanded).png")
                try XCTUnwrap(bitmap.representation(using: .png, properties: [:])).write(to: path)
                print("PROCESS_SNAPSHOT \(path.path)")
            }
        }
        nativeWindow.orderOut(nil); sharedWindow.orderOut(nil)
    }
}
