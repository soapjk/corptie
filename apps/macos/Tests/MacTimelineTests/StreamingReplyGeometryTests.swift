import AppKit
import SwiftUI
import XCTest
@testable import CorptieClientCore
@testable import CorptieMac

/// In the bottom-up table the clip can stay at zero throughout a visible bounce.
/// Track a glyph above the edits, including between the bind and body commit.
@MainActor
private final class StreamingFrames: NSObject {
    struct Sample {
        let glyph: CGFloat
        let presented: CGFloat?
        let height: CGFloat
        let spacer: CGFloat
        let scroll: CGFloat
    }

    let measure: () -> Sample?
    var samples: [Sample] = []
    var ticks = 0

    init(measure: @escaping () -> Sample?) { self.measure = measure }

    @objc func tick() {
        ticks += 1
        if let value = measure() { samples.append(value) }
    }

    // Window coordinates grow upward. Only a downward reversal is unexpected
    // when a chunk wraps. A duplicate or short suffix must stay still.
    static func displacement(_ positions: [CGFloat], wrapping: Bool) -> CGFloat {
        guard var highest = positions.first else { return 0 }
        var worst: CGFloat = 0
        for value in positions {
            if wrapping { highest = max(highest, value) }
            worst = max(worst, wrapping ? highest - value : abs(highest - value))
        }
        return worst
    }
}

extension AppKitChatTimelineControlTests {
    func testStreamingBottomSameLine() async throws {
        try await replayAtBottom("plain", chunks: "连续逐字生成".map { String($0) })
    }

    func testStreamingBottomWrappedLongReply() async throws {
        try await replayAtBottom("wrap", prefix: String(repeating: "很长的历史正文。\n", count: 32),
                                 chunks: Array(repeating: "连续追加文字，直到自然换行。", count: 7))
    }

    func testStreamingBottomMarkdown() async throws {
        try await replayAtBottom("markdown", chunks: ["\n## 小标题", "\n- 列表项", "\n- [详情](https://example.invalid/",
            String(repeating: "subdirectory/", count: 6), ")", "\n```swift\nlet a = 1", "\n```"])
    }

    func testStreamingBottomLiveThenPartial() async throws {
        try await replayAtBottom("sync", chunks: ["甲", "乙"])
    }

    func testStreamingBottomLiveWithEarlierCommentary() async throws {
        try await replayAtBottom("progress", chunks: ["甲", "乙", "丙"])
    }

