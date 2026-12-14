import AppKit
import CorptieClientCore
import CorptieConversation
import ObjectiveC
import QuartzCore
import SwiftUI
import XCTest
@testable import CorptieMac

/// Opt-in Release diagnostic. Exercise the shipping timeline in isolation, with
/// no sidebar, composer, network traffic or changes to the displayed messages.
@MainActor
final class ConversationResizeBenchmarkTests: XCTestCase {
    private final class TestWindow: NSWindow {
        var dragging = false
        override var inLiveResize: Bool { dragging }
    }

    func testBackgroundTextKitMatchesDisplayedTypography() async throws {
        _ = NSApplication.shared
        let measurement = ConversationTextMeasurement()
        let text = "### 中文标题\n\n**Mixed** 👩🏽‍💻 e\u{301} 与标点。 \n\n" +
            String(repeating: "长句和 a-long-inline-identifier 加上换行。\n", count: 15)
        let widths: [CGFloat] = [721, 401.5, 230, 721]
        for style in [MessageMarkdown.Style.agent, .user] {
            let attributed = MessageMarkdown.make(text: text, style: style, typography: .codexReading)
            let source = try XCTUnwrap(ConversationTextMeasurement.Source(attributed))
            let expected = widths.map { NativeTextKitLayout.height(of: attributed, width: $0) }
            let actual = await measurement.heights(for: widths.map { .init(source, width: $0) })
            XCTAssertEqual(actual, expected)
        }
        XCTAssertNil(ConversationTextMeasurement.Source(NSAttributedString(attachment: NSTextAttachment())))
    }

    func testTableResizeMatchesNativeAndReusesUnchangedColumns() async throws {
        _ = NSApplication.shared
        let measurement = ConversationTextMeasurement()
        let body = try XCTUnwrap(messages(.table).first?.nativeText)
        let table = try XCTUnwrap(ConversationMarkdownTables.parse(body).compactMap { block -> ConversationMarkdownTable? in
            if case .table(let table) = block.content { return table }
            return nil
        }.first)
        var layout = ConversationMarkdownTableLayout.measured(table, width: 721, typography: .codexReading)
        for width: CGFloat in [513, 280, 240, 513] {
            var requests: [ConversationTextMeasurement.Request] = []
            let plan = layout.prepareResize(to: width, requests: &requests)
            if width == 240 { XCTAssertTrue(requests.isEmpty, "Only the horizontal viewport changed") }
            let heights = await measurement.heights(for: requests)
            let expected = layout.resized(to: width)
            layout = plan.resolve(heights: heights)
            XCTAssertEqual(layout.columnWidths, expected.columnWidths)
            XCTAssertEqual(layout.rowHeights, expected.rowHeights)
            XCTAssertEqual(layout.textHeights, expected.textHeights)
            XCTAssertEqual(layout.viewportWidth, width)
        }
    }

    func testMergedTailRequiresUnbrokenRevisionRange() {
        let page = AppKitChatTimelineView(sessionID: "tail", rows: [], scrollToBottomRevision: 0,
            contentRevision: 104, streamingTailRevision: 104, streamingTailBaseRevision: 101,
            followsLatest: .constant(true), onToggleExpansion: { _ in })
        XCTAssertTrue(page.coversStreamingTail(after: 101, through: 104))
        XCTAssertTrue(page.coversStreamingTail(after: 103, through: 104))
        XCTAssertFalse(page.coversStreamingTail(after: 100, through: 104))
        XCTAssertFalse(page.coversStreamingTail(after: 101, through: 105))
        XCTAssertFalse(page.coversStreamingTail(after: 104, through: 104))
    }

    func testResizingNativeTableKeepsSelectionAndHorizontalScroll() throws {
        _ = NSApplication.shared
        let body = try XCTUnwrap(messages(.table).first?.nativeText)
        let table = try XCTUnwrap(ConversationMarkdownTables.parse(body).compactMap { block -> ConversationMarkdownTable? in
            if case .table(let table) = block.content { return table }
            return nil
        }.first)
        var layout = ConversationMarkdownTableLayout.measured(table, width: 210, typography: .codexReading)
        let host = NSHostingView(rootView: ConversationMarkdownTableView(table: table, layout: layout))
        host.sizingOptions = []
        let window = makeWindow(host: host, width: 720)
        defer { window.orderOut(nil); window.contentView = nil; window.close() }
        let scroll = try tableScroll(in: host)
        scroll.contentView.scroll(to: NSPoint(x: 40, y: 0))
        scroll.reflectScrolledClipView(scroll.contentView)
        let cells = descendants(scroll).compactMap { $0 as? NSTextView }
        XCTAssertEqual(cells.count, 100)
        let selected = try XCTUnwrap(cells.first { $0.string.contains("项目 3") })
        selected.setSelectedRange(NSRange(location: 0, length: 2))
        for width: CGFloat in [240, 450, 620] {
            layout = layout.resized(to: width)
            host.rootView = ConversationMarkdownTableView(table: table, layout: layout)
            window.layoutIfNeeded()
            XCTAssertTrue(selected.isDescendant(of: scroll))
            XCTAssertEqual(selected.selectedRange(), NSRange(location: 0, length: 2))
            if width == 240 { XCTAssertEqual(scroll.contentView.bounds.minX, 40, accuracy: 1) }
            for cell in cells {
                let container = try XCTUnwrap(cell.textContainer)
                let manager = try XCTUnwrap(cell.layoutManager)
                manager.ensureLayout(for: container)
                XCTAssertEqual(container.containerSize.width, cell.bounds.width, accuracy: 1)
                XCTAssertLessThanOrEqual(manager.usedRect(for: container).height, cell.bounds.height + 1)
                XCTAssertEqual(manager.glyphRange(for: container).length, manager.numberOfGlyphs)
            }
        }
    }

