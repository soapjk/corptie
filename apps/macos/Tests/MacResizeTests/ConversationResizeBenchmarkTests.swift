import MacTestSupport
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
    fileprivate final class TestWindow: NSWindow {
        #if CORPTIE_RESIZE_PROFILE
        var recording: ResizeSamples?
        #endif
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

    func testBackgroundInlineFontsSurviveRepeatedWidthChanges() async throws {
        _ = NSApplication.shared
        let worker = ConversationMessageRenderer()
        for index in 0..<32 {
            let request = ConversationMessageRenderer.Request(sessionID: "resize", messageID: "line",
                text: "Markdown fixture **\(index)-999** with https://example.com and `/private/tmp/example.swift`. ~~done~~",
                style: .agent, typography: .codexReading)
            let content = try await worker.prepare(request)
            let snapshot = try await worker.layout(content, width: index.isMultiple(of: 2) ? 270 : 620, images: [])
            let text = try XCTUnwrap(snapshot.fragments.first?.text?.value)
            func font(_ token: String) throws -> NSFont {
                let range = try XCTUnwrap(text.string.range(of: token))
                let offset = NSRange(range, in: text.string).location
                return try XCTUnwrap(text.attribute(.font, at: offset, effectiveRange: nil) as? NSFont)
            }
            let base = try font("Markdown")
            XCTAssertEqual(try font("done"), base)
            XCTAssertEqual(try font("\(index)-999"), NSFont.systemFont(ofSize: base.pointSize, weight: .bold))
            XCTAssertEqual(try font("/private/tmp"), NSFont.monospacedSystemFont(ofSize: base.pointSize, weight: .regular))
        }
    }

    func testBodyEffectsRespectCapsAndRejectInvalidBaselines() async throws {
        typealias Measure = ConversationTextMeasurement
        let text = MessageMarkdown.make(text: messages(.paragraph)[0].nativeText, style: .agent, typography: .codexReading)
        let source = try XCTUnwrap(Measure.Source(text))
        let worker = Measure()
        let h = NativeTextKitLayout.height(of: text, width: 350)
        XCTAssertGreaterThan(h, 10)
        let requests: [Measure.Request] = [
            .init(source, width: 350),
            .init(source, width: 350, bodyGeometry: .init(previousHeight: h)),
            .init(source, width: 350, bodyGeometry: .init(previousHeight: h - 4)),
            .init(source, width: 350, bodyGeometry: .init(previousHeight: h + 4)),
            .init(source, width: 350, bodyGeometry: .init(previousHeight: 0)),
            .init(source, width: 350, bodyGeometry: .init(previousHeight: h - 6, maximumBodyHeight: h - 2)),
            .init(source, width: 350, bodyGeometry: .init(previousHeight: h + 2, maximumBodyHeight: h - 1)),
            .init(source, width: 350, bodyGeometry: .init(previousHeight: h - 2, maximumBodyHeight: h))
        ]
        let batch = await worker.layoutBatch(requests, preview: nil)
        XCTAssertEqual(batch?.rowEffects, [.systemFitting, .unchangedHeight, .heightChanged(4), .heightChanged(-4),
                                           .systemFitting, .systemFitting, .unchangedHeight, .systemFitting])
        let invalid = await worker.layoutBatch([.init(source, width: .nan)], preview: nil)
        XCTAssertNil(invalid)
    }

    func testLineAnchorReusesCurrentGlyphLayout() async throws {
        typealias Measure = ConversationTextMeasurement
        let text = MessageMarkdown.make(text: messages(.longReply)[0].nativeText, style: .agent, typography: .codexReading)
        let source = try XCTUnwrap(Measure.Source(text))
        let worker = Measure()
        let index = text.length / 2
        let a = Measure.Request(source, width: 440.25, lineAnchor: index)
        let b = Measure.Request(source, width: 325.5, lineAnchor: index)
        let batch = await worker.layoutBatch([a, b], preview: nil)
        let anchor = try XCTUnwrap(batch?.linePosition)
        XCTAssertEqual(anchor.requestIndex, 1)
        XCTAssertEqual(anchor.width, b.width)
        XCTAssertEqual(anchor.character, index)
        XCTAssertTrue(try XCTUnwrap(batch?.rowEffects).isEmpty)
        let reversed = await worker.layoutBatch([a], preview: nil)
        XCTAssertNil(reversed?.linePosition, "A previous height must not be used to query the other width's glyphs")
        XCTAssertEqual(reversed?.heights.first, batch?.heights.first)
        let ticket = Measure.PreviewRequest(index: 0, placement: .line(utf16Index: index, offsetFromVisibleTop: 0),
                                            viewportHeight: 180, scale: 2, appearance: .aqua)
        let drawn = await worker.layoutBatch([b], preview: ticket)
        guard case .ready(let band) = drawn?.preview else { return XCTFail("Missing active layout") }
        XCTAssertEqual(band.lineTop, anchor.top)
        XCTAssertEqual(drawn?.linePosition?.top, anchor.top)
    }

    func testPreviewReusesActiveLayoutAfterReverseWidth() async throws {
        typealias Measure = ConversationTextMeasurement
        let worker = Measure()
        let text = MessageMarkdown.make(text: messages(.markdown)[0].nativeText + "\n👩🏽‍💻 e\u{301} العربية",
            style: .agent, typography: .codexReading)
        let source = try XCTUnwrap(Measure.Source(text))
        let request = Measure.PreviewRequest(index: 0, placement: .top, viewportHeight: 250,
                                            scale: 2, appearance: .aqua)
        let a = Measure.Request(source, width: 410.25)
        let b = Measure.Request(source, width: 287.5)
        let initial = await worker.layoutBatch([a], preview: request)
        guard case .ready(let band) = initial?.preview else { return XCTFail("Missing first band") }
        XCTAssertEqual(band.size.height, NativeTextKitLayout.height(of: text, width: a.width))
        XCTAssertEqual(band.image.width, 821)
        XCTAssertEqual(band.image.height, 564)
        XCTAssertTrue(band.covers(CGRect(x: 0, y: 0, width: a.width, height: 250)))
        let second = await worker.layoutBatch([b], preview: nil)
        XCTAssertEqual(second?.heights.first, NativeTextKitLayout.height(of: text, width: b.width))
        let reversed = await worker.layoutBatch([a], preview: request)
        guard case .native(.inactiveLayout) = reversed?.preview else { return XCTFail("A height hit must not rebuild glyphs") }
        XCTAssertEqual(initial?.heights, reversed?.heights)
        let active = await worker.layoutBatch([b], preview: request)
        guard case .ready(let reused) = active?.preview else { return XCTFail("B must still be active") }
        XCTAssertEqual(reused.size.width, b.width)
    }

    func testPreviewBandTracksVisibleLinesAndScale() async throws {
        typealias Measure = ConversationTextMeasurement
        let text = MessageMarkdown.make(text: messages(.longReply)[0].nativeText,
            style: .agent, typography: .codexReading)
        let width: CGFloat = 396.5
        let source = try XCTUnwrap(Measure.Source(text))
        let native = NativeTimelineTextView()
        native.replaceMessageText(text, animateAppend: false)
        let container = try XCTUnwrap(native.textContainer)
        container.widthTracksTextView = false
        container.containerSize = CGSize(width: width, height: .greatestFiniteMagnitude)
        let manager = try XCTUnwrap(native.layoutManager)
        manager.ensureLayout(for: container)
        let character = text.length / 2
        let line = manager.lineFragmentRect(forGlyphAt: manager.glyphIndexForCharacter(at: character), effectiveRange: nil)
        let worker = Measure()
        for scale: CGFloat in [1, 2] {
            let req = Measure.PreviewRequest(index: 0,
                placement: .line(utf16Index: character, offsetFromVisibleTop: -3),
                viewportHeight: 230, scale: scale, appearance: scale == 1 ? .aqua : .darkAqua)
            let result = await worker.layoutBatch([.init(source, width: width)], preview: req)
            guard case .ready(let band) = result?.preview else { return XCTFail("Missing character anchor") }
            XCTAssertEqual(band.character, character)
            XCTAssertEqual(try XCTUnwrap(band.lineTop), line.minY, accuracy: 0.5)
            XCTAssertEqual(band.rect.minY, line.minY + 3 - 32, accuracy: 1 / scale)
            XCTAssertEqual(band.image.width, Int(ceil(width * scale)))
            XCTAssertLessThan(band.rect.height, band.size.height)
            XCTAssertFalse(band.covers(.zero))
        }
    }

    func testPreviewBudgetAndNativeRows() async throws {
        typealias Measure = ConversationTextMeasurement
        typealias Policy = Measure.PreviewPolicy
        XCTAssertNil(Policy.allocation(width: .infinity, height: 100, scale: 2))
        XCTAssertNil(Policy.allocation(width: .nan, height: 100, scale: 1))
        XCTAssertNil(Policy.allocation(width: 0, height: 100, scale: 2))
        XCTAssertNil(Policy.allocation(width: 4096, height: 4096, scale: 3))
        XCTAssertEqual(Policy.allocation(width: 1024, height: 4096, scale: 1)?.rowBytes, 4096)
        XCTAssertNil(Policy.allocation(width: 1024.1, height: 4096, scale: 1))
        XCTAssertFalse(Policy.accepts(width: 460, displayed: 600, latest: 570))
        XCTAssertFalse(Policy.accepts(width: 460, displayed: 600, latest: 600))
        XCTAssertTrue(Policy.accepts(width: 510, displayed: 600, latest: 430))
        let text = MessageMarkdown.make(text: messages(.longReply)[0].nativeText,
            style: .agent, typography: .codexReading)
        let source = try XCTUnwrap(Measure.Source(text))
        let worker = Measure()
        let req = Measure.PreviewRequest(index: 1, placement: .top, viewportHeight: 800,
                                         scale: 20, appearance: .darkAqua)
        let batch = await worker.layoutBatch([.init(source, width: 600), .init(source, width: 420)], preview: req)
        guard case .native(.overBudget) = batch?.preview else { return XCTFail("Unexpected allocation") }
        XCTAssertEqual(batch?.heights, [600, 420].map { NativeTextKitLayout.height(of: text, width: $0) })
        let invalid = Measure.PreviewRequest(index: 0,
            placement: .line(utf16Index: text.length, offsetFromVisibleTop: 0),
            viewportHeight: 200, scale: 1, appearance: .aqua)
        let invalidResult = await worker.layoutBatch([.init(source, width: 420)], preview: invalid)
        guard case .native(.invalidAnchor) = invalidResult?.preview else { return XCTFail("Invalid anchor accepted") }
    }

    func testMeasuredProseAnswersSizingProbesWithoutConsultingTheOldLayout() async throws {
        _ = NSApplication.shared
        let text = MessageMarkdown.make(text: messages(.longReply)[0].nativeText,
            style: .agent, typography: .codexReading)
        let source = try XCTUnwrap(ConversationTextMeasurement.Source(text))
        let width: CGFloat = 401.5
        let heights = await ConversationTextMeasurement().heights(for: [.init(source, width: width)])
        let size = CGSize(width: width, height: try XCTUnwrap(heights.first))
        XCTAssertGreaterThan(size.height, 0)

        let view = NativeTimelineTextView()
        view.replaceMessageText(text, animateAppend: false)
        let container = try XCTUnwrap(view.textContainer)
        container.widthTracksTextView = false
        let previous = CGSize(width: 620, height: CGFloat.greatestFiniteMagnitude)
        container.containerSize = previous
        let prose = MeasuredMessageText(text: text, size: size)
        func unexpectedRead() -> NSAttributedString? {
            XCTFail("A fixed prose probe should return before consulting the installed text")
            return text
        }
        let probes: [ProposedViewSize] = [.unspecified, .zero, .infinity, .init(width: width, height: nil)]
        for proposal in probes {
            XCTAssertEqual(prose.fittingSize(for: proposal, in: view, installedText: unexpectedRead()), size)
        }
        XCTAssertEqual(container.containerSize, previous)

        // A real width change needs its own wrapping, even at fractional widths.
        for other in [width - 0.25, 220] {
            let result = prose.fittingSize(for: .init(width: other, height: nil), in: view, installedText: text)
            XCTAssertEqual(result, CGSize(width: other, height: NativeTextKitLayout.height(of: text, width: other)))
        }
        XCTAssertEqual(container.containerSize, previous)
    }

    func testUnmeasuredReplacementAndLimitedProseStillUseTextKit() throws {
        _ = NSApplication.shared
        let view = NativeTimelineTextView()
        let old = NSAttributedString(string: "旧消息")
        view.replaceMessageText(old, animateAppend: false)
        let container = try XCTUnwrap(view.textContainer)
        container.widthTracksTextView = false
        let width: CGFloat = 220
        container.containerSize = CGSize(width: width, height: CGFloat.greatestFiniteMagnitude)
        let text = MessageMarkdown.make(text: messages(.paragraph)[0].nativeText,
            style: .agent, typography: .codexReading)
        let binding = MountedMessageLayout()
        binding.proseView = view
        let unmeasured = MeasuredMessageText(text: text, resizeBinding: binding)
        let natural = NativeTextKitLayout.size(of: text, width: width)
        XCTAssertEqual(unmeasured.fittingSize(for: .unspecified, in: view, installedText: old), natural)
        let full = CGSize(width: width, height: natural.height)
        let proposal = ProposedViewSize(width: width, height: nil)
        XCTAssertEqual(unmeasured.fittingSize(for: proposal, in: view, installedText: old), full)
        XCTAssertNil(binding.nativeProse, "Proposing a replacement must not mark it as installed")
        let limited = MeasuredMessageText(text: text, size: full, resizeBinding: binding, maximumLines: 2)
        let capped = NativeTextKitLayout.height(of: text, width: width, maximumLines: 2)
        XCTAssertLessThan(capped, full.height)
        XCTAssertEqual(limited.fittingSize(for: .init(width: width, height: nil), in: view, installedText: old),
                       CGSize(width: width, height: capped))
        XCTAssertEqual(view.string, old.string)
        view.replaceMessageText(text, animateAppend: false)
        _ = limited.fittingSize(for: proposal, in: view, installedText: text)
        XCTAssertNil(binding.nativeProse)
        XCTAssertEqual(unmeasured.fittingSize(for: proposal, in: view, installedText: text), full)
        XCTAssertEqual(binding.nativeProse?.size, full)
        XCTAssertTrue(binding.nativeProse?.text === text)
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
        let started = ContinuousClock.now
        resize([540, 610, 390])
        XCTAssertEqual(timeline.resizeCommits, commits + 1)
        XCTAssertGreaterThan(list.rect(ofRow: 1).height, initialHeight)
        resize([620, 440, 740])
        XCTAssertEqual(timeline.resizeCommits, commits + 2)
        XCTAssertGreaterThanOrEqual(started.duration(to: .now), .milliseconds(100))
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
        try assertStreamingTableDrag(includesProse: true)
    }

    func testTableOnlyStreamSettlesAfterRelease() throws {
        try assertStreamingTableDrag(includesProse: false)
    }

    private func assertStreamingTableDrag(includesProse: Bool) throws {
        _ = NSApplication.shared
        let table = try XCTUnwrap(messages(.table).first)
        let paragraph = try XCTUnwrap(messages(.paragraph).first?.nativeText)
        func page(_ revision: Int, session: String = "stream") -> some View {
            let addition = revision > 1 ? "\n| 20 | 追加项目 | 完成 | 追加说明 | 通过 |" : ""
            let text = (includesProse ? paragraph + "\n\n" : "") + table.nativeText + addition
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
        let prose = descendants(host).compactMap { $0 as? NativeTimelineTextView }
            .first { $0.identifier?.rawValue == "chat.timeline.body" }
        let originalHeight = prose?.bounds.height ?? 0
        var batches: [Int] = []
        timeline.resizeMeasurer = { measurement, requests, preview in
            batches.append(requests.count)
            return await measurement.layoutBatch(requests, preview: preview)
        }
        window.dragging = true
        window.setContentSize(NSSize(width: 475, height: 640))
        finishPendingResize(timeline, in: window)
        if includesProse {
            XCTAssertGreaterThan(try XCTUnwrap(prose).bounds.height, originalHeight)
            XCTAssertEqual(batches, [1], "Only the paragraph needs live measurement")
        } else {
            XCTAssertTrue(batches.isEmpty, "The table alone needs no live measurement")
        }
        host.rootView = page(2)
        finishPendingResize(timeline, in: window)
        // The renderer can finish after the width queue has drained. Check
        // the appended body, not the old table still on screen.
        waitForResizeEvent {
            window.layoutIfNeeded()
            return descendants(host).contains { ($0 as? NSTextView)?.string.contains("追加项目") == true }
        }
        let cell = try XCTUnwrap(descendants(host).compactMap { $0 as? AppKitSharedMessageTextCell }.first)
        XCTAssertEqual(cell.canClipTableToLane, !includesProse)
        XCTAssertTrue(cell.hasDeferredTables)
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
        XCTAssertFalse(cell.hasDeferredTables)
        XCTAssertLessThan(scroll.bounds.width, originalWidth)
        XCTAssertEqual(updated.bounds.width, scroll.bounds.width, accuracy: 1)
        XCTAssertTrue(timeline.isAtBottom)

        window.dragging = true
        window.setContentSize(NSSize(width: 655, height: 640))
        finishPendingResize(timeline, in: window)
        host.rootView = page(3, session: "other")
        finishPendingResize(timeline, in: window)
        waitForResizeEvent {
            descendants(host).contains { ($0 as? NativeTimelineTextView)?.string == "已完成。" }
        }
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

    // Sample the same 240 pt drag over 0.8 seconds at either input cadence.
    // These are CPU samples, not measurements of display presentation.
    private static let dragSteps = ProcessInfo.processInfo.environment["CORPTIE_RESIZE_HZ"] == "120" ? 96 : 48
    #if DEBUG || CORPTIE_RESIZE_PROFILE
    private static let windowProbe = ProcessInfo.processInfo.environment["CORPTIE_MAIN_RESIZE_PROBE"]
    #else
    private static let windowProbe: String? = nil
    #endif
    private static let comparesCadence = windowProbe == "cadence-200" || windowProbe == "cadence-150"
    #if CORPTIE_RESIZE_PROFILE
    private static let attributesLayout = windowProbe == "layout-200" || windowProbe == "layout-150"
    private static let loadedReply = windowProbe == "loaded-control" || windowProbe == "loaded-100"
    private static let comparesReplyWidth = loadedReply || windowProbe == "reply-control" || windowProbe == "reply-100"

    // Test-only, driven by actual window samples. No periodic work at rest.
    @MainActor private final class ReplyWidthProbe {
        private var next: Double
        private(set) var edits = 0

        init?(start: Double) {
            let probe = ConversationResizeBenchmarkTests.windowProbe
            guard probe == "reply-100" || probe == "loaded-100" else { return nil }
            next = start + 0.100
        }

        func resize(_ timeline: TelegramTimelineTableView, at now: Double) {
            guard now >= next else { return }
            next = now + 0.100
            edits += timeline.sampleVisibleReplyWidths()
        }

        func finish(_ timeline: TelegramTimelineTableView) {
            if edits > 0 { _ = timeline.sampleVisibleReplyWidths(restore: true) }
        }
    }
    #else
    private static let attributesLayout = false
    private static let loadedReply = false
    private static let comparesReplyWidth = false
    #endif

    private func stats(_ samples: [Double]) -> String {
        guard !samples.isEmpty else { return "-" }
        let sorted = samples.sorted()
        return [0.5, 0.95, 0.99].map { String(format: "%.2f", sorted[Int(ceil(Double(sorted.count) * $0)) - 1]) }
            .joined(separator: "/")
    }

    #if CORPTIE_RESIZE_PROFILE
    // Run in an offline Release test process with -Xswiftc -DCORPTIE_RESIZE_PROFILE.
    // Aggregate real updates with the same production throttle in both arms.
    private var profiling: ResizeSamples?

    func testLiveResizeStageCosts() throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["CORPTIE_RESIZE_BENCHMARK"] == "1")
        _ = NSApplication.shared
        guard CorptieAppEnvironment.isDevelopment, CorptieAppEnvironment.backendPort == 1 else {
            return XCTFail("Requires an offline development process")
        }
        defer { profiling = nil }
        let names = ProcessInfo.processInfo.environment["CORPTIE_RESIZE_STAGES"]?.split(separator: ",").map(String.init)
        let scenarios = [Scenario.longReply, .markdown, .tenMessages, .history].filter { names?.contains($0.rawValue) ?? true }
        XCTAssertFalse(scenarios.isEmpty)
        for scenario in scenarios {
            let expectsImages = scenario == .longReply || scenario == .markdown
            // Pair the previous app-level fitting pass with the measured-row path.
            // Short rows never install an image, so only run that comparison once.
            var groups = [ResizeSamples(direct: false, preview: false), ResizeSamples(direct: true, preview: false)]
            if scenario == .history {
                // Same messages, drag, throttle and release. Include the previous
                // measured-row implementation to isolate the cost of this change.
                groups.insert(ResizeSamples(direct: true, preview: false, limitWork: false), at: 1)
            }
            if expectsImages {
                groups += [ResizeSamples(direct: true, preview: true), ResizeSamples(direct: false, preview: true)]
            }
            for round in 0..<8 {
                let split = round % groups.count
                let order = Array(groups[split...]) + Array(groups.prefix(split))
                for group in order + Array(order.reversed()) {
                    profiling = group
                    try autoreleasepool {
                        try measureTimeline(scenario, liveResize: true, mode: group.preview ? .preview : .geometry)
                    }
                }
                if groups.allSatisfy({ $0.updates.count >= 120 }) { break }
            }
            for group in groups {
                let usePreview = group.preview
                let previous = group.direct && !group.limitWork
                group.report(scenario.rawValue + (previous ? "Previous" : ""), preview: usePreview)
                if scenario == .history {
                    if group.limitWork { XCTAssertGreaterThan(group.skippedFrames, 0) }
                    else { XCTAssertEqual(group.skippedFrames, 0) }
                }
                if group.direct && usePreview {
                    // A staged height change needs native fitting. Verify that width-only
                    // results still use the measured path and every live band was installed.
                    XCTAssertGreaterThan(group.widthOnlyRows, 0)
                    XCTAssertEqual(group.installs.count, group.raster.count)
                } else if group.direct {
                    XCTAssertGreaterThan(group.directRows, 0, "The measured-row path must be exercised")
                } else {
                    XCTAssertEqual(group.directRows, 0)
                    XCTAssertEqual(group.widthOnlyRows, 0)
                }
                XCTAssertGreaterThanOrEqual(group.updates.count, 100)
                XCTAssertEqual(group.steps.count, group.releaseWall.count * Self.dragSteps)
                XCTAssertEqual(group.prepared.count, group.layout.count + group.releaseBatches)
                XCTAssertEqual(group.installs.isEmpty, !(usePreview && expectsImages))
                XCTAssertEqual(group.raster.isEmpty, !(usePreview && expectsImages))
            }
        }
    }

    @MainActor
    fileprivate final class ResizeSamples {
        struct Update {
            var cards = 0.0, rows = 0.0, subtree = 0.0, viewport = 0.0, cpu = 0.0
        }

        struct Step {
            let cpu: Double, flush: Double, sync: Double, commits: Int, commitCPU: Double
        }

        let direct: Bool
        let preview: Bool
        private(set) var directRows = 0, widthOnlyRows = 0
        private var probes = 0, notifications = 0, preflights = 0
        private var nativeHandoffs: [Double] = []

        let limitWork: Bool
        private(set) var skippedFrames = 0
        private var mainMS = 0.0
        private var mainStart: UInt64 = 0

        init(direct: Bool, preview: Bool, limitWork: Bool = true) {
            self.direct = direct
            self.preview = preview
            self.limitWork = direct && limitWork
        }

        private var pending = Update()
        private var releasing = false
        private var firstUpdate = 0
        private var slowestByDrag: [Double] = []
        private var firstBatch = 0
        private var landed = 0
        private var started = 0.0
        private var processMS = 0.0, elapsed = 0.0
        private var scale: CGFloat = 0
        private var dropped = 0
        private var releaseCommits = 0
        private(set) var releaseBatches = 0
        private(set) var updates: [Update] = [], steps: [Step] = []
        private(set) var prepared: [Double] = [], layout: [Double] = [], raster: [Double] = []
        private(set) var installs: [Double] = [], releaseWall: [Double] = []
        private(set) var dispatches: [Double] = [], roundTrip: [Double] = []
        private var releaseCPU: [Double] = [], releaseWait: [Double] = []
        private var liveWidth: [Double] = [], finalWidth: [Double] = [], teardown: [Double] = []
        var finalNativeWidthChanges: Int { finalWidth.count }
        private var releaseStart = 0.0
        private var waitingForBatch = false

        func begin(_ window: TestWindow, timeline: TelegramTimelineTableView) throws {
            let measure = try XCTUnwrap(timeline.resizeMeasurer)
            releasing = false
            firstBatch = prepared.count
            firstUpdate = updates.count
            scale = window.backingScaleFactor
            window.recording = self
            XCTAssertEqual(timeline.useMeasuredRowChanges, direct)
            XCTAssertEqual(timeline.limitResizeWork, limitWork)
            timeline.resizeMeasurer = { [self] worker, requests, preview in
                let start = CACurrentMediaTime()
                if !releasing { dispatches.append(start) }
                if waitingForBatch {
                    releaseWait.append((start - releaseStart) * 1000)
                    waitingForBatch = false
                }
                let result = await measure(worker, requests, preview)
                let wall = (CACurrentMediaTime() - start) * 1000
                if let result {
                    if releasing {
                        releaseBatches += 1
                    } else {
                        roundTrip.append(wall)
                        layout.append(Double(result.layoutCPU) / 1e6)
                        if preview != nil { raster.append(Double(result.renderCPU) / 1e6) }
                    }
                }
                return result
            }
            started = CACurrentMediaTime()
            mainStart = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)
        }

        func record(_ phase: TimelineResizeTimer.Phase, _ ms: Double) {
            switch phase {
            case .preparation: prepared.append(ms)
            case .cards: pending.cards = ms
            case .rows(let direct, let widthOnly, let fitting, let notified):
                pending.rows = ms
                if !releasing {
                    directRows += direct
                    widthOnlyRows += widthOnly
                    probes += fitting
                    if notified > 0 { notifications += 1 }
                }
            case .subtree:
                pending.subtree = ms
                if !releasing { preflights += 1 }
            case .viewport: pending.viewport = ms
            case .commit(let applied):
                pending.cpu = ms
                if !applied { dropped += 1 }
                else if releasing { releaseCommits += 1 }
                else { updates.append(pending) }
                pending = Update()
            case .layerInstall: installs.append(ms)
            case .nativeWidth:
                if releasing { finalWidth.append(ms) } else { liveWidth.append(ms) }
            case .handoff: teardown.append(ms)
            case .nativeHandoff: nativeHandoffs.append(ms)
            }
        }

        func step(cpu: Double, flush: Double, sync: Double) {
            let applied = updates[(firstUpdate + landed)...]
            steps.append(Step(cpu: cpu, flush: flush, sync: sync, commits: applied.count,
                              commitCPU: applied.reduce(0) { $0 + $1.cpu }))
            landed += applied.count
        }

        func release(at time: Double) {
            releasing = true
            waitingForBatch = true
            releaseStart = time
        }

        func end(wallMS: Double, cpuMS: Double, process: Double, batches: Int, liveCommits: Int, skipped: Int) {
            mainMS += Double(clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID) - mainStart) / 1e6
            skippedFrames += skipped
            elapsed += CACurrentMediaTime() - started
            processMS += process
            waitingForBatch = false
            releaseWall.append(wallMS)
            releaseCPU.append(cpuMS)
            XCTAssertEqual(prepared.count - firstBatch, batches)
            XCTAssertEqual(landed, liveCommits)
            XCTAssertEqual(updates.count - firstUpdate, liveCommits)
            landed = 0
            if let worst = updates[firstUpdate...].map(\.cpu).max() { slowestByDrag.append(worst) }
        }

        func report(_ name: String, preview: Bool) {
            func ms(_ n: Double) -> String { String(format: "%.3f", n) }
            func stats(_ values: [Double]) -> String {
                guard !values.isEmpty else { return "-" }
                let sorted = values.sorted()
                func rank(_ q: Double) -> String { ms(sorted[Int(ceil(Double(sorted.count) * q)) - 1]) }
                return "\(values.count):\(rank(0.5))/\(values.count >= 100 ? rank(0.95) : "-")/\(rank(1))"
            }
            let stepCPU = steps.map(\.cpu).sorted()
            if stepCPU.count >= 100 {
                let p99 = stepCPU[Int(ceil(Double(stepCPU.count) * 0.99)) - 1]
                print("RESIZE-TAIL \(name) preview=\(preview) direct=\(direct) mainCPU_p99_ms=\(ms(p99))")
            }
            let changed = steps.filter { $0.commits > 0 }
            let idle = steps.filter { $0.commits == 0 }
            let slow = steps.sorted { $0.cpu > $1.cpu }.prefix(Int(ceil(Double(steps.count) * 0.05)))
            let tailCPU = max(0.001, slow.reduce(0.0) { $0 + $1.cpu })
            let tailUpdates = updates.sorted { $0.cpu > $1.cpu }.prefix(Int(ceil(Double(updates.count) * 0.05)))
            let tailRows = tailUpdates.reduce(0.0) { $0 + $1.rows } / max(0.001, tailUpdates.reduce(0.0) { $0 + $1.cpu })
            // Stages can nest. The explicit CATransaction.flush call is timed
            // separately from layer installation. Neither measures presentation.
            print("RESIZE-ROWS \(name) preview=\(preview) direct=\(direct) "
                + "directRows=\(directRows) widthOnlyRows=\(widthOnlyRows) probes=\(probes) "
                + "preflights=\(preflights) notifications=\(notifications) "
                + "skippedLaneFrames=\(skippedFrames)")
            print("RESIZE-STAGES \(name) preview=\(preview) direct=\(direct) scale=\(scale) n:p50/p95/max_ms "
                + "plan=\(stats(prepared)) text=\(stats(layout)) raster=\(stats(raster)) workerWall=\(stats(roundTrip)) "
                + "commit=\(stats(updates.map(\.cpu))) cards=\(stats(updates.map(\.cards))) "
                + "rows=\(stats(updates.map(\.rows))) subtree=\(stats(updates.map(\.subtree))) "
                + "viewport=\(stats(updates.map(\.viewport))) tailRowsPct=\(ms(100 * tailRows)) "
                + "dragWorst=\(stats(slowestByDrag)) "
                + "layer=\(stats(installs)) nativeWidth=\(stats(liveWidth)) dropped=\(dropped)")
            print("RESIZE-STEPS \(name) preview=\(preview) direct=\(direct) all=\(stats(steps.map(\.cpu))) "
                + "updated=\(stats(changed.map(\.cpu))) unchanged=\(stats(idle.map(\.cpu))) "
                + "sync=\(stats(steps.map(\.sync))) flush=\(stats(steps.map(\.flush))) "
                + "outsideCommit=\(stats(changed.map { $0.cpu - $0.commitCPU })) "
                + "tailUpdated=\(slow.filter { $0.commits > 0 }.count)/\(slow.count) "
                + "tailCommitPct=\(ms(100 * slow.reduce(0.0) { $0 + $1.commitCPU } / tailCPU)) "
                + "tailSyncPct=\(ms(100 * slow.reduce(0.0) { $0 + $1.sync } / tailCPU)) "
                + "mainMSperDrag=\(ms(mainMS / Double(releaseWall.count))) "
                + "processMSperDrag=\(ms(processMS / Double(releaseWall.count))) "
                + "processMSperSec=\(ms(processMS / elapsed))")
            print("RESIZE-RELEASE \(name) preview=\(preview) direct=\(direct) cpu=\(stats(releaseCPU)) wall=\(stats(releaseWall)) "
                + "toNextBatchWall=\(stats(releaseWait)) commits=\(releaseCommits) "
                + "handoff=\(stats(nativeHandoffs)) teardown=\(stats(teardown)) nativeWidth=\(stats(finalWidth))")
        }
    }
    #endif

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
            // A and B share the same native path on Mac. Keep background
            // measurement enabled in both arms of the compositor comparison.
            let paired = mode == "1" && [Scenario.longReply, .longUser, .markdown, .history, .shortCards,
                .largeTable, .tenMessages].contains(scenario)
            let variants: [ConversationTextMeasurement.ResizeMode] = paired
                ? (index < scenarios.count ? [.geometry, .preview] : [.preview, .geometry]) : [.geometry]
            for variant in variants {
                try autoreleasepool { try measureTimeline(scenario, liveResize: mode == "1", mode: variant) }
            }
        }
    }

    private func messages(_ scenario: Scenario, paragraphSeparator: String = "\n\n") -> [AppKitChatTimelineRow] {
        func message(_ text: String, id: Int = 0, user: Bool = false) -> AppKitChatTimelineRow {
            AppKitChatTimelineRow(id: "message-\(id)", contentRevision: 1,
                nativeText: text, copyText: text, nativeStyle: user ? .user : .agent,
                title: "", metadata: "", expandableTurnId: nil, isExpanded: false, showsHeader: false)
        }
        let sentence = "调整窗口宽度时，正文会自动换行。The next sentence wraps across lines. "
        let paragraph = String(repeating: sentence, count: 5)
        let prose = Array(repeating: paragraph, count: 16).joined(separator: paragraphSeparator)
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

    private func mountReply(mode: ConversationTextMeasurement.ResizeMode = .geometry,
                            rows: [AppKitChatTimelineRow]? = nil, onHistory: @escaping () -> Void = {},
                            onAction: @escaping (AppKitChatTimelineRow.Action) -> Void = { _ in }) throws
        -> (TestWindow, NSView, TelegramTimelineTableView) {
        _ = NSApplication.shared
        let page = AppKitChatTimelineView(sessionID: "same-session", rows: rows ?? messages(.longReply),
            scrollToBottomRevision: 0, contentRevision: 1, followsLatest: .constant(true),
            onToggleExpansion: { _ in }, onAction: onAction, onNearTop: onHistory,
            hasMoreHistory: true, onUnderfilledHistory: onHistory, centersReadingLane: true)
        let host = NSHostingView(rootView: TelegramTimeline(input: page, resizeMode: mode)
            .environment(\.conversationSkin, .codexFlat))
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

    func testPlanRevisionPreservesReaderAndJumpChecksSettledTranscriptHeight() throws {
        _ = NSApplication.shared
        var rows = Array(messages(.shortCards).prefix(36))
        var requests = 0
        let position = AppKitChatTimelinePosition(rowID: rows[15].id, offset: 0, absoluteScrollY: 0, followsLatest: false)
        func view(_ revision: UInt64, jump: Int) -> some View {
            let page = AppKitChatTimelineView(sessionID: "long-turn", rows: rows,
                scrollToBottomRevision: jump, contentRevision: revision, followsLatest: .constant(jump > 0),
                onToggleExpansion: { _ in }, hasMoreHistory: true, onUnderfilledHistory: { requests += 1 },
                initialPosition: position, topClearance: 48, bottomClearance: 96, centersReadingLane: true)
            return TelegramTimeline(input: page, resizeMode: .geometry).environment(\.conversationSkin, .codexFlat)
        }
        func plan(_ revision: Int) throws -> ConversationExecutionPlan {
            let data = Data(#"{"schemaVersion":1,"planId":"plan","revision":\#(revision),"lifecycle":"active","updatedAt":"now","steps":[{"stepId":"one","ordinal":0,"text":"Step","status":"pending"}]}"#.utf8)
            return try JSONDecoder().decode(ConversationExecutionPlan.self, from: data)
        }
        rows[32].executionPlan = try plan(1)
        let host = NSHostingView(rootView: view(1, jump: 0))
        host.sizingOptions = []
        let window = makeWindow(host: host, width: 740)
        defer { window.orderOut(nil); window.contentView = nil; window.close() }
        let timeline = try XCTUnwrap(descendants(host).compactMap { $0 as? TelegramTimelineTableView }.first)
        let table = try XCTUnwrap(timeline.documentView as? NSTableView)
        XCTAssertEqual(table.numberOfRows, rows.count + 1)
        guard table.numberOfRows == rows.count + 1 else { return }
        XCTAssertFalse(timeline.isAtBottom)
        let anchor = rows.count - 15
        let offset = table.rect(ofRow: anchor).maxY - timeline.clipView.bounds.maxY
        let index = rows.count - 32
        let previous = timeline.item(at: index)
        rows[32].executionPlan = try plan(2)
        rows[32].contentRevision += 1
        host.rootView = view(2, jump: 0)
        waitForResizeEvent { timeline.item(at: index) !== previous }
        XCTAssertEqual(timeline.item(at: index).stableId, previous.stableId)
        XCTAssertEqual(table.rect(ofRow: anchor).maxY - timeline.clipView.bounds.maxY, offset, accuracy: 1)
        XCTAssertEqual(requests, 0)

        rows = messages(.shortReply)
        host.rootView = view(3, jump: 1)
        waitForResizeEvent { requests > 0 }
        XCTAssertEqual(table.numberOfRows, 2)
        XCTAssertTrue(timeline.isAtBottom)
        XCTAssertEqual(requests, 1)
        rows = Array(messages(.shortCards).prefix(36))
        host.rootView = view(4, jump: 1)
        waitForResizeEvent { table.numberOfRows == 37 }
        window.layoutIfNeeded()
        RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.02))
        XCTAssertTrue(timeline.isAtBottom)
        XCTAssertEqual(requests, 1, "A filled viewport must stop requesting history")
    }

    func testViewportOnlyResizeDefersScrollPublicationButKeepsRealScrolling() throws {
        let (window, _, timeline) = try mountReply()
        defer { window.orderOut(nil); window.contentView = nil; window.close() }
        let row = try XCTUnwrap(timeline.viewNecessary(at: 1))
        XCTAssertFalse(type(of: row).observesAnimatableContent)
        let original = timeline.scrollDidUpdate
        var reports = 0
        timeline.scrollDidUpdate = { position in
            reports += 1
            original?(position)
        }
        func publishBoundsChange() {
            NotificationCenter.default.post(name: NSView.boundsDidChangeNotification, object: timeline.clipView)
        }
        publishBoundsChange()
        waitForResizeEvent { reports > 0 }
        reports = 0
        window.dragging = true
        let origin = timeline.clipView.bounds.origin
        for height: CGFloat in [610, 580, 560] {
            window.setContentSize(NSSize(width: 740, height: height))
            window.layoutIfNeeded()
            // Changing a synthetic window's frame alone need not post the
            // clip notification. Exercise the same observer in either case.
            publishBoundsChange()
            finishPendingResize(timeline, in: window)
            XCTAssertEqual(timeline.clipView.bounds.origin, origin)
            XCTAssertEqual(reports, 0)
        }
        window.dragging = false
        NotificationCenter.default.post(name: NSWindow.didEndLiveResizeNotification, object: window)
        waitForResizeEvent { reports > 0 }
        XCTAssertEqual(reports, 1)

        window.dragging = true
        timeline.clipView.scroll(to: NSPoint(x: 0, y: 55))
        timeline.reflectScrolledClipView(timeline.clipView)
        publishBoundsChange()
        waitForResizeEvent { reports > 1 }
        XCTAssertFalse(timeline.isAtBottom)
        window.dragging = false
    }

    func testPreviewDoesNotResizeHiddenTextOrRepeatLayout() throws {
        var requests = 0
        var actions = 0
        let (window, root, timeline) = try mountReply(mode: .preview,
            onHistory: { requests += 1 }, onAction: { _ in actions += 1 })
        defer { window.orderOut(nil); window.contentView = nil; window.close() }
        let host = try XCTUnwrap(descendants(root).compactMap { $0 as? ProseResizeHost }.first)
        let native = host.textView
        let initialRequests = requests
        let oldFrame = native.frame
        let oldContainer = native.textContainer?.containerSize
        window.dragging = true
        for width: CGFloat in [620, 550, 487, 445] {
            window.setContentSize(NSSize(width: width, height: 640))
            finishPendingResize(timeline, in: window)
            if width == 620 { XCTAssertEqual(timeline.previewCommits, 1) }
            let band = try XCTUnwrap(host.displayed,
                "width \(width), host \(host.bounds), native \(native.frame), installs \(timeline.previewCommits)")
            XCTAssertEqual(band.size.width, host.bounds.width, accuracy: 0.5)
            XCTAssertEqual(band.size.height, host.bounds.height, accuracy: 0.5)
            XCTAssertEqual(native.frame, oldFrame)
            XCTAssertEqual(native.textContainer?.containerSize, oldContainer)
            XCTAssertEqual(native.alphaValue, 0)
            XCTAssertTrue(timeline.isAtBottom)
        }
        let batches = timeline.measuredBatches
        window.dragging = false
        NotificationCenter.default.post(name: NSWindow.didEndLiveResizeNotification, object: window)
        finishPendingResize(timeline, in: window)
        XCTAssertFalse(host.isPresenting)
        XCTAssertTrue(native === host.textView)
        XCTAssertEqual(native.frame, host.bounds)
        XCTAssertEqual(native.alphaValue, 1)
        XCTAssertEqual(timeline.measuredBatches, batches)
        XCTAssertEqual(requests, initialRequests)
        XCTAssertEqual(actions, 0)
    }

    func testPreviewYieldsToSelectionLinkAndMenu() throws {
        let (window, root, timeline) = try mountReply(mode: .preview)
        defer { window.orderOut(nil); window.contentView = nil; window.close() }
        let host = try XCTUnwrap(descendants(root).compactMap { $0 as? ProseResizeHost }.first)
        window.dragging = true
        for width: CGFloat in [600, 505] {
            window.setContentSize(NSSize(width: width, height: 640))
            finishPendingResize(timeline, in: window)
        }
        XCTAssertTrue(host.isPresenting)
        let text = host.textView
        host.yieldToInput()
        XCTAssertFalse(host.isPresenting)
        XCTAssertEqual(text.frame, host.bounds)
        let selected = NSRange(location: 0, length: 3)
        text.setSelectedRange(selected)
        let hits = timeline.previewCommits
        window.setContentSize(NSSize(width: 410, height: 640))
        finishPendingResize(timeline, in: window)
        XCTAssertEqual(text.selectedRange(), selected)
        XCTAssertTrue(text.usesNativeTextMenu)
        XCTAssertEqual(hits, timeline.previewCommits)
        var links = 0
        text.linkHandler = { _, _ in links += 1; return true }
        let url = try XCTUnwrap(URL(string: "https://example.invalid/resize"))
        XCTAssertTrue(text.textView(text, clickedOnLink: url, at: 0))
        XCTAssertEqual(links, 1)
        window.dragging = false
    }

    func testPreviewPreservesReaderAndRejectsStaleContent() throws {
        let (window, root, timeline) = try mountReply(mode: .preview)
        defer { window.orderOut(nil); window.contentView = nil; window.close() }
        let list = try XCTUnwrap(timeline.documentView as? NSTableView)
        let host = try XCTUnwrap(descendants(root).compactMap { $0 as? ProseResizeHost }.first)
        let clip = timeline.clipView
        let origin = list.rect(ofRow: 1).maxY - clip.bounds.height - 390
        clip.scroll(to: NSPoint(x: 0, y: origin))
        timeline.reflectScrolledClipView(clip)
        finishPendingResize(timeline, in: window)
        XCTAssertFalse(timeline.isAtBottom)
        window.dragging = true
        for width: CGFloat in [591, 513] {
            window.setContentSize(NSSize(width: width, height: 640))
            finishPendingResize(timeline, in: window)
        }
        let band = try XCTUnwrap(host.displayed)
        let character = try XCTUnwrap(band.character)
        let line = try XCTUnwrap(band.lineTop)
        let offset = host.convert(NSPoint(x: 0, y: line), to: list).y - clip.bounds.maxY
        window.setContentSize(NSSize(width: 456, height: 640))
        finishPendingResize(timeline, in: window)
        let next = try XCTUnwrap(host.displayed)
        let nextLine = try XCTUnwrap(next.lineTop)
        XCTAssertEqual(character, next.character)
        XCTAssertEqual(host.convert(NSPoint(x: 0, y: nextLine), to: list).y - clip.bounds.maxY, offset, accuracy: 1)
        let commits = timeline.previewCommits
        var release: CheckedContinuation<Void, Never>?
        defer { release?.resume() }
        timeline.resizeMeasurer = { worker, requests, preview in
            let result = await worker.layoutBatch(requests, preview: preview)
            if preview != nil { await withCheckedContinuation { release = $0 } }
            return result
        }
        window.setContentSize(NSSize(width: 415, height: 640))
        window.layoutIfNeeded()
        waitForResizeEvent { release != nil }
        timeline.cancelResize()
        release?.resume()
        release = nil
        window.dragging = false
        finishPendingResize(timeline, in: window)
        XCTAssertEqual(commits, timeline.previewCommits)
        XCTAssertFalse(host.isPresenting)
        XCTAssertEqual(host.textView.alphaValue, 1)
    }

    func testPreviewSettlesWithNoPendingWidthAndInFlightWork() throws {
        let (window, root, timeline) = try mountReply(mode: .preview)
        defer { window.orderOut(nil); window.contentView = nil; window.close() }
        let host = try XCTUnwrap(descendants(root).compactMap { $0 as? ProseResizeHost }.first)
        window.dragging = true
        window.setContentSize(NSSize(width: 605, height: 640))
        finishPendingResize(timeline, in: window)
        XCTAssertEqual(timeline.previewCommits, 1)
        var release: CheckedContinuation<Void, Never>?
        defer { release?.resume() }
        timeline.resizeMeasurer = { worker, requests, preview in
            let result = await worker.layoutBatch(requests, preview: preview)
            if preview != nil { await withCheckedContinuation { release = $0 } }
            return result
        }
        window.setContentSize(NSSize(width: 505, height: 640))
        window.layoutIfNeeded()
        waitForResizeEvent { release != nil }
        window.dragging = false
        NotificationCenter.default.post(name: NSWindow.didEndLiveResizeNotification, object: window)
        release?.resume()
        release = nil
        finishPendingResize(timeline, in: window)
        XCTAssertEqual(timeline.previewCommits, 1, "The in-flight band must not install after release")
        XCTAssertFalse(host.isPresenting)
        XCTAssertEqual(host.textView.frame, host.bounds)
        XCTAssertTrue(timeline.isAtBottom)
    }

    #if CORPTIE_RESIZE_PROFILE
    func testReleaseAppliesOnlyFinalNativeWidth() throws {
        let (window, root, timeline) = try mountReply(mode: .preview)
        defer { window.orderOut(nil); window.contentView = nil; window.close() }
        let host = try XCTUnwrap(descendants(root).compactMap { $0 as? ProseResizeHost }.first)
        window.dragging = true
        for width: CGFloat in [635, 528, 462] {
            window.setContentSize(.init(width: width, height: 640))
            finishPendingResize(timeline, in: window)
        }
        XCTAssertTrue(host.isPresenting)
        let samples = ResizeSamples(direct: true, preview: true)
        samples.release(at: CACurrentMediaTime())
        window.recording = samples
        window.dragging = false
        NotificationCenter.default.post(name: NSWindow.didEndLiveResizeNotification, object: window)
        finishPendingResize(timeline, in: window)
        window.recording = nil
        XCTAssertEqual(samples.finalNativeWidthChanges, 1)
        XCTAssertEqual(host.textView.frame, host.bounds)
        XCTAssertFalse(host.isPresenting)
    }

    func testMeasuredDeltaSkipsPreflightAndMatchesSDKHeight() throws {
        let (window, root, timeline) = try mountReply()
        defer { window.orderOut(nil); window.contentView = nil; window.close() }
        let list = try XCTUnwrap(timeline.documentView as? NSTableView)
        let cell = try XCTUnwrap(descendants(root).compactMap { $0 as? AppKitSharedMessageTextCell }.first)
        window.dragging = true
        for width: CGFloat in [631, 502, 412, 615] {
            let before = (timeline.resizePreflights, timeline.resizeProbes, timeline.directHeightChanges,
                          timeline.resizeNotifications)
            window.setContentSize(.init(width: width, height: 640))
            finishPendingResize(timeline, in: window)
            // The initial width has only a native sizing result. It should be
            // just as reusable as a subsequent installed worker measurement.
            XCTAssertEqual(timeline.resizePreflights, before.0)
            XCTAssertEqual(timeline.resizeProbes, before.1)
            XCTAssertEqual(timeline.directHeightChanges, before.2 + 1)
            XCTAssertEqual(timeline.resizeNotifications, before.3 + 1)
            let actual = list.rect(ofRow: 1).height
            // Independent SDK reference after submission, outside of the timed benchmark.
            XCTAssertEqual(actual, ceil(cell.fittingSize.height), accuracy: 1)
            XCTAssertTrue(timeline.isAtBottom)
        }
    }

    func testOffscreenResizeUsesLatestLaneWhenRetainedRowScrollsBack() throws {
        try checkRetainedRow(whileDragging: true)
        try checkRetainedRow(whileDragging: false)
    }

    private func checkRetainedRow(whileDragging: Bool) throws {
        _ = NSApplication.shared
        let rows = messages(.history)
        let host = timelineHost(.history, rows: rows)
        let window = makeWindow(host: host, width: 740)
        defer { window.orderOut(nil); window.contentView = nil; window.close() }
        let timeline = try XCTUnwrap(descendants(host).compactMap { $0 as? TelegramTimelineTableView }.first)
        let table = try XCTUnwrap(timeline.documentView as? NSTableView)
        timeline.clipView.scroll(to: .zero)
        timeline.reflectScrolledClipView(timeline.clipView)
        finishPendingResize(timeline, in: window)
        window.dragging = true
        let restore = !table.inLiveResize ? try simulateTableDrag(table) : nil
        table.viewWillStartLiveResize()
        func resize(_ width: CGFloat) {
            window.setContentSize(.init(width: width, height: 640))
            finishPendingResize(timeline, in: window)
        }
        func renderer(_ index: Int) -> AppKitSharedMessageTextCell? {
            guard let cell = table.view(atColumn: 0, row: index, makeIfNecessary: false) else { return nil }
            return cell.subviews.compactMap { $0 as? AppKitSharedMessageTextCell }.first
        }
        func endDrag() {
            window.dragging = false
            restore?()
            table.viewDidEndLiveResize()
            NotificationCenter.default.post(name: NSWindow.didEndLiveResizeNotification, object: window)
            finishPendingResize(timeline, in: window)
        }
        defer { if window.dragging { endDrag() } }
        resize(630)
        let band = table.rows(in: timeline.clipView.bounds.insetBy(dx: 0, dy: -32))
        guard band.location != NSNotFound, NSMaxRange(band) + 1 < table.numberOfRows else {
            return XCTFail("Expected a small viewport at the latest edge of the restored history")
        }
        let start = NSMaxRange(band) + 1
        let index = try XCTUnwrap((start..<min(start + 8, table.numberOfRows)).first { renderer($0) != nil })
        let retained = try XCTUnwrap(renderer(index))
        let initial = try XCTUnwrap(retained.measuredWidth)
        let updates = retained.widthLayoutUpdateCount
        let skipped = timeline.skippedLaneFrames
        resize(441)
        resize(551)
        if !whileDragging { endDrag() }
        XCTAssertGreaterThan(timeline.skippedLaneFrames, skipped)
        XCTAssertEqual(retained.measuredWidth, initial)
        XCTAssertEqual(retained.widthLayoutUpdateCount, updates)

        // Like explicit navigation, release the bottom anchor before scrolling.
        timeline.forgetReadingPosition()
        table.scrollRowToVisible(index)
        finishPendingResize(timeline, in: window)
        XCTAssertTrue(table.rows(in: table.visibleRect).contains(index))
        XCTAssertTrue(renderer(index) === retained)
        let lane = conversationReadingLane(viewportWidth: table.tableColumns[0].width, centers: true)
        let extra = rows[rows.count - index].nativeStyle == .agent ? ReplyLeadingLayout.contentLeading : 0
        XCTAssertEqual(try XCTUnwrap(retained.measuredWidth), lane.width + extra, accuracy: 0.5,
                       "live=\(whileDragging) row=\(index) frame=\(retained.superview?.frame.width ?? 0) visible=\(table.visibleRect)")
        XCTAssertEqual(retained.widthLayoutUpdateCount, updates + 1, "live=\(whileDragging) row=\(index)")
        XCTAssertEqual(table.rect(ofRow: index).height, ceil(retained.fittingSize.height), accuracy: 1)
    }

    func testMixedRowsMergeInvalidationsOnce() throws {
        var rows = messages(.tenMessages)
        rows[rows.count - 1].memoryMarkers = [.init(itemID: "note", count: 1)]
        let (window, _, timeline) = try mountReply(rows: rows)
        defer { window.orderOut(nil); window.contentView = nil; window.close() }
        window.dragging = true
        window.setContentSize(.init(width: 675, height: 640))
        finishPendingResize(timeline, in: window)
        let before = (timeline.resizePreflights, timeline.resizeProbes, timeline.directHeightChanges,
                      timeline.resizeNotifications)
        window.setContentSize(.init(width: 365, height: 640))
        finishPendingResize(timeline, in: window)
        XCTAssertGreaterThan(timeline.directHeightChanges, before.2)
        XCTAssertGreaterThan(timeline.resizeProbes, before.1)
        XCTAssertEqual(timeline.resizePreflights, before.0 + 1)
        XCTAssertEqual(timeline.resizeNotifications, before.3 + 1)
    }
    #endif

    func testResizeKeepsMixedHistoryAnchorAndGaps() throws {
        _ = NSApplication.shared
        let rows = messages(.history)
        // The normal first-open path prepends history on display-link ticks.
        // Use the benchmark's restored history, then move to the latest edge.
        let host = timelineHost(.history, rows: rows)
        let window = makeWindow(host: host, width: 740)
        defer { window.orderOut(nil); window.contentView = nil; window.close() }
        let timeline = try XCTUnwrap(descendants(host).compactMap { $0 as? TelegramTimelineTableView }.first)
        let table = try XCTUnwrap(timeline.documentView as? NSTableView)
        timeline.clipView.scroll(to: .zero)
        timeline.reflectScrolledClipView(timeline.clipView)
        finishPendingResize(timeline, in: window)
        XCTAssertEqual(table.numberOfRows, rows.count + 1)
        XCTAssertTrue(timeline.isAtBottom)
        window.dragging = true
        let restoreDrag = !table.inLiveResize ? try simulateTableDrag(table) : nil
        table.viewWillStartLiveResize()
        defer {
            window.dragging = false
            restoreDrag?()
            table.viewDidEndLiveResize()
        }
        XCTAssertTrue(table.inLiveResize)
        for width: CGFloat in [585, 396, 680] {
            #if CORPTIE_RESIZE_PROFILE
            let passes = timeline.resizePreflights
            let invalidations = timeline.heightInvalidations
            let previous = table.rows(in: timeline.clipView.bounds)
            guard previous.location != NSNotFound, previous.length > 1 else { return XCTFail("No rows at latest edge") }
            let heights = (previous.location..<NSMaxRange(previous)).map { table.rect(ofRow: $0).height }
            #endif
            window.setContentSize(.init(width: width, height: 640))
            finishPendingResize(timeline, in: window)
            #if CORPTIE_RESIZE_PROFILE
            XCTAssertEqual(timeline.resizePreflights, passes, "Plain rows should not pre-layout the entire table")
            #endif
            XCTAssertTrue(timeline.isAtBottom,
                "width \(width), offset \(timeline.clipView.bounds.minY), commits \(timeline.resizeCommits)")
            XCTAssertEqual(table.numberOfRows, rows.count + 1)
            let visible = table.rows(in: timeline.clipView.bounds)
            guard visible.location != NSNotFound, visible.length > 2 else { return XCTFail("No visible history") }
            XCTAssertLessThan(visible.length, rows.count)
            #if CORPTIE_RESIZE_PROFILE
            // A stale fitting result can appear correct after AppKit catches
            // up. Require the submission itself to include the changed rows.
            let common = NSIntersectionRange(previous, visible)
            let changed = (common.location..<NSMaxRange(common)).filter {
                $0 > 0 && abs(heights[$0 - previous.location] - table.rect(ofRow: $0).height) >= 0.5
            }
            XCTAssertGreaterThanOrEqual(timeline.heightInvalidations - invalidations, changed.count)
            #endif
            for index in max(1, visible.location)..<(NSMaxRange(visible) - 1) {
                let first = table.rect(ofRow: index)
                XCTAssertEqual(first.maxY, table.rect(ofRow: index + 1).minY, accuracy: 0.5)
                if let cell = table.view(atColumn: 0, row: index, makeIfNecessary: false) {
                    XCTAssertEqual(first.height, ceil(cell.fittingSize.height), accuracy: 1)
                }
            }
        }
    }

    func testStaleBaselineCannotSkipFitting() async throws {
        let row = messages(.longReply)[0]
        let cell = AppKitSharedMessageTextCell(identifier: .init("rebound"))
        cell.setContent(row, availableWidth: 660, onToggleExpansion: { _ in })
        var plan: MessageResizePlan?
        var requests: [ConversationTextMeasurement.Request] = []
        XCTAssertTrue(cell.prepareResize(row, width: 424, deferTables: true,
                                         measure: true, plan: &plan, requests: &requests))
        var stale = try XCTUnwrap(plan)
        stale.baseline = CGSize(width: 600, height: 200)
        cell.setContent(row, availableWidth: 660, onToggleExpansion: { _ in })
        XCTAssertEqual(cell.validatedRowEffect([.heightChanged(20)], plan: stale, row: row), .systemFitting)
    }

    func testContinuousWindowResizeRewrapsMountedReplyBeforeMouseUp() throws {
        _ = NSApplication.shared
        // Keep the host at its shipping cadence in the text-only comparison.
        let fasterText = Self.windowProbe == "cadence-200-text-50"
        let timedDrag = Self.comparesCadence || fasterText || Self.comparesReplyWidth
        // Identical short paragraphs change line count at the same few widths.
        // Join the same text for timing so more breaks change the total height.
        let rows = messages(.longReply, paragraphSeparator: timedDrag ? "" : "\n\n")
        let page = AppKitChatTimelineView(sessionID: "resize-sample", rows: rows,
            scrollToBottomRevision: 0, contentRevision: 1, followsLatest: .constant(true),
            onToggleExpansion: { _ in }, centersReadingLane: true)
        let region = ConversationRegionStack(accessoryAtTop: true, accessoryHeight: 40) {
            TelegramTimeline(input: page).environment(\.conversationSkin, .codexFlat)
        } accessory: { Color.clear }
        let surface = MainWindowSurfaceContainer(rootView: region, resizeState: MainWindowResizeState())
        #if DEBUG || CORPTIE_RESIZE_PROFILE
        surface.benchmarkFasterConversationResize = Self.windowProbe == "cadence-150"
        #endif
        let window = makeWindow(host: surface, width: 740)
        defer { window.orderOut(nil); window.contentView = nil; window.close() }
        let views = descendants(surface)
        let timeline = try XCTUnwrap(views.compactMap { $0 as? TelegramTimelineTableView }.first)
        let inner = try XCTUnwrap(views.compactMap { $0 as? WindowResizeViewport }.first {
            $0 !== surface && timeline.isDescendant(of: $0)
        })
        finishPendingResize(timeline, in: window)
        let cell = try XCTUnwrap(descendants(timeline).compactMap { $0 as? AppKitSharedMessageTextCell }.first)
        let originalWidth = try XCTUnwrap(cell.measuredWidth)
        let originalHeight = cell.bounds.height
        let commits = timeline.resizeCommits
        window.dragging = true
        // Exercise child-first delivery as well as the benchmark's root-first order.
        inner.viewWillStartLiveResize()
        surface.viewWillStartLiveResize()
        NotificationCenter.default.post(name: NSWindow.willStartLiveResizeNotification, object: window)
        // This fixed prose has no attachments or streaming updates. Require a
        // new text layout AND a height change, not just a timer or lane resize.
        @MainActor final class DragSamples {
            var delivered = 0
            var maxWidthError: CGFloat = 0
            var maxFrameMS = 0.0
            var hostWidthsAtTurns: [CGFloat] = []
            var observations: [(input: Double, time: Double, size: NSSize, layout: Int, height: CGFloat,
                                target: CGFloat, measured: CGFloat?, placed: CGFloat, narrowing: Bool)] = []
        }
        let samples = DragSamples()
        let initialLayout = cell.widthLayoutUpdateCount
        let initialSize = surface.renderedContentSize
        #if CORPTIE_RESIZE_PROFILE
        let costs = timedDrag ? ResizeSamples(direct: timeline.useMeasuredRowChanges,
                                              preview: timeline.allowsProsePreview,
                                              limitWork: timeline.limitResizeWork) : nil
        try costs?.begin(window, timeline: timeline)
        #endif
        if fasterText { timeline.textResizeInterval = .milliseconds(50) }
        var turns: [(narrow: NSSize, wide: NSSize)] = []
        #if CORPTIE_RESIZE_PROFILE
        let dragCPU = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)
        let processCPU = clock_gettime_nsec_np(CLOCK_PROCESS_CPUTIME_ID)
        #endif
        let dragStart = CACurrentMediaTime()
        #if CORPTIE_RESIZE_PROFILE
        let widthProbe = ReplyWidthProbe(start: dragStart)
        #endif
        func drag(from: CGFloat, by delta: CGFloat) throws -> NSSize {
            let start = CACurrentMediaTime()
            samples.delivered = 0
            @MainActor func sendInput(_ index: Int) {
                guard index > samples.delivered else { return }
                samples.delivered = index
                let size = NSSize(width: from + CGFloat(index) * delta, height: 640)
                let now = CACurrentMediaTime()
                if timedDrag {
                    window.setFrame(NSRect(origin: .zero, size: size), display: false)
                    samples.maxFrameMS = max(samples.maxFrameMS, (CACurrentMediaTime() - now) * 1000)
                    #if CORPTIE_RESIZE_PROFILE
                    widthProbe?.resize(timeline, at: now)
                    #endif
                } else {
                    window.setContentSize(size)
                }
                window.layoutIfNeeded()
                samples.maxWidthError = max(samples.maxWidthError, abs(surface.bounds.width - size.width))
                guard timedDrag else { return }
                window.displayIfNeeded()
                CATransaction.flush()
                samples.observations.append((now, CACurrentMediaTime(), surface.renderedContentSize,
                                             cell.widthLayoutUpdateCount, cell.bounds.height, size.width,
                                             cell.measuredWidth, cell.bounds.width, delta < 0))
            }
            if timedDrag {
                // Drive input independently of the host's run-loop timer.
                // A delayed event takes the latest position, never a catch-up burst.
                let end = Date(timeIntervalSinceNow: 28 * 0.020)
                let input = DispatchSource.makeTimerSource(flags: .strict, queue: .main)
                input.schedule(deadline: .now(), repeating: .milliseconds(20))
                input.setEventHandler {
                    MainActor.assumeIsolated {
                        sendInput(min(28, 1 + Int(((CACurrentMediaTime() - start) / 0.020).rounded())))
                    }
                }
                input.activate()
                while Date() < end && RunLoop.main.run(mode: .eventTracking, before: end) {}
                input.cancel()
                sendInput(28)
            } else {
                for step in 1...28 {
                    sendInput(step)
                    let next = Date(timeIntervalSinceNow: 0.020)
                    while Date() < next && RunLoop.main.run(mode: .eventTracking, before: next) {}
                }
            }
            window.layoutIfNeeded()
            if timedDrag { samples.hostWidthsAtTurns.append(surface.renderedContentSize.width) }
            return NSSize(width: try XCTUnwrap(cell.measuredWidth), height: cell.bounds.height)
        }
        let cycles = timedDrag ? 5 : 1
        for _ in 0..<cycles {
            let narrow = try drag(from: 740, by: -10)
            let wide = try drag(from: 460, by: 10)
            turns.append((narrow, wide))
        }
        let dragEnd = CACurrentMediaTime()
        #if CORPTIE_RESIZE_PROFILE
        let liveCPU = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID) - dragCPU
        let liveProcess = clock_gettime_nsec_np(CLOCK_PROCESS_CPUTIME_ID) - processCPU
        // Exclude the final width and late completions after mouse-up.
        costs?.release(at: dragEnd)
        window.recording = nil
        #endif
        let widthLayouts = cell.widthLayoutUpdateCount - initialLayout
        let dragCommits = timeline.resizeCommits - commits
        let stayedMounted = cell.window === window
        #if CORPTIE_RESIZE_PROFILE
        widthProbe?.finish(timeline)
        #endif
        window.setContentSize(NSSize(width: 610, height: 640))
        let release = CACurrentMediaTime()
        window.dragging = false
        inner.viewDidEndLiveResize()
        surface.viewDidEndLiveResize()
        NotificationCenter.default.post(name: NSWindow.didEndLiveResizeNotification, object: window)
        finishPendingResize(timeline, in: window)
        if timedDrag {
            let settle = (CACurrentMediaTime() - release) * 1000
            var lastHeight = originalHeight, lastLayout = initialLayout
            var previousSize = initialSize, previousInput = dragStart
            var maxInputGapMS = 0.0, hostChanges = 0
            var wraps = [Double]()
            var independent = 0, narrowingWraps = 0
            var shrinkError = [Double](), growError = [Double]()
            // The entire 460...740 pt path stays below the reading-width cap.
            // Use the mounted reply's initial gutters, not duplicated layout rules.
            let gutters = initialSize.width - originalWidth
            for sample in samples.observations {
                maxInputGapMS = max(maxInputGapMS, (sample.input - previousInput) * 1000)
                previousInput = sample.input
                let sameHost = sample.size == previousSize
                if !sameHost { hostChanges += 1; previousSize = sample.size }
                if Self.comparesReplyWidth, let measured = sample.measured {
                    let error = Double(abs(measured + gutters - sample.target))
                    if sample.narrowing { shrinkError.append(error) } else { growError.append(error) }
                }
                if sample.layout != lastLayout, sample.height != lastHeight {
                    wraps.append((sample.time - dragStart) * 1000)
                    if sample.narrowing { narrowingWraps += 1 }
                    // Exclude a late async result from the regular host update.
                    if sameHost, let measured = sample.measured, abs(measured - sample.placed) <= 1,
                       measured + gutters < sample.size.width - 1 { independent += 1 }
                    lastHeight = sample.height
                    lastLayout = sample.layout
                }
            }
            let first = try XCTUnwrap(wraps.first)
            let last = try XCTUnwrap(wraps.last)
            let intervals = zip(wraps.dropFirst(), wraps).map { $0 - $1 }
            let longest = max(first, intervals.max() ?? 0, (dragEnd - dragStart) * 1000 - last)
            XCTAssertFalse(intervals.isEmpty)
            let inputs = samples.observations
            let inputGaps = zip(inputs.dropFirst(), inputs).map { ($0.input - $1.input) * 1000 }
            let widths = samples.hostWidthsAtTurns.map { String(Int($0)) }.joined(separator: "/")
            print("REPLY-INPUT \(Self.windowProbe ?? "") p50/p95/p99_ms interval=\(stats(inputGaps)) "
                + "handling=\(stats(inputs.map { ($0.time - $0.input) * 1000 })) hostWidthsAtTurns=\(widths)")
            #if CORPTIE_RESIZE_PROFILE
            if Self.comparesReplyWidth {
                let seconds = dragEnd - dragStart
                XCTAssertLessThan(initialSize.width, WorkbenchStyle.readingWidth)
                XCTAssertEqual(shrinkError.count + growError.count, inputs.count)
                XCTAssertEqual(timeline.textResizeInterval, .milliseconds(100))
                XCTAssertFalse(surface.benchmarkFasterConversationResize)
                if let widthProbe {
                    XCTAssertGreaterThan(widthProbe.edits, 0)
                    XCTAssertGreaterThan(independent, 0, "A narrower reply must rewrap before the host changes")
                } else {
                    XCTAssertEqual(independent, 0)
                }
                print("REPLY-WIDTH \(Self.windowProbe ?? "") edits=\(widthProbe?.edits ?? 0) independent=\(independent) "
                    + "narrow=\(narrowingWraps) widen=\(wraps.count - narrowingWraps) "
                    + "errorPointsP50P95P99 narrowError=\(stats(shrinkError)) widenError=\(stats(growError)) "
                    + "mainMsPerS=\(Int(Double(liveCPU) / 1e6 / seconds)) processMsPerS=\(Int(Double(liveProcess) / 1e6 / seconds))")
            }
            if let costs {
                let starts = costs.dispatches
                let gaps = zip(starts.dropFirst(), starts).map { ($0 - $1) * 1000 }
                let firstStart = try XCTUnwrap(starts.first)
                let minGap = try XCTUnwrap(gaps.min())
                XCTAssertFalse(costs.layout.isEmpty)
                XCTAssertEqual(costs.updates.count, dragCommits)
                print("REPLY-LIVE \(Self.windowProbe ?? "") textFloor=\(timeline.textResizeInterval) "
                    + "started=\(starts.count) returned=\(costs.roundTrip.count) applied=\(costs.updates.count) "
                    + "firstDispatchMs=\(String(format: "%.2f", (firstStart - dragStart) * 1000)) "
                    + "minDispatchGapMs=\(String(format: "%.2f", minGap)) "
                    + "p50/p95/p99_ms dispatchGap=\(stats(gaps)) workerRoundTrip=\(stats(costs.roundTrip)) "
                    + "layoutCPU=\(stats(costs.layout)) previewCPU=\(stats(costs.raster)) "
                    + "prepareCPU=\(stats(costs.prepared)) applyCPU=\(stats(costs.updates.map(\.cpu)))")
            }
            #endif
            print("REPLY-RESIZE \(Self.windowProbe ?? "") dragMs=\(Int((dragEnd - dragStart) * 1000)) "
                + "inputs=\(samples.observations.count) hostChanges=\(hostChanges) "
                + "maxFrameMs=\(Int(samples.maxFrameMS)) maxInputGapMs=\(Int(maxInputGapMS)) "
                + "widthLayouts=\(widthLayouts) wraps=\(wraps.count) "
                + "intervalP50P95P99Ms=\(stats(intervals)) longestGapMs=\(String(format: "%.2f", longest)) "
                + "firstMs=\(String(format: "%.2f", first)) settleMs=\(String(format: "%.2f", settle))")
        }
        // Keep XCTest reporting out of the measured drag, even on failure.
        XCTAssertLessThanOrEqual(samples.maxWidthError, 1)
        for (index, turn) in turns.enumerated() {
            let (narrow, wide) = turn
            XCTAssertLessThan(narrow.width, originalWidth)
            XCTAssertGreaterThan(narrow.height, originalHeight)
            XCTAssertGreaterThan(wide.width, narrow.width, "Turn \(index + 1) \(narrow) → \(wide)")
            XCTAssertLessThan(wide.height, narrow.height, "Turn \(index + 1) \(narrow) → \(wide)")
        }
        XCTAssertGreaterThanOrEqual(dragCommits, 3 * cycles)
        XCTAssertLessThan(dragCommits, 28 * cycles)
        XCTAssertTrue(stayedMounted)
        XCTAssertEqual(timeline.bounds.width, 610, accuracy: 1)
        XCTAssertEqual(try XCTUnwrap(cell.measuredWidth), cell.bounds.width, accuracy: 1)
        XCTAssertTrue(timeline.isAtBottom)
    }

    func testLiveResizeSpacesTextMeasurementsAndAppliesLatestWidthOnRelease() throws {
        let (window, host, timeline) = try mountReply()
        defer { window.orderOut(nil); window.contentView = nil; window.close() }
        let cell = try XCTUnwrap(descendants(host).compactMap { $0 as? AppKitSharedMessageTextCell }.first)
        var starts: [ContinuousClock.Instant] = []
        timeline.resizeMeasurer = { worker, requests, preview in
            starts.append(.now)
            return await worker.layoutBatch(requests, preview: preview)
        }
        func resize(_ width: CGFloat) {
            window.setContentSize(NSSize(width: width, height: 640))
            window.layoutIfNeeded()
            XCTAssertEqual(host.bounds.width, width, accuracy: 1)
        }

        window.dragging = true
        resize(680)
        finishPendingResize(timeline, in: window)
        XCTAssertEqual(starts.count, 1)
        let firstWidth = try XCTUnwrap(cell.measuredWidth)

        // Multiple proposals during the same interval must leave just the
        // newest width. The pending sample must run even without another frame.
        resize(610)
        resize(490)
        resize(550)
        finishPendingResize(timeline, in: window)
        XCTAssertEqual(starts.count, 2)
        let secondWidth = try XCTUnwrap(cell.measuredWidth)
        XCTAssertLessThan(secondWidth, firstWidth)
        XCTAssertEqual(secondWidth, cell.bounds.width, accuracy: 1)

        resize(490)
        resize(640)
        window.dragging = false
        NotificationCenter.default.post(name: NSWindow.didEndLiveResizeNotification, object: window)
        finishPendingResize(timeline, in: window)
        XCTAssertEqual(starts.count, 3)
        if starts.count >= 2 {
            XCTAssertGreaterThanOrEqual(starts[0].duration(to: starts[1]), .milliseconds(100))
        }
        let finalWidth = try XCTUnwrap(cell.measuredWidth)
        XCTAssertGreaterThan(finalWidth, secondWidth)
        XCTAssertEqual(finalWidth, cell.bounds.width, accuracy: 1)
        XCTAssertTrue(timeline.isAtBottom)
    }

    func testReleaseWakesPendingSampleWithoutWaitingForTheDragInterval() throws {
        let (window, host, timeline) = try mountReply()
        defer { window.orderOut(nil); window.contentView = nil; window.close() }
        let cell = try XCTUnwrap(descendants(host).compactMap { $0 as? AppKitSharedMessageTextCell }.first)
        // Exceed the harness deadline so a timer-driven pass cannot accidentally pass.
        timeline.textResizeInterval = .seconds(10)
        window.dragging = true
        window.setContentSize(.init(width: 680, height: 640))
        finishPendingResize(timeline, in: window)
        let first = timeline.measuredBatches
        window.setContentSize(.init(width: 510, height: 640))
        window.layoutIfNeeded()
        RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.01))
        XCTAssertTrue(timeline.hasPendingResize)
        XCTAssertEqual(timeline.measuredBatches, first)
        window.setContentSize(.init(width: 570, height: 640))
        window.layoutIfNeeded()
        window.dragging = false
        NotificationCenter.default.post(name: NSWindow.didEndLiveResizeNotification, object: window)
        finishPendingResize(timeline, in: window)
        XCTAssertEqual(timeline.measuredBatches, first + 1)
        XCTAssertEqual(try XCTUnwrap(cell.measuredWidth), cell.bounds.width, accuracy: 1)
        XCTAssertTrue(timeline.isAtBottom)
    }

    func testHiddenTimelinePublishesOnlyTheLatestPreparedBodyOnResume() throws {
        let (window, host, timeline) = try mountReply()
        defer { window.orderOut(nil); window.contentView = nil; window.close() }
        let cell = try XCTUnwrap(descendants(host).compactMap { $0 as? AppKitSharedMessageTextCell }.first)
        let width = try XCTUnwrap(cell.measuredWidth)
        let schedule = try XCTUnwrap(cell.scheduleBodyCommit)
        var ready = 0
        cell.scheduleBodyCommit = { ready += 1; schedule() }
        timeline.isHidden = true
        for (index, scenario) in [Scenario.paragraph, .shortReply].enumerated() {
            cell.setContent(messages(scenario)[0], availableWidth: width, onToggleExpansion: { _ in })
            let seeded = cell.hostUpdateCount
            waitForResizeEvent { ready == index + 1 }
            XCTAssertEqual(cell.hostUpdateCount, seeded)
        }
        let before = cell.hostUpdateCount
        timeline.isHidden = false
        waitForResizeEvent { cell.hostUpdateCount > before }
        XCTAssertEqual(cell.hostUpdateCount, before + 1)
        XCTAssertFalse(cell.commitPreparedBody())
    }

    func testMovingAndChangingHeightDoNotRemeasureTheReply() throws {
        let (window, _, timeline) = try mountReply()
        defer { window.orderOut(nil); window.contentView = nil; window.close() }
        let initial = timeline.measuredBatches
        let origin = window.frame.origin
        let width = timeline.bounds.width
        for step in 1...6 {
            window.setFrameOrigin(NSPoint(x: origin.x + CGFloat(step), y: origin.y))
            window.setContentSize(.init(width: 740, height: 640 - CGFloat(step) * 10))
            window.layoutIfNeeded()
        }
        finishPendingResize(timeline, in: window)
        XCTAssertEqual(timeline.bounds.width, width, accuracy: 1)
        XCTAssertEqual(timeline.measuredBatches, initial)
    }

    func testWindowAndWheelAdvanceWhileTextLayoutIsDelayed() throws {
        let (window, host, timeline) = try mountReply()
        defer { window.orderOut(nil); window.contentView = nil; window.close() }
        let document = try XCTUnwrap(timeline.documentView)
        print("SCROLL_COMPATIBILITY scroll=\(type(of: timeline).isCompatibleWithResponsiveScrolling) clip=\(type(of: timeline.contentView).isCompatibleWithResponsiveScrolling) document=\(type(of: document).isCompatibleWithResponsiveScrolling)")
        var waiting = false
        timeline.resizeMeasurer = { worker, requests, preview in
            waiting = true
            try? await Task.sleep(for: .milliseconds(200))
            waiting = false
            return await worker.layoutBatch(requests, preview: preview)
        }
        window.dragging = true
        window.setContentSize(.init(width: 610, height: 640))
        window.layoutIfNeeded()
        waitForResizeEvent { waiting }
        let original = timeline.clipView.bounds.minY
        let wheel = try XCTUnwrap(CGEvent(scrollWheelEvent2Source: nil, units: .line,
                                          wheelCount: 1, wheel1: 3, wheel2: 0, wheel3: 0))
        timeline.scrollWheel(with: try XCTUnwrap(NSEvent(cgEvent: wheel)))
        XCTAssertGreaterThan(timeline.clipView.bounds.minY, original)
        for width in [580, 510, 640] {
            window.setContentSize(.init(width: CGFloat(width), height: 640))
            window.layoutIfNeeded()
            XCTAssertEqual(host.bounds.width, CGFloat(width), accuracy: 1)
        }
        XCTAssertTrue(waiting)
        XCTAssertNil(timeline.clipView.destination)
        timeline.resizeMeasurer = { await $0.layoutBatch($1, preview: $2) }
        window.dragging = false
        NotificationCenter.default.post(name: NSWindow.didEndLiveResizeNotification, object: window)
        finishPendingResize(timeline, in: window)
        XCTAssertFalse(waiting)
        XCTAssertFalse(timeline.isAtBottom)
    }

    func testScrollingWhileMeasuringReleasesResizeBottomAnchor() throws {
        let (window, _, timeline) = try mountReply()
        defer { window.orderOut(nil); window.contentView = nil; window.close() }
        XCTAssertTrue(timeline.isAtBottom)
        var release: CheckedContinuation<Void, Never>?
        defer { release?.resume() }
        timeline.resizeMeasurer = { worker, requests, preview in
            await withCheckedContinuation { release = $0 }
            return await worker.layoutBatch(requests, preview: preview)
        }
        window.dragging = true
        window.setContentSize(NSSize(width: 540, height: 640))
        window.layoutIfNeeded()
        waitForResizeEvent { release != nil }

        // The scrollbar sends live-scroll notifications without a wheel event.
        NotificationCenter.default.post(name: NSScrollView.willStartLiveScrollNotification, object: timeline)
        timeline.clipView.scroll(to: NSPoint(x: 0, y: 220))
        timeline.reflectScrolledClipView(timeline.clipView)
        NotificationCenter.default.post(name: NSScrollView.didEndLiveScrollNotification, object: timeline)
        XCTAssertFalse(timeline.isAtBottom)

        timeline.resizeMeasurer = { await $0.layoutBatch($1, preview: $2) }
        release?.resume()
        release = nil
        finishPendingResize(timeline, in: window)
        XCTAssertFalse(timeline.isAtBottom)
        window.dragging = false
        NotificationCenter.default.post(name: NSWindow.didEndLiveResizeNotification, object: window)
        finishPendingResize(timeline, in: window)
        XCTAssertFalse(timeline.isAtBottom)
    }

    func testReturningToDisplayedWidthDuringDragDropsLateMeasurement() throws {
        let (window, _, timeline) = try mountReply()
        defer { window.orderOut(nil); window.contentView = nil; window.close() }
        let commits = timeline.resizeCommits
        var release: CheckedContinuation<Void, Never>?
        defer { release?.resume() }
        timeline.resizeMeasurer = { worker, requests, preview in
            await withCheckedContinuation { release = $0 }
            return await worker.layoutBatch(requests, preview: preview)
        }
        window.dragging = true
        window.setContentSize(NSSize(width: 490, height: 640))
        window.layoutIfNeeded()
        waitForResizeEvent { release != nil }
        window.setContentSize(NSSize(width: 740, height: 640))
        window.layoutIfNeeded()
        timeline.resizeMeasurer = { await $0.layoutBatch($1, preview: $2) }
        release?.resume()
        release = nil
        finishPendingResize(timeline, in: window)
        XCTAssertEqual(timeline.resizeCommits, commits)
        window.dragging = false
    }

    func testOnlyMeasuredProseWithUnchangedHeightSkipsRowFitting() async throws {
        _ = NSApplication.shared
        let worker = ConversationTextMeasurement()
        let cell = AppKitSharedMessageTextCell(identifier: .init("prose-resize"))
        for withControls in [false, true] {
            var row = messages(.paragraph)[0]
            if withControls { row.memoryMarkers = [.init(itemID: "memory", count: 1)] }
            cell.setContent(row, availableWidth: 720, onToggleExpansion: { _ in })
            var previous: CGFloat?
            var equalHeights = 0
            for width: CGFloat in [620, 619, 618, 617, 380] {
                var requests: [ConversationTextMeasurement.Request] = []
                var plan: MessageResizePlan?
                XCTAssertTrue(cell.prepareResize(row, width: width, deferTables: true,
                    measure: true, plan: &plan, requests: &requests))
                let heights = await worker.heights(for: requests)
                let height = try XCTUnwrap(heights.first)
                let result = cell.reflow(row, availableWidth: width, plan: plan,
                    heights: heights, deferTables: true)
                if previous == height { equalHeights += 1 }
                XCTAssertEqual(result, !withControls && previous == height ? .widthOnly : .resized)
                XCTAssertEqual(cell.measuredWidth, width)
                previous = height
            }
            XCTAssertGreaterThan(equalHeights, 0)
            XCTAssertEqual(cell.reflow(row, availableWidth: 610), .resized)
        }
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
        first.resizeMeasurer = { worker, requests, preview in
            waitingWorker = worker
            await withCheckedContinuation { release = $0 }
            return await worker.layoutBatch(requests, preview: preview)
        }
        var independent = false
        second.resizeMeasurer = { worker, requests, preview in
            independent = waitingWorker != nil && worker !== waitingWorker
            return await worker.layoutBatch(requests, preview: preview)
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
        timeline.resizeMeasurer = { worker, requests, preview in
            attempts += 1
            if attempts == 1 {
                interrupted = worker
                do { try await Task.sleep(for: .seconds(10)) }
                catch { cancelled = Task.isCancelled }
            }
            return await worker.layoutBatch(requests, preview: preview)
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
            timeline.resizeMeasurer = { worker, requests, preview in
                let heights = await worker.layoutBatch(requests, preview: preview)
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

        // Between text samples only the lane follows the window. Even when
        // shrinking, the host must keep its measured width and the correct edge.
        for scenario in [Scenario.longReply, .longUser] {
            let row = messages(scenario)[0]
            cell.setContent(row, availableWidth: 740, onToggleExpansion: { _ in })
            window.layoutIfNeeded()
            let host = try XCTUnwrap(cell.subviews.compactMap { $0 as? NSHostingView<MacSharedMessageTextCard> }.first)
            let original = host.frame.width
            XCTAssertGreaterThan(original, 390)
            for width: CGFloat in [580, 390] {
                window.setContentSize(NSSize(width: width, height: 640))
                window.layoutIfNeeded()
                XCTAssertEqual(cell.bounds.width, width, accuracy: 1)
                XCTAssertTrue(cell.clipsToBounds)
                XCTAssertEqual(host.frame.width, original, accuracy: 1)
                if row.nativeStyle == .user {
                    XCTAssertEqual(host.frame.maxX, width, accuracy: 1)
                } else {
                    XCTAssertEqual(host.frame.minX, 0, accuracy: 1)
                }
            }
            XCTAssertTrue(cell.updateLayoutIfContentUnchanged(row, availableWidth: 390))
            window.layoutIfNeeded()
            XCTAssertGreaterThan(host.frame.width, 0)
            XCTAssertLessThanOrEqual(host.frame.width, cell.bounds.width + 1)
            window.setContentSize(NSSize(width: 740, height: 640))
            window.layoutIfNeeded()
        }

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
        finishPendingResize(timeline, in: window)
        XCTAssertTrue(timeline.isAtBottom, "Initial offset \(timeline.clipView.bounds.minY)")
        var running = 0
        var peak = 0
        var offsets: [CGFloat] = []
        var starts: [ContinuousClock.Instant] = []
        timeline.resizeMeasurer = { [weak timeline] measurement, requests, preview in
            starts.append(.now)
            running += 1
            peak = max(peak, running)
            if let timeline { offsets.append(timeline.clipView.bounds.minY) }
            defer { running -= 1 }
            try? await Task.sleep(for: .milliseconds(25))
            return await measurement.layoutBatch(requests, preview: preview)
        }
        let before = timeline.resizeCommits
        window.dragging = true
        for step in 1...20 {
            window.setContentSize(NSSize(width: 740 - CGFloat(step) * 10, height: 640))
            window.layoutIfNeeded()
            RunLoop.main.run(until: Date(timeIntervalSinceNow: 1.0 / 120))
        }
        XCTAssertGreaterThan(timeline.resizeCommits, before, "A moving target must not starve commits")
        XCTAssertGreaterThanOrEqual(starts.count, 2, "Continuous dragging must not postpone all later samples until release")
        let releaseOffset = timeline.clipView.bounds.minY
        let liveStarts = starts
        window.dragging = false
        NotificationCenter.default.post(name: NSWindow.didEndLiveResizeNotification, object: window)
        finishPendingResize(timeline, in: window)
        XCTAssertEqual(peak, 1)
        for (earlier, later) in zip(liveStarts, liveStarts.dropFirst()) {
            XCTAssertGreaterThanOrEqual(earlier.duration(to: later), .milliseconds(100))
        }
        XCTAssertTrue(timeline.isAtBottom, "Offsets while measuring \(offsets), at release \(releaseOffset), final \(timeline.clipView.bounds.minY)")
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
        // A second drag may still be inside the previous sample's interval.
        // Switch sessions with an actual measurement in flight.
        waitForResizeEvent { running == 1 }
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

    private func timelineHost(_ scenario: Scenario, rows: [AppKitChatTimelineRow],
                              mode: ConversationTextMeasurement.ResizeMode = .geometry) -> NSView {
        let position = rows.last.map {
            AppKitChatTimelinePosition(rowID: $0.id, offset: 0, absoluteScrollY: 0, followsLatest: false)
        }
        let page = AppKitChatTimelineView(sessionID: "resize-\(scenario.rawValue)", rows: rows,
            scrollToBottomRevision: 0, contentRevision: 1, followsLatest: .constant(false),
            onToggleExpansion: { _ in }, initialPosition: position, centersReadingLane: scenario != .shortCardsCompact)
        #if CORPTIE_RESIZE_PROFILE
        // Configure the arm before AppKit mounts cells. A previously parked
        // row must not carry work suppression into a control drag.
        let view = TelegramTimeline(input: page, resizeMode: mode, useMeasuredRowChanges: profiling?.direct ?? true,
                                    limitResizeWork: profiling?.limitWork ?? true)
        #else
        let view = TelegramTimeline(input: page, resizeMode: mode)
        #endif
        let host = NSHostingView(rootView: view.environment(\.conversationSkin, .codexFlat))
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

    private func measureTimeline(_ scenario: Scenario, liveResize: Bool,
                                 mode: ConversationTextMeasurement.ResizeMode) throws {
        let rows = messages(scenario)
        let host = timelineHost(scenario, rows: rows, mode: mode)
        let startWidth: CGFloat = scenario == .fixedLane || scenario == .shortCardsWide ? 1140 : 740
        let window = makeWindow(host: host, width: startWidth)
        defer { window.orderOut(nil); window.contentView = nil; window.close() }
        try sampleResize(scenario, rows: rows, host: host, window: window, liveResize: liveResize, background: true)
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
            if let band = views.compactMap({ ($0 as? ProseResizeHost)?.displayed }).first {
                return band.size.width
            }
            return views.first { $0.identifier?.rawValue == "chat.timeline.body" }?.bounds.width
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
        #if CORPTIE_RESIZE_PROFILE
        let measure = timeline.resizeMeasurer
        try profiling?.begin(window, timeline: timeline)
        #endif
        let processStart = clock_gettime_nsec_np(CLOCK_PROCESS_CPUTIME_ID)
        var samples: [Double] = []
        var sync: [Double] = []
        var resize: [Double] = [], layout: [Double] = [], display: [Double] = []
        var flush: [Double] = [], deferred: [Double] = []
        var changedTableSamples = 0
        var widths = Set<CGFloat>()
        for step in 1...Self.dragSteps {
            let delta = CGFloat(step) * 240 / CGFloat(Self.dragSteps)
            let size = scenario == .heightOnly ? NSSize(width: startWidth, height: 640 - delta)
                                               : NSSize(width: startWidth - delta, height: 640)
            let next = Date(timeIntervalSinceNow: 0.8 / Double(Self.dragSteps))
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
            #if CORPTIE_RESIZE_PROFILE
            profiling?.step(cpu: Double(end - start) / 1e6, flush: Double(layoutEnd - displayedAt) / 1e6,
                            sync: Double(layoutEnd - start) / 1e6)
            #endif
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
        if live, [Scenario.longReply, .longUser, .tenMessages, .history].contains(scenario) {
            XCTAssertLessThanOrEqual(Int64(hostWidthChanges), updates,
                "A text host must not resize independently of its measured card")
        }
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
        if live && timeline.allowsProsePreview && scenario == .longReply {
            XCTAssertGreaterThan(timeline.previewCommits, 0, "The experiment must exercise the preview path")
        }
        if !timeline.allowsProsePreview || keepsLayout || scenario.isTable {
            XCTAssertEqual(timeline.previewCommits, 0)
        }
        let stop = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)
        let release = CACurrentMediaTime()
        #if CORPTIE_RESIZE_PROFILE
        profiling?.release(at: release)
        #endif
        window.dragging = false
        restore?()
        restore = nil
        XCTAssertFalse(table.inLiveResize)
        table.viewDidEndLiveResize()
        if live { NotificationCenter.default.post(name: NSWindow.didEndLiveResizeNotification, object: window) }
        finishPendingResize(timeline, in: window)
        let applied = (CACurrentMediaTime() - release) * 1000
        #if CORPTIE_RESIZE_PROFILE
        let releaseCPU = Double(clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID) - stop) / 1e6
        #endif
        // Keep the original observation interval, extending it for a late
        // completion so deferred work cannot silently escape the sample.
        RunLoop.main.run(until: Date(timeIntervalSinceNow: max(0, 0.08 - applied / 1000)))
        window.layoutIfNeeded()
        XCTAssertFalse(timeline.hasPendingResize)
        let processCPU = Double(clock_gettime_nsec_np(CLOCK_PROCESS_CPUTIME_ID) - processStart) / 1e6
        let settle = Double(clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID) - stop) / 1e6
        #if CORPTIE_RESIZE_PROFILE
        window.recording = nil
        timeline.resizeMeasurer = measure
        profiling?.end(wallMS: applied, cpuMS: releaseCPU, process: processCPU,
                       batches: timeline.measuredBatches - startMeasurements, liveCommits: commitsAtRelease - startCommits,
                       skipped: timeline.skippedLaneFrames)
        #endif
        if scenario.isTable, live {
            let scroll = try XCTUnwrap(grid)
            XCTAssertEqual(try XCTUnwrap(scroll.documentView).bounds.width, scroll.bounds.width, accuracy: 1)
            XCTAssertEqual(timeline.resizeCommits - commitsAtRelease, 1)
            XCTAssertLessThanOrEqual(timeline.measuredBatches - startMeasurements, background ? 1 : 0)
        }
        for prose in resized.compactMap({ $0 as? ProseResizeHost }) where prose.window != nil {
            XCTAssertFalse(prose.isPresenting)
            XCTAssertEqual(prose.textView.bounds.width, prose.bounds.width, accuracy: 0.5)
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
            // Jumping past the prefetched neighborhood mounts a placeholder
            // first. Require real text to arrive outside the measured drag.
            waitForResizeEvent {
                window.layoutIfNeeded()
                guard let row = table.view(atColumn: 0, row: 60, makeIfNecessary: false) else { return false }
                return (bodyWidth(descendants(row)) ?? 0) > 0
            }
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
        print("CONVERSATION \(scenario.rawValue) live=\(live) preview=\(timeline.allowsProsePreview) previews=\(timeline.previewCommits) background=\(background) mounted=\(mounted) chars=\(rows.reduce(0) { $0 + $1.nativeText.count }) "
            + "widthUpdates=\(updates) diffs=\(diffs) configs=\(reconfigurations) p50/p95_cpu_ms sync=\(summary(sync)) main=\(summary(samples)) "
            + "settleCPU=\(String(format: "%.3f", settle)) rebound=\(rebound)/\(before.count) "
            + "commits=\(timeline.resizeCommits - startCommits) batches=\(timeline.measuredBatches - startMeasurements) invalidated=\(timeline.heightInvalidations - startInvalidations) "
            + "changedTableSamples=\(changedTableSamples) releaseCommits=\(timeline.resizeCommits - commitsAtRelease) "
            + "finishMS=\(String(format: "%.3f", applied)) processCPU=\(String(format: "%.3f", processCPU))")
    }
}

#if DEBUG || CORPTIE_RESIZE_PROFILE
extension ConversationResizeBenchmarkTests {
    private final class ProbeWindow: MainWindow {
        var dragging = false
        override var inLiveResize: Bool { dragging }
    }

    #if CORPTIE_RESIZE_PROFILE
    @MainActor
    private final class LayoutProfile: WindowResizeProfiling {
        private var sampledAt: (wall: Double, cpu: UInt64)?
        private(set) var handoffs = [Double]()
        private(set) var handoffCPU = [Double]()
        private(set) var roots = 0
        private var accounted: UInt64 = 0
        private var stageStart: UInt64 = 0
        private var values = [Double]()
        typealias Step = (refresh: Bool, main: Double, cpu: [Double])
        private(set) var steps = [Step]()

        func measureWindowResize(_ phase: WindowResizePhase, _ work: () -> Void) {
            let before = accounted
            let start = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)
            if phase == .rootSize {
                sampledAt = (CACurrentMediaTime(), start)
                roots += 1
            } else if phase == .splitSize, let sampledAt {
                // Entry-to-entry latency overlaps the exclusive scopes below.
                handoffs.append((CACurrentMediaTime() - sampledAt.wall) * 1000)
                handoffCPU.append(Double(start - sampledAt.cpu) / 1e6)
                self.sampledAt = nil
            }
            // A size setter can perform layout inline. Charge nested scopes
            // once, leaving their caller only its exclusive thread CPU.
            work()
            let elapsed = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID) - start
            values[phase.rawValue] += Double(elapsed - (accounted - before)) / 1e6
            accounted = before + elapsed
        }

        func begin(_ start: UInt64) {
            stageStart = start
            values = Array(repeating: 0, count: WindowResizePhase.allCases.count)
        }

        // Append the CPU outside instrumented views for this driver stage.
        func boundary(_ end: UInt64 = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)) {
            values.append(Double(end - stageStart - accounted) / 1e6)
            stageStart = end
            accounted = 0
        }

        func finish(_ end: UInt64, refresh: Bool, main: Double) {
            boundary(end)
            steps.append((refresh, main, values))
        }

        func report(_ label: String, _ group: [Step]) {
            guard !group.isEmpty else { return }
            let names = WindowResizePhase.allCases.map { String(describing: $0) }
                + [label == "release" ? "otherResume" : "otherFrame", "otherLayout", "otherDisplay", "otherFlush", "otherLoop"]
            let mean = group.reduce(0.0) { $0 + $1.main } / Double(group.count)
            let fields = names.indices.map { i in
                let ms = group.reduce(0.0) { $0 + $1.cpu[i] } / Double(group.count)
                return "\(names[i])=\(String(format: "%.3f", ms))"
            }
            print("WINDOW-CPU \(label) n=\(group.count) meanMs=\(String(format: "%.3f", mean)) "
                + fields.joined(separator: " "))
        }
    }
    #endif

    private enum Probe: String, CaseIterable {
        case immediate, full, widthOnly, heightOnly, deferWidths, skipHeightUpdates
        case threeColumnsImmediate, threeColumns, hiddenSidebar, hiddenDetail, hiddenBoth, pausedLayers, empty

        // A programmatic setFrame doesn't deliver AppKit's recursive live-resize
        // callbacks. Omit them only in the live-content controls and the older
        // text-isolation probes, which need actual width changes at the cells.
        var samplesContent: Bool {
            switch self {
            case .immediate, .threeColumnsImmediate, .deferWidths, .skipHeightUpdates, .empty: false
            default: true
            }
        }

        var wide: Bool {
            switch self {
            case .threeColumnsImmediate, .threeColumns, .hiddenSidebar, .hiddenDetail, .hiddenBoth: true
            default: false
            }
        }
    }

    // Run alone, offline. This measures CPU and layout, never screen presentation.
    func testMainWindowResizeIsolation() throws {
        try XCTSkipUnless(Self.windowProbe == "1" || Self.comparesCadence || Self.attributesLayout || Self.comparesReplyWidth)
        _ = NSApplication.shared
        let flags = ChatTimelineFeatureFlags.current
        guard CorptieAppEnvironment.isDevelopment, CorptieAppEnvironment.backendPort == 1,
              flags.fixtureMode == .standard, !flags.replaysStreamingUpdates else {
            return XCTFail("Use the offline, non-streaming standard fixture")
        }
        let defaults = CorptieAppEnvironment.userDefaults
        let projectIDs = (0..<20).map { "fixture:sidebar:\($0)" }
        let values: [String: Any] = [
            "ui.conversation.showDetails": true, MainSidebar.collapsedKey: false,
            "console.nativeSidebar.listWidth.v2": 284.0,
            "console.navigationCard.navigationMode": ConsoleNavigationMode.projectOutline.rawValue,
            "corptie.projectOutline.expandedProjectIDs.v2": projectIDs
        ]
        let previous = values.keys.map { ($0, defaults.object(forKey: $0)) }
        for (key, value) in values { defaults.set(value, forKey: key) }
        defer {
            for (key, value) in previous {
                if let value { defaults.set(value, forKey: key) } else { defaults.removeObject(forKey: key) }
            }
        }
        let client = BackendClient.shared
        client.start()
        defer { client.stop() }
        let id = try XCTUnwrap(client.selectedSession?.id)
        if Self.loadedReply {
            // Force a real wrapping reply at the visible tail of the full
            // window, including its normal header, project list and composer.
            var detail = ChatPerformanceFixture.make(configuration: .init(turnCount: 3, rawItemCount: 9)).detail
            let last = try XCTUnwrap(detail.items.indices.last)
            XCTAssertEqual(detail.items[last].presentationRole, "final_answer")
            let prose = messages(.longReply, paragraphSeparator: "")[0].nativeText
            detail.items[last].text = prose
            detail.items[last].presentationText = prose
            client.storeCachedDetail(detail, for: id, timelineRevision: 1)
        }
        // The stock timeline fixture contains one chat and no projects. Populate
        // the actual Work column through the same state commit as live updates.
        let state = client.appState
        let projects = projectIDs.map { key in
            Project(id: key, workspaceId: key, name: key, description: "", status: "active", profile: "general",
                    tags: [], contributorRoleIds: [], createdAt: "2026-12-18", updatedAt: "2026-12-18")
        }
        var tasks: [CorptieWorkerSession] = []
        var sessions: [TaskSession] = []
        for project in projects {
            for index in 0..<24 {
                let workerSessionID = project.id + ":task:\(index)"
                let rowID = workerSessionID + ":session"
                let date = "2026-12-01"
                var task = CorptieWorkerSession(id: workerSessionID, projectId: project.id, title: "Sidebar task \(index)", priority: "medium",
                    lifecycleState: "in_progress", mainRoleId: nil, currentSessionId: rowID, executionStatus: "idle",
                    createdAt: date, updatedAt: date)
                task.logicalSessionId = rowID
                tasks.append(task)
                var session = TaskSession(id: rowID, title: task.title, agent: "Fixture", roleId: nil, sessionKind: .worker,
                    projectId: project.id, workerSessionId: workerSessionID, status: .complete, progress: 1, summary: "",
                    suggestedOptions: nil, suggestedPrompt: nil, activityStatus: nil, updatedAt: date,
                    accent: .cyan, archived: false, pinned: false, sortOrder: nil, capabilities: nil, external: nil)
                session.logicalSessionId = rowID
                sessions.append(session)
            }
        }
        XCTAssertEqual(state.apply(changeSet: .init(snapshotRequired: false, baseRevision: state.revision,
            revision: state.revision + 1, upserts: .init(sessions: sessions, tasks: tasks, projects: projects,
                roles: [], skills: [], repositories: [], integrationRuns: []),
            deletes: .init(sessions: [], tasks: [], projects: [], roles: [], skills: [], repositories: [], integrationRuns: []))), .applied)
        defer {
            _ = state.apply(changeSet: .init(snapshotRequired: false, baseRevision: state.revision, revision: state.revision + 1,
                upserts: .init(sessions: [], tasks: [], projects: [], roles: [], skills: [], repositories: [], integrationRuns: []),
                deletes: .init(sessions: sessions.map(\.id), tasks: tasks.map(\.id), projects: projectIDs, roles: [],
                    skills: [], repositories: [], integrationRuns: [])))
        }
        // Use separate processes for cadence-200 and cadence-150 so peak RSS
        // is independent. Run the same paths in both orders within each arm.
        let probes: [Probe]
        if Self.loadedReply {
            probes = [.widthOnly, .widthOnly]
        } else if Self.comparesReplyWidth {
            probes = [.widthOnly, .threeColumns, .threeColumns, .widthOnly]
        } else if Self.attributesLayout {
            probes = [.threeColumns, .threeColumns]
        } else if Self.comparesCadence {
            probes = [.widthOnly, .full, .threeColumns, .heightOnly, .threeColumns, .full, .widthOnly]
        } else {
            probes = Probe.allCases + [.threeColumns, .threeColumnsImmediate, .full, .immediate]
        }
        for probe in probes {
            try autoreleasepool { try measureMainWindow(probe, sessionID: id) }
        }
        if Self.comparesCadence {
            var usage = rusage()
            if getrusage(RUSAGE_SELF, &usage) == 0 {
                print("MAIN-RESIZE-PEAK \(Self.windowProbe ?? "") rssMiB=\(usage.ru_maxrss / 1_048_576)")
            }
        }
    }

    private func measureMainWindow(_ probe: Probe, sessionID: String) throws {
        // Keep the wide probes above the automatic rail collapse threshold throughout the drag.
        let initial = NSRect(x: 30, y: 60, width: probe.wide ? 1660 : (Self.loadedReply ? 1020 : 1140), height: 760)
        let window = ProbeWindow(contentRect: initial, styleMask: [.titled, .resizable, .fullSizeContentView],
                                 backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.preservesContentDuringLiveResize = true
        window.ignoresMouseEvents = true
        window.alphaValue = 0
        defer { window.orderOut(nil); window.contentView = nil; window.close() }
        if probe != .empty {
            AppTabRouter.shared.pendingSessionId = sessionID
            let state = MainWindowResizeState()
            let surface = MainWindowSurfaceContainer(rootView: MainWindowContentView().environmentObject(state),
                                                     resizeState: state)
            if Self.windowProbe == "cadence-150" || Self.windowProbe == "layout-150" {
                XCTAssertEqual(AppTabRouter.shared.selectedTab, .console)
                surface.benchmarkFasterConversationResize = true
            }
            surface.frame = try XCTUnwrap(window.contentView).bounds
            window.contentView = surface
        }
        let host = try XCTUnwrap(window.contentView)
        window.orderBack(nil)
        window.layoutIfNeeded()
        let deadline = Date(timeIntervalSinceNow: 5)
        var timeline: TelegramTimelineTableView?
        var table: NSTableView?
        var outline: ConsoleNativeOutlineView?
        var rail: NSView?
        if probe != .empty {
            repeat {
                RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.05))
                window.layoutIfNeeded()
                let views = descendants(host)
                timeline = views.compactMap { $0 as? TelegramTimelineTableView }
                    .first { !$0.isHiddenOrHasHiddenAncestor && $0.bounds.width > 0 }
                table = timeline?.documentView as? NSTableView
                outline = views.compactMap { $0 as? ConsoleNativeOutlineView }
                    .first { !$0.isHiddenOrHasHiddenAncestor && $0.bounds.width > 0 }
                rail = views.first { $0 is DetailRailSlidePositioning && !$0.isHiddenOrHasHiddenAncestor
                    && $0.bounds.width > 0 && $0.bounds.height > 0 }
            } while ((table?.numberOfRows ?? 0) < 2 || (outline?.numberOfRows ?? 0) < 25
                || (probe.wide && rail == nil)) && Date() < deadline
            let list = try XCTUnwrap(table, "Missing timeline for \(probe)")
            XCTAssertGreaterThan(list.numberOfRows, 1)
            XCTAssertGreaterThan(try XCTUnwrap(outline).numberOfRows, 24, "Missing populated project groups")
            XCTAssertEqual(BackendClient.shared.selectedSession?.id, sessionID)
            if probe.wide { _ = try XCTUnwrap(rail, "Missing mounted detail column for \(probe)") }
            if probe == .hiddenSidebar || probe == .hiddenBoth {
                let sidebar = try XCTUnwrap(descendants(host).first { $0.identifier?.rawValue == "console.sidebar.content" })
                sidebar.isHidden = true
            }
            if probe == .hiddenDetail || probe == .hiddenBoth {
                try XCTUnwrap(rail?.subviews.first).isHidden = true
            }
            if probe == .pausedLayers { try XCTUnwrap(host.layer).speed = 0 }
        }
        RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.35))
        var reply: AppKitSharedMessageTextCell?
        if Self.loadedReply {
            let list = try XCTUnwrap(table)
            // The tail is row one after the bottom spacer in this reversed table.
            list.scrollRowToVisible(1)
            finishPendingResize(try XCTUnwrap(timeline), in: window)
            let cells = descendants(list).compactMap { $0 as? AppKitSharedMessageTextCell }
                .filter { !$0.visibleRect.isEmpty }
            reply = try XCTUnwrap(cells.max { $0.bounds.height < $1.bounds.height })
            XCTAssertGreaterThan(reply?.bounds.height ?? 0, 400, "Long reply missing: \(cells.map { $0.bounds.size })")
        }
        var lastReplyLayout = reply?.widthLayoutUpdateCount
        var lastReplyHeight = reply?.bounds.height
        var wrapTimes = [Double]()
        var restore: (() -> Void)?
        window.dragging = true
        if let table, !table.inLiveResize { restore = try simulateTableDrag(table) }
        host.viewWillStartLiveResize()
        let surface = host as? WindowResizeViewport
        if !probe.samplesContent { surface?.resumeLayout() }
        NotificationCenter.default.post(name: NSWindow.willStartLiveResizeNotification, object: window)
        let viewports = descendants(host).compactMap { $0 as? WindowResizeViewport }
            .filter { $0 !== host && !$0.isHiddenOrHasHiddenAncestor }
        let initialTimeline = timeline?.bounds.size
        if probe.samplesContent {
            XCTAssertTrue(surface?.holdsLayout == true)
            XCTAssertTrue(viewports.contains { viewport in timeline?.isDescendant(of: viewport) == true })
            viewports.forEach { $0.viewWillStartLiveResize() }
            XCTAssertFalse(viewports.contains { $0.holdsLayout && timeline?.isDescendant(of: $0) == true },
                           "A second hold on the transcript would swallow every window sample")
            if probe == .threeColumns {
                XCTAssertTrue((rail as? WindowResizeViewport)?.holdsLayout == true)
            }
        }
        if probe == .deferWidths { timeline?.resizeIsolation = .deferWidths }
        if probe == .skipHeightUpdates { timeline?.resizeIsolation = .skipHeightUpdates }
        let startCommits = timeline?.resizeCommits ?? 0
        let startBatches = timeline?.measuredBatches ?? 0
        let startHeights = timeline?.heightInvalidations ?? 0
        let sidebar = descendants(host).first { $0.identifier?.rawValue == "console.sidebar.content" }
        let held = sidebar?.bounds.size
        let hz = Self.dragSteps == 96 ? 120 : 60
        let steps = hz * (Self.loadedReply ? 28 : 6) / 5
        let cycles = Self.loadedReply ? 5.0 : 2.0
        let budget = 1000.0 / Double(hz)
        var cpu = [Double](), sync = [Double](), wall = [Double](), rowChanges = 0, sidebarChanges = 0
        var rowEvaluations = 0
        var frames = [Double](), layouts = [Double](), displays = [Double](), flushes = [Double]()
        var timelineChanges = 0, missedSizes = 0
        var lastTimeline = initialTimeline, lastSurface = surface?.hostingView.frame.size
        var lastCommits = startCommits
        var refreshCPU = [Double](), steadyCPU = [Double](), intervals = [Double]()
        var lastChange = CACurrentMediaTime()
        ConsoleSessionRowProbe.onBody = { rowEvaluations += 1 }
        defer { ConsoleSessionRowProbe.onBody = nil }
        var lastRows = table?.rows(in: table?.visibleRect ?? .zero)
        let paced = Self.comparesCadence || Self.attributesLayout || Self.comparesReplyWidth
        #if CORPTIE_RESIZE_PROFILE
        let profile = Self.attributesLayout ? LayoutProfile() : nil
        let releaseProfile = Self.attributesLayout ? LayoutProfile() : nil
        #endif
        let process = clock_gettime_nsec_np(CLOCK_PROCESS_CPUTIME_ID)
        let mainStart = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)
        let dragStart = CACurrentMediaTime()
        #if CORPTIE_RESIZE_PROFILE
        let widthProbe = ReplyWidthProbe(start: dragStart)
        #endif
        var step = 0
        while step < steps {
            // Keep the comparison on the same 1.2 s trajectory. A slow turn
            // coalesces input samples instead of stretching the next drag.
            let elapsed = CACurrentMediaTime() - dragStart
            if paced { step = max(step, Int(elapsed * Double(hz))) }
            step = min(step + 1, steps)
            let wave = sin(Double(step) * 2 * cycles * .pi / Double(steps))
            let width = initial.width + (probe == .heightOnly ? 0 : (170 * wave).rounded())
            let height = initial.height + (probe == .widthOnly ? 0 : (90 * wave).rounded())
            let next = Date(timeIntervalSinceNow: paced
                ? Double(step) / Double(hz) - elapsed : 1.0 / Double(hz))
            let wallStart = CACurrentMediaTime()
            let start = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)
            #if CORPTIE_RESIZE_PROFILE
            if let profile {
                profile.begin(start)
                window.resizeProfiler = profile
            }
            #endif
            window.setFrame(NSRect(x: initial.minX, y: initial.maxY - height, width: width, height: height), display: false)
            let afterFrame = CACurrentMediaTime()
            #if CORPTIE_RESIZE_PROFILE
            if let widthProbe, let timeline { widthProbe.resize(timeline, at: wallStart) }
            profile?.boundary()
            #endif
            window.layoutIfNeeded()
            let afterLayout = CACurrentMediaTime()
            #if CORPTIE_RESIZE_PROFILE
            profile?.boundary()
            #endif
            window.displayIfNeeded()
            let afterDisplay = CACurrentMediaTime()
            #if CORPTIE_RESIZE_PROFILE
            profile?.boundary()
            #endif
            CATransaction.flush()
            let afterFlush = CACurrentMediaTime()
            let syncEnd = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)
            #if CORPTIE_RESIZE_PROFILE
            profile?.boundary(syncEnd)
            #endif
            sync.append(Double(syncEnd - start) / 1e6)
            wall.append((afterFlush - wallStart) * 1000)
            frames.append((afterFrame - wallStart) * 1000)
            layouts.append((afterLayout - afterFrame) * 1000)
            displays.append((afterDisplay - afterLayout) * 1000)
            flushes.append((afterFlush - afterDisplay) * 1000)
            RunLoop.main.run(until: next)
            let end = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)
            #if CORPTIE_RESIZE_PROFILE
            if profile != nil { window.resizeProfiler = nil }
            #endif
            let used = Double(end - start) / 1e6
            cpu.append(used)
            if let reply, reply.widthLayoutUpdateCount != lastReplyLayout,
               reply.bounds.height != lastReplyHeight {
                wrapTimes.append((CACurrentMediaTime() - dragStart) * 1000)
                lastReplyLayout = reply.widthLayoutUpdateCount
                lastReplyHeight = reply.bounds.height
            }
            let currentTimeline = timeline?.bounds.size
            let currentSurface = surface?.hostingView.frame.size
            let currentCommits = timeline?.resizeCommits ?? 0
            // The sampled host, native table and async text may update in
            // separate turns. Keep every such turn in the refresh group.
            let refreshed = currentSurface != lastSurface || currentTimeline != lastTimeline || currentCommits != lastCommits
            #if CORPTIE_RESIZE_PROFILE
            profile?.finish(end, refresh: refreshed, main: used)
            #endif
            if refreshed {
                refreshCPU.append(used)
            } else {
                steadyCPU.append(used)
            }
            if currentTimeline != lastTimeline {
                let now = CACurrentMediaTime()
                intervals.append((now - lastChange) * 1000)
                lastChange = now
                timelineChanges += 1
            }
            lastTimeline = currentTimeline
            lastSurface = currentSurface
            lastCommits = currentCommits
            let rows = table?.rows(in: table?.visibleRect ?? .zero)
            if lastRows != rows { rowChanges += 1; lastRows = rows }
            if sidebar?.bounds.size != held { sidebarChanges += 1 }
            if host.bounds.size != NSSize(width: width, height: height) { missedSizes += 1 }
        }
        let duration = CACurrentMediaTime() - dragStart
        let mainMS = Double(clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID) - mainStart) / 1e6
        let total = Double(clock_gettime_nsec_np(CLOCK_PROCESS_CPUTIME_ID) - process) / 1e6
        let batches = (timeline?.measuredBatches ?? 0) - startBatches
        let commits = (timeline?.resizeCommits ?? 0) - startCommits
        let heights = (timeline?.heightInvalidations ?? 0) - startHeights
        #if CORPTIE_RESIZE_PROFILE
        if let widthProbe, let timeline { widthProbe.finish(timeline) }
        #endif
        XCTAssertEqual(missedSizes, 0, "Native surface must follow every window dimension")
        if probe.samplesContent {
            XCTAssertGreaterThan(timelineChanges, 1, "The transcript must follow the drag before mouse-up")
            XCTAssertLessThan(timelineChanges, cpu.count / 2, "Content must not reflow at pointer frequency")
            if probe == .heightOnly {
                XCTAssertEqual(commits, 0)
                XCTAssertEqual(heights, 0)
            }
        }
        // The measured sine wave ends exactly where it began. Finish at a
        // distinct size so the settle measurement includes a real relayout.
        let finalSize = NSSize(width: initial.width + (probe == .heightOnly ? 0 : 85),
                               height: initial.height + (probe == .widthOnly ? 0 : 45))
        let beforeFinalSize = surface?.hostingView.frame.size
        window.setFrame(NSRect(origin: initial.origin, size: finalSize), display: false)
        window.layoutIfNeeded()
        window.displayIfNeeded()
        CATransaction.flush()
        if probe.samplesContent { XCTAssertEqual(surface?.hostingView.frame.size, beforeFinalSize) }
        timeline?.resizeIsolation = .normal
        restore?()
        let releaseStart = CACurrentMediaTime()
        #if CORPTIE_RESIZE_PROFILE
        let resumeCPU = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)
        if let releaseProfile {
            releaseProfile.begin(resumeCPU)
            window.resizeProfiler = releaseProfile
        }
        #endif
        window.dragging = false
        if probe.samplesContent { viewports.forEach { $0.viewDidEndLiveResize() } }
        host.viewDidEndLiveResize()
        NotificationCenter.default.post(name: NSWindow.didEndLiveResizeNotification, object: window)
        let afterResume = CACurrentMediaTime()
        #if CORPTIE_RESIZE_PROFILE
        releaseProfile?.boundary()
        #endif
        window.layoutIfNeeded()
        let afterFinalLayout = CACurrentMediaTime()
        #if CORPTIE_RESIZE_PROFILE
        releaseProfile?.boundary()
        #endif
        window.displayIfNeeded()
        #if CORPTIE_RESIZE_PROFILE
        releaseProfile?.boundary()
        #endif
        CATransaction.flush()
        let releaseEnd = CACurrentMediaTime()
        let releaseMS = (releaseEnd - releaseStart) * 1000
        #if CORPTIE_RESIZE_PROFILE
        if let releaseProfile {
            let end = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)
            window.resizeProfiler = nil
            releaseProfile.boundary(end)
            releaseProfile.finish(end, refresh: true, main: Double(end - resumeCPU) / 1e6)
        }
        #endif
        if paced, let timeline {
            finishPendingResize(timeline, in: window)
            let settledMS = (CACurrentMediaTime() - releaseStart) * 1000
            print("MAIN-RESIZE-COST \(Self.windowProbe ?? "") \(probe.rawValue) "
                + "dragMs=\(Int(duration * 1000)) coalescedInputs=\(steps - cpu.count) "
                + "mainMsPerS=\(Int(mainMS / duration)) processMsPerS=\(Int(total / duration)) "
                + "batches=\(batches) settleMs=\(String(format: "%.2f", settledMS))")
        }
        #if CORPTIE_RESIZE_PROFILE
        if Self.comparesReplyWidth {
            print("WINDOW-WIDTH \(Self.windowProbe ?? "") \(probe.rawValue) edits=\(widthProbe?.edits ?? 0) "
                + "missedSizes=\(missedSizes) sidebarChanges=\(sidebarChanges)")
            XCTAssertEqual(sidebarChanges, 0)
            if let reply {
                // AppKit can fit a row before an explicit height invalidation.
                // Require repeated layout AND height changes of the mounted reply.
                XCTAssertTrue(reply.window === window)
                XCTAssertGreaterThan(wrapTimes.count, 1)
                if let widthProbe { XCTAssertGreaterThan(widthProbe.edits, 0) }
                let gaps = zip(wrapTimes.dropFirst(), wrapTimes).map { $0 - $1 }
                let longest = max(wrapTimes.first ?? 0, gaps.max() ?? 0, duration * 1000 - (wrapTimes.last ?? 0))
                print("WINDOW-WRAPS \(Self.windowProbe ?? "") count=\(wrapTimes.count) intervals=\(stats(gaps)) "
                    + "longestMs=\(Int(longest)) explicitInvalidations=\(heights) height=\(Int(reply.bounds.height))")
            }
            if probe == .threeColumns {
                XCTAssertEqual(widthProbe?.edits ?? 0, 0)
                XCTAssertEqual(batches, 0)
                XCTAssertEqual(commits, 0)
                XCTAssertEqual(heights, 0)
            }
        }
        if let profile, let releaseProfile {
            XCTAssertGreaterThan(profile.handoffs.count, 1)
            XCTAssertEqual(profile.steps.count, cpu.count)
            XCTAssertTrue(profile.steps.allSatisfy { abs($0.cpu.reduce(0, +) - $0.main) < 0.001 })
            XCTAssertEqual(batches, 0)
            XCTAssertEqual(commits, 0)
            XCTAssertEqual(heights, 0)
            print("WINDOW-HANDOFF \(Self.windowProbe ?? "") roots=\(profile.roots) paired=\(profile.handoffs.count) "
                + "entryWallP50P95P99Ms=\(stats(profile.handoffs)) entryCPUP50P95P99Ms=\(stats(profile.handoffCPU))")
            profile.report("refresh", profile.steps.filter { $0.refresh })
            profile.report("steady", profile.steps.filter { !$0.refresh })
            profile.report("over5ms", profile.steps.filter { $0.main > 5 })
            profile.report("overBudget", profile.steps.filter { $0.main > budget })
            releaseProfile.report("release", releaseProfile.steps)
        }
        #endif
        let settle = [afterResume - releaseStart, afterFinalLayout - afterResume, releaseEnd - afterFinalLayout]
            .map { String(format: "%.2f", $0 * 1000) }.joined(separator: "/")
        XCTAssertEqual(host.bounds.size, finalSize)
        if let surface { XCTAssertEqual(surface.hostingView.frame, host.bounds) }
        if probe == .deferWidths { XCTAssertEqual(commits, 0) }
        if probe == .skipHeightUpdates { XCTAssertEqual(heights, 0) }
        if probe == .immediate { XCTAssertGreaterThan(commits, 0) }
        if probe.wide {
            XCTAssertEqual(outline?.isHiddenOrHasHiddenAncestor, probe == .hiddenSidebar || probe == .hiddenBoth)
            XCTAssertEqual(rail?.subviews.first?.isHiddenOrHasHiddenAncestor, probe == .hiddenDetail || probe == .hiddenBoth)
        }
        if probe.samplesContent {
            print("MAIN-RESIZE-SAMPLES \(probe.rawValue) p50/p95/p99_ms interval=\(stats(intervals)) "
                + "refreshN=\(refreshCPU.count) refreshCPU=\(stats(refreshCPU)) steadyCPU=\(stats(steadyCPU))")
        }
        print("MAIN-RESIZE \(probe.rawValue) hz=\(hz) n=\(cpu.count) rows=\(table?.numberOfRows ?? 0) rangeChanges=\(rowChanges) "
            + "outline=\(outline?.numberOfRows ?? 0) sidebarBodies=\(rowEvaluations) "
            + "sidebarChanges=\(sidebarChanges) commits=\(commits) heights=\(heights) "
            + "sync=\(stats(sync)) main=\(stats(cpu)) wall=\(stats(wall)) "
            + "frame=\(stats(frames)) layout=\(stats(layouts)) display=\(stats(displays)) flush=\(stats(flushes)) "
            + "timelineChanges=\(timelineChanges) releaseThroughFlushMs=\(String(format: "%.2f", releaseMS)) "
            + "resumeLayoutPaintMs=\(settle) mainOverBudget=\(cpu.filter { $0 > budget }.count) processMs=\(Int(total))")
        RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.15))
        window.layoutIfNeeded()
        if probe.samplesContent {
            XCTAssertFalse(viewports.contains { $0.holdsLayout })
            XCTAssertNotEqual(timeline?.bounds.size, initialTimeline)
            XCTAssertEqual(BackendClient.shared.selectedSession?.id, sessionID)
        }
    }
}
#endif

#if CORPTIE_RESIZE_PROFILE
extension ConversationResizeBenchmarkTests.TestWindow: TimelineResizeProfiling {
    func recordResize(_ phase: TimelineResizeTimer.Phase, cpuMS: Double) {
        recording?.record(phase, cpuMS)
    }
}
#endif