    private func replayAtBottom(_ scenario: String, prefix: String = "", chunks: [String]) async throws {
        let withProgress = scenario == "progress"
        let wrapping = scenario == "wrap" || scenario == "markdown"
        var durable = SessionSyncProjection(id: scenario)
        durable.view.status = .live
        try durable.perform(.object(["op": .string("turn.start"), "turnId": .string("t")]))
        if withProgress {
            for (id, type, role) in [("tool", "mcpToolCall", "tool"), ("note", "agentMessage", "commentary")] {
                try durable.perform(.object(["op": .string("timeline.upsert"), "itemId": .string(id),
                    "item": .object(["id": .string(id), "turnId": .string("t"), "type": .string(type),
                        "text": .string("正在整理已有信息。"), "presentationRole": .string(role),
                        "status": .string(id == "tool" ? "running" : "completed")])]))
            }
        }
        let builder = ConversationNativeRowBuilder(sessionTitle: nil, workingDirectory: nil, allowsFork: false,
                                                   forkUnavailableReason: nil, imageURL: { _ in nil })
        let history = (0..<14).map { row(id: "before-\($0)", text: "基准位置 \($0)", showsHeader: false) }
        var text = prefix + "基准"
        func rows(_ source: SessionSyncProjection, live: Bool) throws -> [AppKitChatTimelineRow] {
            var visible = source
            if live {
                try visible.perform(.object(["op": .string("timeline.upsert"), "itemId": .string("reply"),
                    "item": .object(["id": .string("reply"), "turnId": .string("t"), "type": .string("agentMessage"),
                        "text": .string(text), "status": .string("inProgress"), "presentationRole": .string("final_answer")])]))
            }
            let page = try SessionSyncPagePresentation(visible.view)
            let items = page.messages.map(CodexThreadItem.init(syncMessage:))
            let entries = projectedDetailEntries(makeChatDisplayEntriesForTurn(items), errors: .init(items: items))
            return history + entries.map { builder.nativeAppKitRow($0, expandedTurnIds: []) }
        }
        var current = try rows(durable, live: true)
        let initialIDs = current.map(\.id)
        var dock = ConversationChecklistDockProjection(rows: current)
        var revision: UInt64 = 0
        func page() -> some View {
            AppKitChatTimelineView(sessionID: scenario, rows: dock.timelineRows, scrollToBottomRevision: 0,
                contentRevision: revision, streamingTailRevision: dock.changedOnlyStreamingTail ? revision : nil,
                followsLatest: .constant(true), onToggleExpansion: { _ in }, bottomClearance: 64)
                .frame(width: 460, height: 440)
        }
        let host = NSHostingView(rootView: page())
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 460, height: 440),
                              styleMask: .borderless, backing: .buffered, defer: false)
        window.ignoresMouseEvents = true
        window.contentView = host
        window.orderBack(nil)
        defer { window.orderOut(nil); window.contentView = nil }
        await settleTimeline(in: window)
        func findTable(_ view: NSView) -> NSTableView? {
            if let list = view as? NSTableView { return list }
            return view.subviews.lazy.compactMap { findTable($0) }.first
        }
        let list = try XCTUnwrap(findTable(host))
        let clip = try XCTUnwrap(list.enclosingScrollView?.contentView)
        let trace = StreamingFrames { [self] in
            let index = prefix.isEmpty ? list.numberOfRows - history.count : 1
            guard index > 0, list.numberOfRows > index,
                  let cell = list.view(atColumn: 0, row: index, makeIfNecessary: false),
                  let body = self.textView(in: cell, identifier: "chat.timeline.body"),
                  let manager = body.layoutManager else { return nil }
            let character = (body.string as NSString).range(of: "基准").location
            guard character != NSNotFound else { return nil }
            let glyph = manager.glyphIndexForCharacter(at: character)
            let line = manager.lineFragmentRect(forGlyphAt: glyph, effectiveRange: nil)
            let location = manager.location(forGlyphAt: glyph)
            let marker = NSPoint(x: body.textContainerOrigin.x + line.minX + location.x,
                                 y: body.textContainerOrigin.y + line.minY + location.y)
            let y = body.convert(marker, to: nil).y
            var presented: CGFloat?
            if let layer = body.layer?.presentation(), let root = host.layer?.presentation() {
                presented = layer.convert(marker, to: root).y * (host.isFlipped ? -1 : 1)
            }
            return .init(glyph: y, presented: presented, height: list.rect(ofRow: 1).height,
                         spacer: list.rect(ofRow: 0).height, scroll: clip.bounds.minY)
        }
        // Screen callbacks also sample a test window behind other applications.
        let link = window.screen?.displayLink(target: trace, selector: #selector(StreamingFrames.tick))
        link?.add(to: .main, forMode: .common)
        defer { link?.invalidate() }
        try await Task.sleep(for: .milliseconds(60))
        let first = try XCTUnwrap(trace.measure())
        XCTAssertTrue((0...window.frame.height).contains(first.glyph))
        trace.samples = [first]
        var roles: [String] = []
        var edits = 0
        var layoutMS: Double = 0
        func show(live: Bool) async throws {
            let next = try rows(durable, live: live)
            let tail = try XCTUnwrap(next.last)
            XCTAssertTrue(tail.isStreamingReply)
            roles.append(tail.isCommentary ? "C" : "F")
            if next.map(\.id) != initialIDs { edits += 1 }
            dock.update(rows: next, previousRows: current)
            current = next
            revision += 1
            let start = CACurrentMediaTime()
            host.rootView = page()
            window.layoutIfNeeded()
            layoutMS += (CACurrentMediaTime() - start) * 1000
            await settleTimeline(in: window)
            try await Task.sleep(for: .milliseconds(55))
            trace.samples.append(try XCTUnwrap(trace.measure()))
        }
        for (i, chunk) in chunks.enumerated() {
            text += chunk
            try await show(live: true)
            if (scenario == "sync" || withProgress) && i == 0 {
                try durable.perform(.object(["op": .string("message.upsert"), "messageId": .string("reply"),
                    "turnId": .string("t"), "role": .string("assistant"), "phase": .string("partial"), "text": .string(text),
                    "item": .object(["type": .string("agentMessage"), "status": .string("inProgress"),
                                     "presentationRole": .string("final_answer")])]), revision: "1")
                try await show(live: false)
            } else if withProgress {
                // Active tools require a page presentation even for a compact append.
                try durable.perform(.object(["op": .string("message.append"), "messageId": .string("reply"),
                    "turnId": .string("t"), "text": .string(chunk), "baseContentRevision": .string(String(i)),
                    "contentRevision": .string(String(i + 1))]), revision: String(i + 1))
                try await show(live: false)
            }
        }
        let samples = trace.samples
        let presented = samples.compactMap(\.presented)
        if link != nil {
            XCTAssertGreaterThan(trace.ticks, 0)
            XCTAssertFalse(presented.isEmpty)
        }
        let bounce = StreamingFrames.displacement(samples.map(\.glyph), wrapping: wrapping)
        let visual = StreamingFrames.displacement(presented, wrapping: wrapping)
        let shrink = StreamingFrames.displacement(samples.map(\.height), wrapping: wrapping)
        let scroll = samples.map { abs($0.scroll) }.max() ?? 0
        let spacer = samples.map { abs($0.spacer - first.spacer) }.max() ?? 0
        print("BOTTOM \(scenario) ticks=\(trace.ticks) layers=\(presented.count) roles=\(roles.joined()) changedRows=\(edits) glyph=\(bounce) visual=\(visual) height=\(shrink) scroll=\(scroll) spacer=\(spacer) bindMs=\(layoutMS / Double(revision))")
        XCTAssertLessThanOrEqual(scroll, 1)
        XCTAssertLessThanOrEqual(spacer, 1)
        XCTAssertEqual(edits, 0)
        XCTAssertFalse(roles.contains("C"))
        XCTAssertLessThanOrEqual(bounce, 1)
        XCTAssertLessThanOrEqual(visual, 1)
        XCTAssertLessThanOrEqual(shrink, 1)
        if wrapping { XCTAssertGreaterThan(try XCTUnwrap(samples.last).height, first.height) }
    }
}