    private func finishPendingResize(_ timeline: TelegramTimelineTableView, in window: NSWindow) {
        let deadline = Date(timeIntervalSinceNow: 3)
        repeat {
            window.layoutIfNeeded()
            RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.003))
            window.layoutIfNeeded()
        } while timeline.hasPendingResize && Date() < deadline
        XCTAssertFalse(timeline.hasPendingResize, "Timed out waiting for the last applied width")
    }

    private func tableScroll(in host: NSView) throws -> NSScrollView {
        try XCTUnwrap(descendants(host).compactMap { $0 as? NSScrollView }
            .first { String(describing: type(of: $0)) == "ClickActivatedTableScrollView" })
    }

    func testNativeRowKeepsSelectionAndRestoresHeightAfterReverseResize() throws {
        _ = NSApplication.shared
        let text = String(repeating: "调整宽度时保留选区。Mixed words wrap across lines. ", count: 12)
        let row = AppKitChatTimelineRow(id: "native", contentRevision: 1, nativeText: text,
            copyText: text, nativeStyle: .agent, title: "Agent", metadata: "",
            expandableTurnId: nil, isExpanded: false, showsHeader: true)
        let page = AppKitChatTimelineView(sessionID: "native-resize", rows: [row],
            scrollToBottomRevision: 0, contentRevision: 1, followsLatest: .constant(true),
            onToggleExpansion: { _ in }, centersReadingLane: true).environment(\.conversationSkin, .codexFlat)
        let host = NSHostingView(rootView: page)
        host.sizingOptions = []
        let window = makeWindow(host: host, width: 740)
        defer { window.orderOut(nil); window.contentView = nil; window.close() }
        let timeline = try XCTUnwrap(descendants(host).compactMap { $0 as? TelegramTimelineTableView }.first)
        let list = try XCTUnwrap(timeline.documentView as? NSTableView)
        finishPendingResize(timeline, in: window)
        let mounted = try XCTUnwrap(list.view(atColumn: 0, row: 1, makeIfNecessary: false))
        let native = try XCTUnwrap(descendants(mounted).compactMap { $0 as? AppKitChatNativeTextCell }.first)
        let body = try XCTUnwrap(descendants(native).compactMap { $0 as? NativeTimelineTextView }.first)
        let initialHeight = list.rect(ofRow: 1).height
        let configurations = native.contentConfigurationCount
        let selection = NSRange(location: 3, length: 5)
        XCTAssertTrue(window.makeFirstResponder(body))
        body.setSelectedRange(selection)

        func resize(_ widths: [CGFloat]) {
            for width in widths {
                window.setContentSize(NSSize(width: width, height: 640))
                window.layoutIfNeeded()
            }
            finishPendingResize(timeline, in: window)
            XCTAssertTrue(list.view(atColumn: 0, row: 1, makeIfNecessary: false) === mounted)
            XCTAssertEqual(native.contentConfigurationCount, configurations)
        }
        window.dragging = true
        let restore = !list.inLiveResize ? try simulateTableDrag(list) : nil
        list.viewWillStartLiveResize()
        let commits = timeline.resizeCommits
        resize([540, 610, 390])
        XCTAssertEqual(timeline.resizeCommits, commits + 1)
        XCTAssertGreaterThan(list.rect(ofRow: 1).height, initialHeight)
        resize([620, 440, 740])
        XCTAssertEqual(timeline.resizeCommits, commits + 2)
        window.dragging = false
        restore?()
        list.viewDidEndLiveResize()
        NotificationCenter.default.post(name: NSWindow.didEndLiveResizeNotification, object: window)
        finishPendingResize(timeline, in: window)
        XCTAssertEqual(list.rect(ofRow: 1).height, initialHeight, accuracy: 1)
        XCTAssertEqual(body.selectedRange(), selection)
        XCTAssertTrue(window.firstResponder === body)
        XCTAssertTrue(list.view(atColumn: 0, row: 1, makeIfNecessary: false) === mounted)
        XCTAssertEqual(native.contentConfigurationCount, configurations)

        // The synchronous fallback also needs its last height check when
        // several widths arrive before AppKit's next layout pass.
        body.setSelectedRange(NSRange(location: 0, length: 0))
        timeline.rendererManagesWidthChanges = false
        let settled = timeline.resizeCommits
        resize([540, 390])
        XCTAssertGreaterThan(list.rect(ofRow: 1).height, initialHeight)
        resize([520, 740])
        XCTAssertEqual(list.rect(ofRow: 1).height, initialHeight, accuracy: 1)
        XCTAssertEqual(timeline.resizeCommits, settled)
    }

    func testTableWaitsForFinalWidthAndKeepsTheVisibleRow() throws {
        _ = NSApplication.shared
        let page = AppKitChatTimelineView(sessionID: "table-reading", rows: messages(.largeTable),
            scrollToBottomRevision: 0, contentRevision: 1, followsLatest: .constant(false),
            onToggleExpansion: { _ in }, centersReadingLane: true).environment(\.conversationSkin, .codexFlat)
        let host = NSHostingView(rootView: page)
        host.sizingOptions = []
        let window = makeWindow(host: host, width: 740)
        defer { window.orderOut(nil); window.contentView = nil; window.close() }
        let timeline = try XCTUnwrap(descendants(host).compactMap { $0 as? TelegramTimelineTableView }.first)
        let list = try XCTUnwrap(timeline.documentView as? NSTableView)
        let scroll = try tableScroll(in: host)
        let document = try XCTUnwrap(scroll.documentView)
        let cells = descendants(document).compactMap { $0 as? NSTextView }
        let marker = try XCTUnwrap(cells.first { $0.string.contains("项目 8") })
        let selection = NSRange(location: 0, length: 2)
        marker.setSelectedRange(selection)
        func markerY() -> CGFloat { marker.convert(marker.bounds, to: list).maxY }
        let clip = timeline.contentView
        clip.scroll(to: NSPoint(x: 0, y: markerY() - clip.bounds.height - 2))
        timeline.reflectScrolledClipView(clip)
        finishPendingResize(timeline, in: window)
        XCTAssertFalse(timeline.isAtBottom)
        let offset = markerY() - clip.bounds.maxY
        XCTAssertEqual(offset, 2, accuracy: 1)
        let original = document.frame.size
        let frames = cells.map(\.frame)
        let initialViewport = scroll.bounds.width
        let row = try XCTUnwrap(descendants(host).compactMap { $0 as? AppKitSharedMessageTextCell }.first)
        let leading = scroll.convert(scroll.bounds, to: row).minX
        let initialCommits = timeline.resizeCommits
        let batches = timeline.measuredBatches
        func drag(to width: CGFloat) {
            window.dragging = true
            window.setContentSize(NSSize(width: width, height: 640))
            finishPendingResize(timeline, in: window)
            XCTAssertEqual(document.frame.size, original)
            XCTAssertEqual(scroll.bounds.width, initialViewport, accuracy: 1)
            XCTAssertEqual(scroll.convert(scroll.bounds, to: row).minX, leading, accuracy: 1)
            XCTAssertEqual(timeline.resizeCommits, initialCommits, "The table-only card must not be republished")
            XCTAssertEqual(cells.map(\.frame), frames)
            XCTAssertEqual(timeline.measuredBatches, batches)
            XCTAssertEqual(markerY() - clip.bounds.maxY, offset, accuracy: 2)
        }
        func release() {
            window.dragging = false
            NotificationCenter.default.post(name: NSWindow.didEndLiveResizeNotification, object: window)
            finishPendingResize(timeline, in: window)
        }
        drag(to: 480)
        XCTAssertGreaterThan(scroll.visibleRect.width, 0)
        XCTAssertLessThan(scroll.visibleRect.width, initialViewport)
        drag(to: 740)
        let reversed = timeline.resizeCommits
        release()
        XCTAssertEqual(timeline.resizeCommits, reversed)
        XCTAssertEqual(document.frame.size, original)

        for width: CGFloat in [620, 510, 565, 445] { drag(to: width) }
        let beforeRelease = timeline.resizeCommits
        release()
        XCTAssertEqual(timeline.resizeCommits, beforeRelease + 1)
        XCTAssertLessThanOrEqual(timeline.measuredBatches - batches, 1)
        XCTAssertTrue(scroll.documentView === document)
        XCTAssertEqual(document.bounds.width, scroll.bounds.width, accuracy: 1)
        XCTAssertGreaterThan(document.bounds.height, original.height)
        XCTAssertEqual(marker.selectedRange(), selection)
        XCTAssertEqual(markerY() - clip.bounds.maxY, offset, accuracy: 2)
        XCTAssertFalse(timeline.isAtBottom)
        release()
        XCTAssertEqual(timeline.resizeCommits, beforeRelease + 1, "A duplicate end cannot reapply the table")

        // Both widths are below five minimum-width columns. The second
        // release changes only the viewport and must keep horizontal scroll.
        func narrow(to width: CGFloat) {
            let settled = scroll.bounds.width
            window.dragging = true
            window.setContentSize(NSSize(width: width, height: 640))
            finishPendingResize(timeline, in: window)
            XCTAssertEqual(scroll.bounds.width, settled, accuracy: 1)
            release()
            XCTAssertLessThan(scroll.bounds.width, settled)
        }
        narrow(to: 320)
        scroll.contentView.scroll(to: NSPoint(x: 24, y: 0))
        scroll.reflectScrolledClipView(scroll.contentView)
        let narrowFrames = cells.map(\.frame)
        let narrowBatches = timeline.measuredBatches
        narrow(to: 290)
        XCTAssertEqual(timeline.measuredBatches, narrowBatches)
        XCTAssertEqual(cells.map(\.frame), narrowFrames)
        XCTAssertEqual(scroll.contentView.bounds.minX, 24, accuracy: 1)
        narrow(to: 270)
        XCTAssertEqual(scroll.contentView.bounds.minX, 24, accuracy: 1)
        XCTAssertEqual(marker.selectedRange(), selection)
    }

    func testTableDragKeepsProseAndStreamingContentLive() throws {
        _ = NSApplication.shared
        let table = try XCTUnwrap(messages(.table).first)
        let paragraph = try XCTUnwrap(messages(.paragraph).first?.nativeText)
        func page(_ revision: Int, session: String = "stream") -> some View {
            let addition = revision > 1 ? "\n| 20 | 追加项目 | 完成 | 追加说明 | 通过 |" : ""
            let text = paragraph + "\n\n" + table.nativeText + addition
            var row = AppKitChatTimelineRow(id: table.id, contentRevision: revision, nativeText: text,
                copyText: text, nativeStyle: .agent, title: "", metadata: "", expandableTurnId: nil,
                isExpanded: false, showsHeader: false)
            row.isStreamingReply = true
            return AppKitChatTimelineView(sessionID: session, rows: session == "stream" ? [row] : messages(.shortReply),
                scrollToBottomRevision: 0, contentRevision: UInt64(revision), followsLatest: .constant(true),
                onToggleExpansion: { _ in }, centersReadingLane: true).environment(\.conversationSkin, .codexFlat)
        }
        let host = NSHostingView(rootView: page(1))
        host.sizingOptions = []
        let window = makeWindow(host: host, width: 740)
        defer { window.orderOut(nil); window.contentView = nil; window.close() }
        let timeline = try XCTUnwrap(descendants(host).compactMap { $0 as? TelegramTimelineTableView }.first)
        let originalWidth = try XCTUnwrap(tableScroll(in: host).documentView).bounds.width
        let prose = try XCTUnwrap(descendants(host).compactMap { $0 as? NativeTimelineTextView }
            .first { $0.identifier?.rawValue == "chat.timeline.body" })
        let originalHeight = prose.bounds.height
        var batches: [Int] = []
        timeline.resizeMeasurer = { measurement, requests in
            batches.append(requests.count)
            return await measurement.heights(for: requests)
        }
        window.dragging = true
        window.setContentSize(NSSize(width: 475, height: 640))
        finishPendingResize(timeline, in: window)
        XCTAssertGreaterThan(prose.bounds.height, originalHeight)
        XCTAssertEqual(batches, [1], "Only the paragraph needs live measurement")
        host.rootView = page(2)
        finishPendingResize(timeline, in: window)
        let scroll = try tableScroll(in: host)
        let updated = try XCTUnwrap(scroll.documentView)
        XCTAssertTrue(descendants(updated).contains { ($0 as? NSTextView)?.string.contains("追加项目") == true })
        XCTAssertEqual(updated.bounds.width, originalWidth, accuracy: 1)
        XCTAssertEqual(scroll.bounds.width, originalWidth, accuracy: 1)
        XCTAssertGreaterThan(scroll.visibleRect.width, 0)
        XCTAssertLessThan(scroll.visibleRect.width, originalWidth)
        window.dragging = false
        NotificationCenter.default.post(name: NSWindow.didEndLiveResizeNotification, object: window)
        finishPendingResize(timeline, in: window)
        XCTAssertEqual(updated.bounds.width, scroll.bounds.width, accuracy: 1)
        XCTAssertTrue(timeline.isAtBottom)

        window.dragging = true
        window.setContentSize(NSSize(width: 655, height: 640))
        finishPendingResize(timeline, in: window)
        host.rootView = page(3, session: "other")
        finishPendingResize(timeline, in: window)
        let commits = timeline.resizeCommits
        window.dragging = false
        NotificationCenter.default.post(name: NSWindow.didEndLiveResizeNotification, object: window)
        finishPendingResize(timeline, in: window)
        XCTAssertEqual(timeline.resizeCommits, commits)
        XCTAssertTrue(descendants(host).contains { ($0 as? NativeTimelineTextView)?.string == "已完成。" })
    }


    func testTableSettlesAfterNativeDividerDrag() throws {
        _ = NSApplication.shared
        let rows = Array(messages(.history).dropLast()) + messages(.table)
        let page = AppKitChatTimelineView(sessionID: "table-split", rows: rows,
            scrollToBottomRevision: 0, contentRevision: 1, followsLatest: .constant(true),
            onToggleExpansion: { _ in }, centersReadingLane: true).environment(\.conversationSkin, .codexFlat)
        let host = NSHostingView(rootView: page)
        host.sizingOptions = []
        let split = ConsoleNativeSplitView(frame: NSRect(x: 0, y: 0, width: 960, height: 640))
        split.isVertical = true
        split.dividerStyle = .thin
        let left = NSHostingView(rootView: VStack {
            ConsoleProjectTitle(title: "Corptie", isWorking: true)
            ForEach(0..<12, id: \.self) { _ in TaskActivityIndicator(activity: .processing) }
        })
        left.sizingOptions = []
        left.frame = NSRect(x: 0, y: 0, width: 220, height: 640)
        host.frame = NSRect(x: 221, y: 0, width: 739, height: 640)
        split.addArrangedSubview(left)
        split.addArrangedSubview(host)
        let window = makeWindow(host: split, width: 960)
        defer { window.orderOut(nil); window.contentView = nil; window.close() }
        split.setPosition(220, ofDividerAt: 0)
        let timeline = try XCTUnwrap(descendants(host).compactMap { $0 as? TelegramTimelineTableView }.first)
        finishPendingResize(timeline, in: window)
        let scroll = try tableScroll(in: host)
        let before = scroll.bounds.width
        let probe = ViewportTiming()
        host.postsFrameChangedNotifications = true
        NotificationCenter.default.addObserver(probe, selector: #selector(ViewportTiming.changed),
            name: NSView.frameDidChangeNotification, object: host)
        defer { NotificationCenter.default.removeObserver(probe) }
        let start = split.convert(NSPoint(x: left.frame.maxX + split.dividerThickness / 2, y: 320), to: nil)
        let end = NSPoint(x: start.x + 180, y: start.y)
        func event(_ type: NSEvent.EventType, at point: NSPoint) throws -> NSEvent {
            try XCTUnwrap(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
        }
        // Exercise the split's tracking loop within the test process only.
        NSApp.postEvent(try event(.leftMouseUp, at: end), atStart: true)
        NSApp.postEvent(try event(.leftMouseDragged, at: end), atStart: true)
        let down = try event(.leftMouseDown, at: start)
        probe.start = CACurrentMediaTime()
        split.mouseDown(with: down)
        finishPendingResize(timeline, in: window)
        XCTAssertFalse(split.isTrackingDivider)
        XCTAssertLessThan(scroll.bounds.width, before)
        XCTAssertEqual(try XCTUnwrap(scroll.documentView).bounds.width, scroll.bounds.width, accuracy: 1)
        XCTAssertTrue(timeline.isAtBottom)
        let layoutMS = try XCTUnwrap(probe.firstFrameMS)
        print("DIVIDER rows=\(rows.count) firstHostFrameMS=\(layoutMS)")
    }

    @MainActor private final class ViewportTiming: NSObject {
        var start: CFTimeInterval = 0
        var firstFrameMS: Double?
        @objc func changed(_ note: Notification) {
            guard firstFrameMS == nil, start > 0 else { return }
            firstFrameMS = (CACurrentMediaTime() - start) * 1000
        }
    }

    private enum Scenario: String, CaseIterable {
        case empty, shortReply, paragraph, longReply, longUser, markdown
        case tenMessages, history, shortCards, shortCardsWide, shortCardsCompact, tableText, table, largeTable, fixedLane, heightOnly
        var isTable: Bool { self == .table || self == .largeTable }
        var hasShortCards: Bool { self == .shortCards || self == .shortCardsWide || self == .shortCardsCompact }
    }

    func testConversationResizeCosts() throws {
        let mode = ProcessInfo.processInfo.environment["CORPTIE_RESIZE_BENCHMARK"]
        guard mode == "1" || mode == "programmatic" else {
            throw XCTSkip("Run in isolation with CORPTIE_RESIZE_BENCHMARK=1 and CORPTIE_BACKEND_PORT=1")
        }
        _ = NSApplication.shared
        guard CorptieAppEnvironment.isDevelopment, CorptieAppEnvironment.backendPort == 1 else {
            return XCTFail("Requires an offline development process")
        }
        let filter = ProcessInfo.processInfo.environment["CORPTIE_RESIZE_SCENARIOS"]?.split(separator: ",").map(String.init)
        let scenarios = Scenario.allCases.filter { filter?.contains($0.rawValue) ?? true }
        XCTAssertFalse(scenarios.isEmpty)
        for (index, scenario) in (scenarios + scenarios.reversed()).enumerated() {
            let paired = scenario == .longReply || scenario == .longUser || scenario == .largeTable
            let variants = paired ? (index < scenarios.count ? [false, true] : [true, false]) : [true]
            for background in variants {
                try autoreleasepool { try measureTimeline(scenario, liveResize: mode == "1", background: background) }
            }
        }
    }

    private func messages(_ scenario: Scenario) -> [AppKitChatTimelineRow] {
        func message(_ text: String, id: Int = 0, user: Bool = false) -> AppKitChatTimelineRow {
            AppKitChatTimelineRow(id: "message-\(id)", contentRevision: 1,
                nativeText: text, copyText: text, nativeStyle: user ? .user : .agent,
                title: "", metadata: "", expandableTurnId: nil, isExpanded: false, showsHeader: false)
        }
        let sentence = "调整窗口宽度时，正文会自动换行。The next sentence wraps across lines. "
        let paragraph = String(repeating: sentence, count: 5)
        let prose = Array(repeating: paragraph, count: 16).joined(separator: "\n\n")
        switch scenario {
        case .empty: return []
        case .shortReply: return [message("已完成。")]
        case .shortCards, .shortCardsWide, .shortCardsCompact:
            return (0..<160).map { index in
                if index % 3 == 1 {
                    return AppKitChatTimelineRow(id: "process-\(index)", contentRevision: 1,
                        nativeText: "", copyText: "", nativeStyle: .process, title: "", metadata: "",
                        expandableTurnId: "turn-\(index)", isExpanded: false, processCount: 5,
                        processDuration: "12s", showsHeader: false)
                }
                return message("\(index) 已完成。", id: index, user: index % 3 == 0)
            }
        case .paragraph: return [message(paragraph)]
        case .longReply, .fixedLane, .heightOnly: return [message(prose)]
        case .longUser: return [message(prose, user: true)]
        case .markdown:
            return [message((1...16).map { "### 第 \($0) 项\n\n**说明** \(paragraph)" }.joined(separator: "\n\n"))]
        case .tenMessages, .history:
            // Keep the same tail and reading position as the history grows.
            let count = scenario == .history ? 160 : 10
            return (0..<count).reversed().map { index in
                message("\(index) " + sentence + sentence, id: index, user: index % 2 == 1)
            }
        case .tableText, .table, .largeTable:
            let header = ["编号", "项目", "进度", "说明", "结果"]
            let count = scenario == .largeTable ? 39 : 19
            let rows = (1...count).map { ["\($0)", "项目 \($0)", "已完成", "第 \($0) 项的文字需要自动换行", "结果 \($0)"] }
            var lines = [header] + rows
            if scenario.isTable {
                lines.insert(Array(repeating: "---", count: header.count), at: 1)
                return [message(lines.map { "| " + $0.joined(separator: " | ") + " |" }.joined(separator: "\n"))]
            }
            return [message(lines.map { $0.joined(separator: " ") }.joined(separator: "\n"))]
        }
    }

    private func descendants(_ view: NSView) -> [NSView] {
        [view] + view.subviews.flatMap { descendants($0) }
    }

    private func makeWindow(host: NSView, width: CGFloat) -> TestWindow {
        let window = TestWindow(contentRect: NSRect(x: 0, y: 0, width: width, height: 640),
                                styleMask: [.borderless, .resizable], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.ignoresMouseEvents = true
        window.alphaValue = 0
        host.autoresizingMask = [.width, .height]
        window.contentView = host
        window.orderBack(nil)
        window.layoutIfNeeded()
        RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.20))
        window.layoutIfNeeded()
        return window
    }

    private func mountReply() throws -> (TestWindow, NSView, TelegramTimelineTableView) {
        _ = NSApplication.shared
        let page = AppKitChatTimelineView(sessionID: "same-session", rows: messages(.longReply),
            scrollToBottomRevision: 0, contentRevision: 1, followsLatest: .constant(true),
            onToggleExpansion: { _ in }, centersReadingLane: true).environment(\.conversationSkin, .codexFlat)
        let host = NSHostingView(rootView: page)
        host.sizingOptions = []
        let container = NSView(frame: NSRect(x: 0, y: 0, width: 740, height: 640))
        host.frame = container.bounds
        host.autoresizingMask = [.width, .height]
        container.addSubview(host)
        let window = makeWindow(host: container, width: 740)
        let timeline = try XCTUnwrap(descendants(host).compactMap { $0 as? TelegramTimelineTableView }.first)
        finishPendingResize(timeline, in: window)
        return (window, host, timeline)
    }

    private func waitForResizeEvent(_ observed: () -> Bool, file: StaticString = #filePath, line: UInt = #line) {
        let deadline = Date(timeIntervalSinceNow: 2)
        while !observed() && Date() < deadline {
            RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.003))
        }
        XCTAssertTrue(observed(), file: file, line: line)
    }

    func testWindowsMeasureIndependentlyAndReverseDragKeepsFinalWidth() throws {
        let (a, _, first) = try mountReply()
        defer { a.close() }
        let (b, _, second) = try mountReply()
        defer { b.close() }
        let firstCommits = first.resizeCommits
        let secondCommits = second.resizeCommits
        var release: CheckedContinuation<Void, Never>?
        defer { release?.resume() }
        weak var waitingWorker: ConversationTextMeasurement?
        first.resizeMeasurer = { worker, requests in
            waitingWorker = worker
            await withCheckedContinuation { release = $0 }
            return await worker.heights(for: requests)
        }
        var independent = false
        second.resizeMeasurer = { worker, requests in
            independent = waitingWorker != nil && worker !== waitingWorker
            return await worker.heights(for: requests)
        }
        a.dragging = true
        a.setContentSize(NSSize(width: 530, height: 640))
        a.layoutIfNeeded()
        waitForResizeEvent { release != nil }
        b.dragging = true
        b.setContentSize(NSSize(width: 465, height: 640))
        finishPendingResize(second, in: b)
        XCTAssertTrue(independent)
        XCTAssertGreaterThan(second.resizeCommits, secondCommits)
        XCTAssertEqual(first.resizeCommits, firstCommits)
        a.setContentSize(NSSize(width: 740, height: 640))
        a.layoutIfNeeded()
        a.dragging = false
        NotificationCenter.default.post(name: NSWindow.didEndLiveResizeNotification, object: a)
        release?.resume()
        release = nil
        finishPendingResize(first, in: a)
        XCTAssertEqual(first.resizeCommits, firstCommits, "A late narrow sample cannot replace the original width")

        let row = try XCTUnwrap(first.optionalItem(at: 1))
        let other = try XCTUnwrap(second.optionalItem(at: 1))
        XCTAssertEqual(row.stableId, other.stableId)
        XCTAssertNil(first.timelineIndex(of: other), "The same message in another window has a different owner")
        let savedIndex = row._index
        defer { row._index = savedIndex }
        row._index = nil
        XCTAssertEqual(first.timelineIndex(of: row), 1)
        row._index = 0
        XCTAssertEqual(first.timelineIndex(of: row), 1)
    }

    func testDetachedPageResumesInterruptedWidthWithoutAnotherFrame() throws {
        let (window, host, timeline) = try mountReply()
        defer { window.close() }
        let container = try XCTUnwrap(window.contentView)
        let list = try XCTUnwrap(timeline.documentView as? NSTableView)
        let initialHeight = list.rect(ofRow: 1).height
        let commits = timeline.resizeCommits
        weak var interrupted: ConversationTextMeasurement?
        var attempts = 0
        var cancelled = false
        timeline.resizeMeasurer = { worker, requests in
            attempts += 1
            if attempts == 1 {
                interrupted = worker
                do { try await Task.sleep(for: .seconds(10)) }
                catch { cancelled = Task.isCancelled }
            }
            return await worker.heights(for: requests)
        }
        window.dragging = true
        window.setContentSize(NSSize(width: 460, height: 640))
        window.layoutIfNeeded()
        waitForResizeEvent { interrupted != nil }
        host.removeFromSuperview()
        window.dragging = false
        waitForResizeEvent { cancelled && interrupted == nil }
        XCTAssertEqual(timeline.resizeCommits, commits)
        let parkedWidth = host.frame.width
        container.addSubview(host)
        finishPendingResize(timeline, in: window)
        XCTAssertEqual(host.frame.width, parkedWidth)
        XCTAssertEqual(attempts, 2)
        XCTAssertGreaterThan(list.rect(ofRow: 1).height, initialHeight)
        XCTAssertEqual(timeline.resizeCommits, commits + 1)
    }

    func testCloseCancelsOutstandingMeasurementAndReleasesWorkspace() throws {
        for _ in 0..<3 {
            let (window, _, timeline) = try mountReply()
            weak var retained: ConversationTextMeasurement?
            var cancelled = false
            let commits = timeline.resizeCommits
            timeline.resizeMeasurer = { worker, requests in
                let heights = await worker.heights(for: requests)
                retained = worker
                do { try await Task.sleep(for: .seconds(10)) }
                catch { cancelled = Task.isCancelled }
                return heights
            }
            window.dragging = true
            window.setContentSize(NSSize(width: 510, height: 640))
            window.layoutIfNeeded()
            waitForResizeEvent { retained != nil }
            window.close()
            waitForResizeEvent { cancelled && retained == nil }
            XCTAssertEqual(timeline.resizeCommits, commits)
        }
    }

    func testCardHostKeepsItsWidthAndRestoresAlignmentAfterReuse() throws {
        _ = NSApplication.shared
        let container = NSView()
        let cell = AppKitSharedMessageTextCell(identifier: .init("host-alignment"))
        cell.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(cell)
        NSLayoutConstraint.activate([
            cell.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            cell.trailingAnchor.constraint(equalTo: container.trailingAnchor),
            cell.topAnchor.constraint(equalTo: container.topAnchor)
        ])
        let window = makeWindow(host: container, width: 740)
        defer { window.orderOut(nil); window.contentView = nil; window.close() }

        var cards = Array(messages(.shortCards).prefix(3))
        cards[1].replyIdentity = .init(roleID: "role", name: "开发工程师", avatarPath: nil)
        cards[2].showsReplyActions = true
        let sequence = cards.map { ($0, false) } + [(messages(.table)[0], true), (cards[0], false)]
        for (row, fillsLane) in sequence {
            cell.setContent(row, availableWidth: 740, onToggleExpansion: { _ in })
            window.layoutIfNeeded()
            let host = try XCTUnwrap(cell.subviews.compactMap { $0 as? NSHostingView<MacSharedMessageTextCard> }.first)
            XCTAssertTrue(host.safeAreaRegions.isEmpty)
            let original = host.frame.size
            let originalUpdates = cell.hostUpdateCount
            XCTAssertGreaterThan(original.height, 0)
            for width: CGFloat in [740, 510, 320, 740] {
                window.setContentSize(NSSize(width: width, height: 640))
                XCTAssertTrue(cell.updateLayoutIfContentUnchanged(row, availableWidth: width))
                window.layoutIfNeeded()
                XCTAssertEqual(cell.bounds.width, width, accuracy: 1)
                XCTAssertEqual(cell.hostUpdateCount, originalUpdates)
                XCTAssertTrue(host.superview === cell)
                if fillsLane {
                    XCTAssertEqual(host.frame.width, width, accuracy: 1)
                    continue
                }
                XCTAssertLessThan(host.frame.width, width)
                XCTAssertGreaterThan(host.frame.width, 0)
                XCTAssertEqual(host.frame.size, original, row.id)
                if row.nativeStyle == .user {
                    XCTAssertEqual(host.frame.maxX, cell.bounds.maxX, accuracy: 1)
                } else {
                    XCTAssertEqual(host.frame.minX, cell.bounds.minX, accuracy: 1)
                }
                if row.nativeStyle != .process {
                    let body = try XCTUnwrap(descendants(host).first { $0.identifier?.rawValue == "chat.timeline.body" })
                    let rect = body.convert(body.bounds, to: cell)
                    if row.nativeStyle == .user {
                        XCTAssertEqual(width - rect.maxX, ReplyLeadingLayout.contentLeading + MessageCardMetrics.contentInset, accuracy: 1)
                    } else {
                        XCTAssertEqual(rect.minX, ReplyLeadingLayout.contentLeading, accuracy: 1)
                    }
                }
            }
        }
    }

    func testShortAndCollapsedCardsSkipWorkButRunningWidthAndImagesStillUpdate() throws {
        _ = NSApplication.shared
        let cell = AppKitSharedMessageTextCell(identifier: NSUserInterfaceItemIdentifier("resize"))
        cell.updateAppearance(skin: .codexFlat)
        var requests: [ConversationTextMeasurement.Request] = []
        var plan: MessageResizePlan?
        for row in messages(.shortCards).prefix(3) {
            cell.setContent(row, availableWidth: 725, onToggleExpansion: { _ in })
            XCTAssertFalse(cell.prepareResize(row, width: 510, deferTables: true, measure: true,
                                              plan: &plan, requests: &requests))
            XCTAssertNil(plan)
            XCTAssertTrue(requests.isEmpty)
        }
        let running = AppKitChatTimelineRow(id: "live", contentRevision: 1, nativeText: "", copyText: "",
            nativeStyle: .process, title: "", metadata: "", expandableTurnId: "live",
            isExpanded: false, processCount: 2, processState: .running, showsHeader: false)
        cell.setContent(running, availableWidth: 725, onToggleExpansion: { _ in })
        XCTAssertTrue(cell.prepareResize(running, width: 410, deferTables: true, measure: true,
                                         plan: &plan, requests: &requests))
        XCTAssertEqual(try XCTUnwrap(plan).cardWidth, NativeTimelineLayoutCache.shared.intrinsicContent(
            for: running, columnWidth: 410, skin: .codexFlat).cardWidth)
        var gallery = messages(.shortReply)[0]
        gallery.images = (0..<10).map { ChatTimelineImage(managedPath: "\($0)", displayURL: nil, originalPath: nil) }
        cell.setContent(gallery, availableWidth: 725, onToggleExpansion: { _ in })
        let geometry = try XCTUnwrap(MessageImageGeometry(pixelWidth: 240, pixelHeight: 180))
        gallery.images[9].geometry = geometry
        XCTAssertEqual(gallery.imageGeometries.count, 4)
        XCTAssertEqual(gallery.images.count, 10)
        XCTAssertTrue(cell.updateLayoutIfContentUnchanged(gallery, availableWidth: 510))
        gallery.images[0].geometry = geometry
        XCTAssertFalse(cell.updateLayoutIfContentUnchanged(gallery, availableWidth: 510))
    }

    func testSlowResizeMakesProgressAndRejectsPreviousSession() throws {
        _ = NSApplication.shared
        func page(_ session: String, _ scenario: Scenario) -> some View {
            AppKitChatTimelineView(sessionID: session, rows: messages(scenario), scrollToBottomRevision: 0,
                contentRevision: 1, followsLatest: .constant(true), onToggleExpansion: { _ in },
                centersReadingLane: true).environment(\.conversationSkin, .codexFlat)
        }
        let host = NSHostingView(rootView: page("slow", .longReply))
        host.sizingOptions = []
        let window = makeWindow(host: host, width: 740)
        defer { window.orderOut(nil); window.contentView = nil; window.close() }
        let timeline = try XCTUnwrap(descendants(host).compactMap { $0 as? TelegramTimelineTableView }.first)
        var running = 0
        var peak = 0
        timeline.resizeMeasurer = { measurement, requests in
            running += 1
            peak = max(peak, running)
            defer { running -= 1 }
            try? await Task.sleep(for: .milliseconds(25))
            return await measurement.heights(for: requests)
        }
        let before = timeline.resizeCommits
        window.dragging = true
        for step in 1...20 {
            window.setContentSize(NSSize(width: 740 - CGFloat(step) * 10, height: 640))
            window.layoutIfNeeded()
            RunLoop.main.run(until: Date(timeIntervalSinceNow: 1.0 / 120))
        }
        XCTAssertGreaterThan(timeline.resizeCommits, before, "A moving target must not starve commits")
        window.dragging = false
        finishPendingResize(timeline, in: window)
        XCTAssertEqual(peak, 1)
        XCTAssertTrue(timeline.isAtBottom)
        let displayed = try XCTUnwrap(descendants(host).compactMap { $0 as? NativeTimelineTextView }
            .first { $0.identifier?.rawValue == "chat.timeline.body" })
        let expected = NativeTimelineLayoutCache.shared.intrinsicContent(for: messages(.longReply)[0],
            columnWidth: conversationReadingLane(viewportWidth: 540, centers: true).width + ReplyLeadingLayout.contentLeading,
            skin: .codexFlat)
        XCTAssertEqual(displayed.bounds.width, expected.cardWidth - ChatBubbleWidthPolicy.horizontalPadding, accuracy: 1)
        XCTAssertEqual(displayed.bounds.height, NativeTextKitLayout.height(of: expected.attributedText,
            width: expected.cardWidth - ChatBubbleWidthPolicy.horizontalPadding), accuracy: 1)

        window.dragging = true
        window.setContentSize(NSSize(width: 710, height: 640))
        window.layoutIfNeeded()
        RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.005))
        XCTAssertTrue(timeline.hasPendingResize)
        host.rootView = page("reused", .shortReply)
        window.dragging = false
        window.layoutIfNeeded()
        RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.08))
        finishPendingResize(timeline, in: window)
        let current = descendants(host).compactMap { $0 as? NativeTimelineTextView }
            .first { $0.identifier?.rawValue == "chat.timeline.body" }
        XCTAssertEqual(current?.string, "已完成。")
    }

    func testLongReplyKeepsReadingPositionWhenOnlyMarginsChange() throws {
        _ = NSApplication.shared
        let rows = messages(.longReply)
        var follows = true
        let follow = Binding(get: { follows }, set: { follows = $0 })
        func page(jump: Int) -> some View {
            AppKitChatTimelineView(sessionID: "resize-reading", rows: rows,
                scrollToBottomRevision: jump, contentRevision: 1, followsLatest: follow,
                onToggleExpansion: { _ in }, centersReadingLane: true)
                .environment(\.conversationSkin, .codexFlat)
        }
        let host = NSHostingView(rootView: page(jump: 0))
        host.sizingOptions = []
        let window = makeWindow(host: host, width: 1140)
        defer { window.orderOut(nil); window.contentView = nil; window.close() }
        let list = try XCTUnwrap(descendants(host).compactMap { $0 as? NSTableView }.first)
        let scroll = try XCTUnwrap(list.enclosingScrollView)
        let clip = scroll.contentView
        XCTAssertFalse(list.isFlipped)
        XCTAssertEqual(list.numberOfRows, 2)
        let initialHeight = list.rect(ofRow: 1).height
        XCTAssertGreaterThan(initialHeight, 2 * clip.bounds.height)

        func settle() {
            window.layoutIfNeeded()
            RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.16))
            window.layoutIfNeeded()
        }
        func offset() -> CGFloat { list.rect(ofRow: 1).maxY - clip.bounds.maxY }
        func resize(to width: CGFloat) {
            window.setContentSize(NSSize(width: width, height: 640))
            window.layoutIfNeeded()
            XCTAssertEqual(host.bounds.width, width, accuracy: 1)
        }

        // Both an AppKit live gesture and an ordinary frame change reach
        // automatic row sizing. Start each case well above the latest text.
        for live in [true, false] {
            clip.scroll(to: NSPoint(x: 0, y: list.rect(ofRow: 1).maxY - clip.bounds.height - 64))
            scroll.reflectScrolledClipView(clip)
            settle()
            XCTAssertEqual(offset(), 64, accuracy: 1)
            XCTAssertFalse(follows)
            let cell = try XCTUnwrap(descendants(host).compactMap { $0 as? AppKitSharedMessageTextCell }.first)
            let configurations = cell.contentConfigurationCount
            let updates = cell.widthLayoutUpdateCount
            window.dragging = live
            let restore = live && !list.inLiveResize ? try simulateTableDrag(list) : nil
            if live { list.viewWillStartLiveResize() }
            resize(to: live ? 1136 : 1132)
            let first = offset()
            settle()
            let during = offset()
            window.dragging = false
            restore?()
            if live { list.viewDidEndLiveResize() }
            settle()
            let after = offset()
            print("READING live=\(live) first=\(first) during=\(during) after=\(after) "
                + "bottom=\(clip.bounds.minY) follows=\(follows) rebinds=\(cell.contentConfigurationCount - configurations)")
            XCTAssertEqual(first, 64, accuracy: 1)
            XCTAssertEqual(during, 64, accuracy: 1)
            XCTAssertEqual(after, 64, accuracy: 1)
            XCTAssertFalse(follows)
            XCTAssertTrue(descendants(host).contains { $0 === cell })
            XCTAssertEqual(cell.contentConfigurationCount, configurations)
            XCTAssertEqual(cell.widthLayoutUpdateCount, updates)
        }

        // Track a known character several paragraphs down, not just a
        // positive distance from the bottom. Cross the threshold twice in
        // one gesture and finish inside the original capped width.
        let timeline = try XCTUnwrap(scroll as? TelegramTimelineTableView)
        let text = try XCTUnwrap(descendants(host).compactMap { $0 as? NativeTimelineTextView }
            .first { $0.identifier?.rawValue == "chat.timeline.body" })
        let manager = try XCTUnwrap(text.layoutManager)
        let character = (text.string as NSString).length / 3
        func markerY() -> CGFloat {
            let glyph = manager.glyphIndexForCharacter(at: character)
            let rect = manager.lineFragmentRect(forGlyphAt: glyph, effectiveRange: nil)
            return text.convert(NSPoint(x: 0, y: text.textContainerOrigin.y + rect.minY), to: list).y
        }
        clip.scroll(to: NSPoint(x: 0, y: markerY() - clip.bounds.height - 2))
        scroll.reflectScrolledClipView(clip)
        settle()
        let beforeMarker = markerY() - clip.bounds.maxY
        XCTAssertEqual(beforeMarker, 2, accuracy: 1)
        let selected = NSRange(location: character, length: 6)
        text.setSelectedRange(selected)
        window.dragging = true
        let restoreDrag = !list.inLiveResize ? try simulateTableDrag(list) : nil
        list.viewWillStartLiveResize()
        resize(to: 580)
        finishPendingResize(timeline, in: window)
        XCTAssertGreaterThan(list.rect(ofRow: 1).height, initialHeight)
        XCTAssertEqual(markerY() - clip.bounds.maxY, beforeMarker, accuracy: 24)
        XCTAssertEqual(text.selectedRange(), selected)
        XCTAssertFalse(follows)
        resize(to: 520)
        resize(to: 694)
        resize(to: 1136)
        window.dragging = false
        restoreDrag?()
        list.viewDidEndLiveResize()
        finishPendingResize(timeline, in: window)
        settle()
        XCTAssertEqual(list.rect(ofRow: 1).height, initialHeight, accuracy: 1)
        XCTAssertEqual(markerY() - clip.bounds.maxY, beforeMarker, accuracy: 2)
        XCTAssertFalse(follows)
        XCTAssertEqual(text.selectedRange(), selected)

        // Crossing the wrapping threshold must still change the row height
        // without treating that resize as a request to jump to the latest.
        resize(to: 580)
        settle()
        XCTAssertGreaterThan(list.rect(ofRow: 1).height, initialHeight)
        XCTAssertGreaterThan(clip.bounds.minY, 1)
        XCTAssertFalse(follows)

        // Explicit navigation must still win and remain at the bottom while
        // the row shrinks and the margins then change independently.
        host.rootView = page(jump: 1)
        settle()
        XCTAssertEqual(clip.bounds.minY, 0, accuracy: 1)
        resize(to: 1128)
        settle()
        XCTAssertEqual(list.rect(ofRow: 1).height, initialHeight, accuracy: 1)
        XCTAssertEqual(clip.bounds.minY, 0, accuracy: 1)
        resize(to: 1136)
        settle()
        XCTAssertEqual(clip.bounds.minY, 0, accuracy: 1)
        XCTAssertTrue(follows)
    }

    // setContentSize does not put NSView into live resize, even if the window
    // reports it. Simulate that single public getter on the isolated table
    // instance only. Leave all production classes and other windows untouched.
    private func simulateTableDrag(_ table: NSTableView) throws -> () -> Void {
        let original: AnyClass = try XCTUnwrap(object_getClass(table))
        let name = "CorptieTestDraggingTable_" + String(UInt(bitPattern: ObjectIdentifier(original)))
        let dragging: AnyClass
        if let existing = NSClassFromString(name) {
            dragging = existing
        } else {
            let getter = #selector(getter: NSView.inLiveResize)
            let method = try XCTUnwrap(class_getInstanceMethod(original, getter))
            let encoding = try XCTUnwrap(method_getTypeEncoding(method))
            dragging = try XCTUnwrap(objc_allocateClassPair(original, name, 0))
            let isDragging: @convention(block) (AnyObject) -> Bool = { _ in true }
            let implementation = imp_implementationWithBlock(isDragging)
            guard class_addMethod(dragging, getter, implementation, encoding) else {
                imp_removeBlock(implementation)
                objc_disposeClassPair(dragging)
                XCTFail("Cannot simulate the timeline live-resize path")
                throw CocoaError(.featureUnsupported)
            }
            objc_registerClassPair(dragging)
        }
        _ = object_setClass(table, dragging)
        return { _ = object_setClass(table, original) }
    }

    func testReadingLaneTracksNativeColumnThroughRepeatedThresholdCrossings() throws {
        _ = NSApplication.shared
        let rows = Array(messages(.shortCards).prefix(3)) // user, completed process, flat reply
        for scenario in [Scenario.shortCards, .shortCardsCompact] {
            let host = timelineHost(scenario, rows: rows)
            let window = makeWindow(host: host, width: 1140)
            defer { window.orderOut(nil); window.contentView = nil; window.close() }
            let timeline = try XCTUnwrap(descendants(host).compactMap { $0 as? TelegramTimelineTableView }.first)
            let table = try XCTUnwrap(timeline.documentView as? NSTableView)
            let column = try XCTUnwrap(table.tableColumns.first)
            finishPendingResize(timeline, in: window)
            let centers = scenario != .shortCardsCompact
            for width: CGFloat in [1120, 920, 801, 800, 799, 520, 810, 712, 1140] {
                window.setContentSize(NSSize(width: width, height: 640))
                window.layoutIfNeeded()
                let viewport = timeline.contentView.bounds.width
                XCTAssertEqual(column.width, viewport, accuracy: 0.5)
                XCTAssertEqual(table.bounds.width, viewport, accuracy: 0.5)
                if centers && width >= 920 && width < 1140 {
                    XCTAssertFalse(timeline.hasPendingResize, "Margin-only changes must not enqueue row work")
                }
                let reading = conversationReadingLane(viewportWidth: viewport, centers: centers)
                for (index, row) in rows.enumerated() {
                    let cell = try XCTUnwrap(table.view(atColumn: 0, row: rows.count - index, makeIfNecessary: false))
                    let renderer = try XCTUnwrap(cell.subviews.compactMap { $0 as? AppKitSharedMessageTextCell }.first)
                    let actual = renderer.convert(renderer.bounds, to: table)
                    let extra = centers && row.nativeStyle == .agent ? ReplyLeadingLayout.contentLeading : 0
                    XCTAssertEqual(actual.minX, reading.minX, accuracy: 1)
                    XCTAssertEqual(actual.maxX, reading.maxX + extra, accuracy: 1)
                }
                finishPendingResize(timeline, in: window)
            }
        }
    }

    private func timelineHost(_ scenario: Scenario, rows: [AppKitChatTimelineRow]) -> NSView {
        let position = rows.last.map {
            AppKitChatTimelinePosition(rowID: $0.id, offset: 0, absoluteScrollY: 0, followsLatest: false)
        }
        let page = AppKitChatTimelineView(sessionID: "resize-\(scenario.rawValue)", rows: rows,
            scrollToBottomRevision: 0, contentRevision: 1, followsLatest: .constant(false),
            onToggleExpansion: { _ in }, initialPosition: position, centersReadingLane: scenario != .shortCardsCompact)
            .environment(\.conversationSkin, .codexFlat)
        let host = NSHostingView(rootView: page)
        host.sizingOptions = []
        return host
    }

    // Keep the original list alive. Recreating it at the checkpoints hides
    // growth in the set of mounted views or work retained by this window.
    func testShortCardResizeOverSessionLifetime() throws {
        let duration = Double(ProcessInfo.processInfo.environment["CORPTIE_AGING_SECONDS"] ?? "") ?? 0
        try XCTSkipUnless(duration.isFinite && duration > 0, "Opt in with CORPTIE_AGING_SECONDS")
        _ = NSApplication.shared
        guard CorptieAppEnvironment.isDevelopment, CorptieAppEnvironment.backendPort == 1 else {
            return XCTFail("Requires an offline development process")
        }
        let rows = messages(.shortCards)
        let host = timelineHost(.shortCards, rows: rows)
        let window = makeWindow(host: host, width: 740)
        defer { window.orderOut(nil); window.contentView = nil; window.close() }
        let original = try XCTUnwrap(descendants(host).compactMap { $0 as? TelegramTimelineTableView }.first)
        let start = CACurrentMediaTime()
        var cycles = 0
        for offset in [0, duration / 2, duration] {
            let deadline = start + offset
            while CACurrentMediaTime() < deadline {
                let released = try autoreleasepool {
                    try exerciseTemporaryTimelines(in: window, session: "switch-\(cycles)", history: rows)
                }
                cycles += 1
                waitForResizeEvent(released)
                guard released() else { return }
                let remaining = deadline - CACurrentMediaTime()
                if remaining > 0 {
                    RunLoop.main.run(until: Date(timeIntervalSinceNow: min(10, remaining)))
                }
            }
            window.layoutIfNeeded()
            finishPendingResize(original, in: window)
            XCTAssertTrue(original.window === window && original.isDescendant(of: host))
            XCTAssertEqual(host.bounds.width, 740, accuracy: 1)
            let footprint = try testProcessFootprint()
            print("AGESAMPLE elapsed=\(Int(CACurrentMediaTime() - start)) releasedPairs=\(cycles) footprintBytes=\(footprint)")
            try autoreleasepool {
                try sampleResize(.shortCards, rows: rows, host: host, window: window, liveResize: true, background: true)
            }
            window.setContentSize(NSSize(width: 740, height: 640))
            finishPendingResize(original, in: window)
        }
        XCTAssertGreaterThan(cycles, 0)
    }

    private func exerciseTemporaryTimelines(in window: TestWindow, session: String,
                                            history: [AppKitChatTimelineRow]) throws -> () -> Bool {
        let started = Date()
        let running = AppKitChatTimelineRow(id: "process-active", contentRevision: 1, nativeText: "", copyText: "",
            nativeStyle: .process, title: "", metadata: "", expandableTurnId: "active", isExpanded: false,
            processCount: 2, processStartedAt: started, processState: .running, showsHeader: false)
        func page(_ revision: Int, compact: Bool) -> some View {
            let text = String(repeating: "流式追加，保持当前阅读位置。", count: revision + 2)
            var tail = AppKitChatTimelineRow(id: "tail", contentRevision: revision, nativeText: text, copyText: text,
                nativeStyle: .agent, title: "", metadata: "", expandableTurnId: nil, isExpanded: false, showsHeader: false)
            tail.isStreamingReply = true
            return AppKitChatTimelineView(sessionID: session, rows: history + [running, tail], scrollToBottomRevision: 0,
                contentRevision: UInt64(revision), streamingTailRevision: UInt64(revision), canAdvanceProcessClock: true,
                followsLatest: .constant(true), onToggleExpansion: { _ in }, centersReadingLane: !compact)
                .environment(\.conversationSkin, .codexFlat)
        }
        let resident = window.contentView
        let other = NSHostingView(rootView: page(1, compact: false))
        other.sizingOptions = []
        other.autoresizingMask = [.width, .height]
        window.contentView = other
        defer { window.contentView = resident }
        let compact = NSHostingView(rootView: page(1, compact: true))
        compact.sizingOptions = []
        let popup = makeWindow(host: compact, width: 460)
        defer { popup.orderOut(nil); popup.contentView = nil; popup.close() }
        for revision in 2...9 {
            other.rootView = page(revision, compact: false)
            compact.rootView = page(revision, compact: true)
            popup.setContentSize(NSSize(width: 460 - CGFloat(revision * 10), height: 640))
            window.layoutIfNeeded()
            popup.layoutIfNeeded()
            RunLoop.main.run(until: Date(timeIntervalSinceNow: 1.0 / 30))
        }
        let mainList = try XCTUnwrap(descendants(other).compactMap { $0 as? TelegramTimelineTableView }.first)
        let popupList = try XCTUnwrap(descendants(compact).compactMap { $0 as? TelegramTimelineTableView }.first)
        let card = try XCTUnwrap(descendants(compact).compactMap { $0 as? AppKitSharedMessageTextCell }.first)
        return { [weak mainList, weak popupList, weak card] in mainList == nil && popupList == nil && card == nil }
    }

    private func measureTimeline(_ scenario: Scenario, liveResize: Bool, background: Bool) throws {
        let rows = messages(scenario)
        let host = timelineHost(scenario, rows: rows)
        let startWidth: CGFloat = scenario == .fixedLane || scenario == .shortCardsWide ? 1140 : 740
        let window = makeWindow(host: host, width: startWidth)
        defer { window.orderOut(nil); window.contentView = nil; window.close() }
        try sampleResize(scenario, rows: rows, host: host, window: window, liveResize: liveResize, background: background)
    }

    private func sampleResize(_ scenario: Scenario, rows: [AppKitChatTimelineRow], host: NSView,
                              window: TestWindow, liveResize: Bool, background: Bool) throws {
        let startWidth = host.bounds.width
        let views = descendants(host)
        let table = try XCTUnwrap(views.compactMap { $0 as? NSTableView }.first)
        XCTAssertEqual(table.numberOfRows, rows.count + 1) // Includes the reading spacer.
        XCTAssertTrue(table.usesAutomaticRowHeights)
        let originalCells = views.compactMap { $0 as? AppKitSharedMessageTextCell }
        let mounted = originalCells.count
        let originalCounts = originalCells.map { $0.contentConfigurationCount }
        let originalHostUpdates = originalCells.map { $0.hostUpdateCount }
        let visibleCells = originalCells.filter { !$0.visibleRect.isEmpty }.count
        let cardHosts = views.compactMap { $0 as? NSHostingView<MacSharedMessageTextCard> }
        XCTAssertEqual(cardHosts.count, mounted)
        var hostWidths = cardHosts.map { $0.bounds.width }
        var hostWidthChanges = 0
        XCTAssertEqual(mounted == 0, rows.isEmpty)
        let grids = views.filter { String(describing: type(of: $0)) == "ClickActivatedTableScrollView" }
        XCTAssertEqual(grids.count, scenario.isTable ? 1 : 0)
        func bodyWidth(_ views: [NSView]) -> CGFloat? {
            views.first { $0.identifier?.rawValue == "chat.timeline.body" }?.bounds.width
        }
        let originalWidth = bodyWidth(views)

        let grid = grids.first as? NSScrollView
        let originalDocumentSize = grid?.documentView?.frame.size
        let originalViewport = grid?.bounds.width
        window.dragging = liveResize
        var restore: (() -> Void)?
        if liveResize && !table.inLiveResize { restore = try simulateTableDrag(table) }
        defer { restore?() }
        table.viewWillStartLiveResize()
        let live = table.inLiveResize
        if liveResize { XCTAssertTrue(live) }
        let initial = ChatPerformanceRecorder.shared.snapshot()
        let timeline = try XCTUnwrap(table.enclosingScrollView as? TelegramTimelineTableView)
        let column = try XCTUnwrap(table.tableColumns.first)
        if !background { timeline.resizeMeasurer = nil }
        let startCommits = timeline.resizeCommits
        let startMeasurements = timeline.measuredBatches
        let startInvalidations = timeline.heightInvalidations
        let processStart = clock_gettime_nsec_np(CLOCK_PROCESS_CPUTIME_ID)
        var samples: [Double] = []
        var sync: [Double] = []
        var resize: [Double] = [], layout: [Double] = [], display: [Double] = []
        var flush: [Double] = [], deferred: [Double] = []
        var changedTableSamples = 0
        var widths = Set<CGFloat>()
        for step in 1...48 {
            let delta = CGFloat(step * 5)
            let size = scenario == .heightOnly ? NSSize(width: startWidth, height: 640 - delta)
                                               : NSSize(width: startWidth - delta, height: 640)
            let next = Date(timeIntervalSinceNow: 1.0 / 60)
            let start = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)
            window.setContentSize(size)
            let resizedAt = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)
            window.layoutIfNeeded()
            let laidOutAt = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)
            let laidOutWidth = column.width
            window.displayIfNeeded()
            let displayedAt = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)
            CATransaction.flush()
            let layoutEnd = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)
            RunLoop.main.run(until: next)
            let end = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)
            resize.append(Double(resizedAt - start) / 1e6)
            layout.append(Double(laidOutAt - resizedAt) / 1e6)
            display.append(Double(displayedAt - laidOutAt) / 1e6)
            flush.append(Double(layoutEnd - displayedAt) / 1e6)
            deferred.append(Double(end - layoutEnd) / 1e6)
            sync.append(Double(layoutEnd - start) / 1e6)
            samples.append(Double(end - start) / 1e6)
            // Sample each original host once per step, outside the timed work.
            for (index, card) in cardHosts.enumerated() where card.bounds.width != hostWidths[index] {
                hostWidths[index] = card.bounds.width
                hostWidthChanges += 1
            }
            if let grid, grid.documentView?.frame.size != originalDocumentSize || grid.bounds.width != originalViewport {
                changedTableSamples += 1
            }
            XCTAssertEqual(host.bounds.width, size.width, accuracy: 1)
            XCTAssertEqual(host.bounds.height, size.height, accuracy: 1)
            XCTAssertEqual(laidOutWidth, timeline.contentView.bounds.width, accuracy: 0.5)
            XCTAssertEqual(column.width, laidOutWidth, accuracy: 0.5)
            widths.insert(column.width)
        }
        let final = ChatPerformanceRecorder.shared.snapshot()
        let updates = final[.appKitRowWidthUpdates] - initial[.appKitRowWidthUpdates]
        let diffs = final[.timelineStructureDiffs] - initial[.timelineStructureDiffs]
        XCTAssertEqual(diffs, 0)
        let keepsLayout = scenario == .fixedLane || scenario == .heightOnly || scenario == .shortReply || scenario.hasShortCards
        if keepsLayout {
            XCTAssertEqual(updates, 0)
            XCTAssertEqual(hostWidthChanges, 0)
            XCTAssertEqual(timeline.measuredBatches, startMeasurements)
            XCTAssertEqual(timeline.resizeCommits, startCommits)
            XCTAssertEqual(timeline.heightInvalidations, startInvalidations)
        }
        XCTAssertEqual(widths.count, scenario == .heightOnly ? 1 : samples.count)
        if scenario.isTable && live {
            XCTAssertEqual(updates, 0)
            XCTAssertEqual(timeline.resizeCommits, startCommits)
            XCTAssertEqual(timeline.heightInvalidations, startInvalidations)
            XCTAssertEqual(timeline.measuredBatches, startMeasurements)
            XCTAssertEqual(changedTableSamples, 0)
            let visible = try XCTUnwrap(grid).visibleRect.width
            XCTAssertGreaterThan(visible, 0)
            XCTAssertLessThan(visible, try XCTUnwrap(originalViewport))
        } else if scenario == .longReply || scenario == .longUser || scenario.isTable {
            XCTAssertGreaterThan(updates, 0)
            if background && live {
                XCTAssertGreaterThan(timeline.measuredBatches, startMeasurements)
            } else if !background {
                XCTAssertEqual(timeline.measuredBatches, startMeasurements)
            }
        }
        let resized = descendants(host)
        if scenario == .longReply || scenario == .longUser {
            XCTAssertLessThan(try XCTUnwrap(bodyWidth(resized)), try XCTUnwrap(originalWidth))
        } else if scenario == .fixedLane || scenario == .heightOnly {
            XCTAssertEqual(try XCTUnwrap(bodyWidth(resized)), try XCTUnwrap(originalWidth), accuracy: 1)
        }
        let before = resized.compactMap { $0 as? AppKitSharedMessageTextCell }
        let reconfigurations = zip(originalCells, originalCounts).reduce(0) {
            $0 + $1.0.contentConfigurationCount - $1.1
        }
        let rootUpdates = zip(originalCells, originalHostUpdates).reduce(0) { $0 + $1.0.hostUpdateCount - $1.1 }
        let counts = before.map { $0.contentConfigurationCount }
        let commitsAtRelease = timeline.resizeCommits
        let stop = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)
        let release = CACurrentMediaTime()
        window.dragging = false
        restore?()
        restore = nil
        XCTAssertFalse(table.inLiveResize)
        table.viewDidEndLiveResize()
        if live { NotificationCenter.default.post(name: NSWindow.didEndLiveResizeNotification, object: window) }
        finishPendingResize(timeline, in: window)
        let applied = (CACurrentMediaTime() - release) * 1000
        // Keep the original observation interval, extending it for a late
        // completion so deferred work cannot silently escape the sample.
        RunLoop.main.run(until: Date(timeIntervalSinceNow: max(0, 0.08 - applied / 1000)))
        window.layoutIfNeeded()
        XCTAssertFalse(timeline.hasPendingResize)
        let processCPU = Double(clock_gettime_nsec_np(CLOCK_PROCESS_CPUTIME_ID) - processStart) / 1e6
        let settle = Double(clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID) - stop) / 1e6
        if scenario.isTable, live {
            let scroll = try XCTUnwrap(grid)
            XCTAssertEqual(try XCTUnwrap(scroll.documentView).bounds.width, scroll.bounds.width, accuracy: 1)
            XCTAssertEqual(timeline.resizeCommits - commitsAtRelease, 1)
            XCTAssertLessThanOrEqual(timeline.measuredBatches - startMeasurements, background ? 1 : 0)
        }
        let rebound = zip(before, counts).filter { $0.0.contentConfigurationCount > $0.1 }.count
        if keepsLayout {
            XCTAssertEqual(rebound, 0)
            XCTAssertEqual(reconfigurations, 0)
            XCTAssertEqual(rootUpdates, 0)
        }
        if scenario == .history {
            table.scrollRowToVisible(60)
            window.layoutIfNeeded()
            finishPendingResize(timeline, in: window)
            XCTAssertTrue(table.rows(in: table.visibleRect).contains(60))
            let mounted = try XCTUnwrap(table.view(atColumn: 0, row: 60, makeIfNecessary: false))
            let body = try XCTUnwrap(bodyWidth(descendants(mounted)))
            XCTAssertLessThanOrEqual(body, table.tableColumns[0].width)
            XCTAssertGreaterThan(body, 0)
        }
        XCTAssertEqual(table.numberOfRows, rows.count + 1)
        func summary(_ values: [Double]) -> String {
            let sorted = values.sorted()
            return [0.5, 0.95].map { String(format: "%.3f", sorted[Int(ceil(Double(sorted.count) * $0)) - 1]) }
                .joined(separator: "/")
        }
        // These are call boundaries. AppKit may already lay out and display
        // inside setContentSize; none of the timings measure on-screen delivery.
        print("PHASES \(scenario.rawValue) background=\(background) visible=\(visibleCells) mounted=\(mounted) "
            + "hostWidthChanges=\(hostWidthChanges) rootUpdates=\(rootUpdates) p50/p95_cpu_ms "
            + "resize=\(summary(resize)) layout=\(summary(layout)) display=\(summary(display)) "
            + "flush=\(summary(flush)) deferred=\(summary(deferred))")
        print("CONVERSATION \(scenario.rawValue) live=\(live) background=\(background) mounted=\(mounted) chars=\(rows.reduce(0) { $0 + $1.nativeText.count }) "
            + "widthUpdates=\(updates) diffs=\(diffs) configs=\(reconfigurations) p50/p95_cpu_ms sync=\(summary(sync)) main=\(summary(samples)) "
            + "settleCPU=\(String(format: "%.3f", settle)) rebound=\(rebound)/\(before.count) "
            + "commits=\(timeline.resizeCommits - startCommits) batches=\(timeline.measuredBatches - startMeasurements) invalidated=\(timeline.heightInvalidations - startInvalidations) "
            + "changedTableSamples=\(changedTableSamples) releaseCommits=\(timeline.resizeCommits - commitsAtRelease) "
            + "finishMS=\(String(format: "%.3f", applied)) processCPU=\(String(format: "%.3f", processCPU))")
    }
}
