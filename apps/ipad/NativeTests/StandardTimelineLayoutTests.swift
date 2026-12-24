import XCTest
import SwiftUI
import UIKit
import CorptieConversation
@testable import CorptieMobile

/// Native layout checks supplement, but never replace, real finger UI tests.
@MainActor final class StandardTimelineLayoutTests: XCTestCase {
    private var window: UIWindow!
    private var host: UIHostingController<PadStandardTimeline<AnyView, AnyView>>!
    private var scroll: UIScrollView?
    private var handle = PadNativeTimelineHandle()
    private var frames: [String: CGRect] = [:]
    private weak var watchedText: UITextView?
    private var character = 0
    private var positions: [CGFloat] = []
    private let imageStore = PadMessageImageStore()

    /// Simulate a mounted target losing its geometry during a same-ID update.
    /// Repeating a scroll request alone cannot revive this instance.
    private struct InterruptedReply: View {
        let interrupted: Bool
        let onLoss: () -> Void
        @State private var collapsed = false
        var body: some View {
            Text("Streaming reply")
                .frame(height: collapsed ? 0 : 1400, alignment: .bottom)
                .clipped()
                .onChange(of: interrupted) {
                    collapsed = true
                    onLoss()
                }
        }
    }
    private var lostReply = false
    private func input(count: Int = 180, height: CGFloat? = nil, first: Int = 0, ready: Bool = true,
                       omitting: Int? = nil,
                       interrupted: Bool? = nil,
                       latest: ConversationMessageRenderer.Snapshot? = nil,
                       keyboard: PadKeyboardViewport = .init(),
                       saved: PadTimelineReadingPosition? = nil) -> PadNativeTimeline<AnyView, AnyView> {
        .init(ids: (first..<count).compactMap { $0 == omitting ? nil : "row:\($0)" }, versions: [:], ready: ready,
            savedPosition: saved, jumpRevision: 0, keyboard: keyboard, handle: handle,
            imageStore: imageStore, dynamicTypeSize: .large,
            row: { id, width in
                let index = Int(id.split(separator: ":").last!)!
                if let interrupted {
                    return AnyView(InterruptedReply(interrupted: interrupted) { self.lostReply = true })
                }
                if index == count - 1, let latest, let fragment = latest.fragments.last {
                    return AnyView(PadMessageText(text: latest.content.request.text, fromUser: false,
                        boundary: fragment.boundary, animatedMessageID: id, prepared: fragment,
                        preparedWidth: latest.width).frame(width: width - 24)
                        .frame(height: height, alignment: .top))
                }
                return AnyView(Text(id).frame(width: width,
                    height: index == count - 1 ? (height ?? 120) : CGFloat(40 + index % 7 * 35)))
            }, composer: AnyView(Text("Composer").frame(height: 70)),
            onScrollView: { self.scroll = $0 }, onNearTop: { _, _, _ in }, onSave: { _ in },
            onUserInteraction: {}, onVisibleFrames: { frames, _ in self.frames = frames })
    }
    private func start(first: Int = 0, ready: Bool = true) async throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        host = UIHostingController(rootView: PadStandardTimeline(input: input(first: first, ready: ready), contentRevision: 1))
        window = UIWindow(windowScene: scene)
        window.rootViewController = host
        window.makeKeyAndVisible()
        await settle()
        XCTAssertNotNil(scroll, "Passive attachment must discover the real system scroll view")
    }
    private func settle() async {
        for _ in 0..<12 {
            window.layoutIfNeeded(); host.view.layoutIfNeeded()
            try? await Task.sleep(for: .milliseconds(25))
        }
    }
    private func assertBottom(file: StaticString = #filePath, line: UInt = #line) throws {
        let scroll = try XCTUnwrap(scroll)
        let maximum = max(-scroll.adjustedContentInset.top,
            scroll.contentSize.height - scroll.bounds.height + scroll.adjustedContentInset.bottom)
        XCTAssertEqual(scroll.contentOffset.y, maximum, accuracy: 2, file: file, line: line)
        XCTAssertFalse(handle.showsJump, file: file, line: line)
        XCTAssertNotNil(frames["row:179"], "Actual tail must be realized", file: file, line: line)
        if let tail = frames["row:179"] {
            let readingHeight = scroll.bounds.height - scroll.adjustedContentInset.top - scroll.adjustedContentInset.bottom
            XCTAssertEqual(tail.maxY + 8, readingHeight, accuracy: 2,
                "The actual card, not only estimated content size, must dock", file: file, line: line)
        }
    }
    func testInitialAndOneExplicitJumpUseRealSystemBottom() async throws {
        try await start(); try assertBottom()
        // A system ScrollPosition request is a valid native layout check.
        // Direct setContentOffset is not a real SwiftUI finger interaction.
        handle.scrollToEntry?("row:10")
        await settle()
        XCTAssertTrue(handle.showsJump)
        handle.jump?(); await settle(); try assertBottom()
    }
    func testImageGeometryPublicationWaitsForScrollbarInteractionToEnd() async throws {
        try await start()
        var commits = 0
        XCTAssertNotNil(imageStore.commitGeometry)
        handle.scrollbarInteraction?(true)
        imageStore.commitGeometry? { commits += 1 }
        XCTAssertEqual(commits, 0)
        handle.scrollbarInteraction?(false)
        await settle()
        XCTAssertEqual(commits, 1)
    }
    func testTailGrowthAndViewportResizeRemainAtBottom() async throws {
        try await start()
        host.rootView = PadStandardTimeline(input: input(height: 260), contentRevision: 2)
        await settle(); try assertBottom()
        for height in [CGFloat(520), 852] {
            window.frame.size.height = height
            await settle(); try assertBottom()
        }
    }

    func testMissingReplyRecoversWhileOffsetAlreadyReportsBottom() async throws {
        try await start(first: 179)
        host.rootView = PadStandardTimeline(input: input(first: 179, interrupted: false), contentRevision: 2)
        await settle()
        try assertBottom()
        host.rootView = PadStandardTimeline(input: input(first: 179, interrupted: true), contentRevision: 3)
        await settle()
        XCTAssertTrue(lostReply)
        XCTAssertEqual(try XCTUnwrap(frames["row:179"]).height, 1400, accuracy: 1)
        try assertBottom()
        XCTAssertTrue(try XCTUnwrap(handle.currentPosition?()).followsLatest)
    }
    func testThumbReadingIntentAllowsHistoryWithoutSizeChangeFollowing() async throws {
        try await start()
        handle.scrollbarInteraction?(true)
        await settle()
        handle.scrollToOffset?(500)
        await settle()
        XCTAssertTrue(handle.showsJump)
        handle.scrollbarInteraction?(false)
        handle.jump?(); await settle(); try assertBottom()
    }
    func testExplicitJumpInterruptsInFlightNativeScrollingWithoutWaiting() async throws {
        try await start()
        handle.scrollToEntry?("row:10"); await settle()
        let scroll = try XCTUnwrap(scroll)
        let start = scroll.contentOffset.y
        let target = start + 600
        scroll.setContentOffset(CGPoint(x: 0, y: target), animated: true)
        try await Task.sleep(for: .milliseconds(40))
        XCTAssertGreaterThan(scroll.contentOffset.y, start, "Exercise actual in-flight native motion")
        XCTAssertLessThan(scroll.contentOffset.y, target, "Jump must occur before motion finishes")
        handle.jump?()
        await settle(); try assertBottom()
        // A stale native animation must not move the viewport back to history.
        try await Task.sleep(for: .milliseconds(400))
        try assertBottom()
        XCTAssertTrue(scroll.panGestureRecognizer.isEnabled)
    }
    func testPrependingOneHundredRowsKeepsThePartiallyVisibleReadingPosition() async throws {
        try await start(first: 100)
        handle.scrollToEntry?("row:120")
        await settle()
        let scroll = try XCTUnwrap(scroll)
        handle.scrollbarInteraction?(true)
        handle.scrollToOffset?(scroll.contentOffset.y + 18)
        await settle()
        handle.scrollbarInteraction?(false)
        await settle()
        let before = try XCTUnwrap(handle.currentPosition?())
        XCTAssertEqual(before.entryID, "row:120")
        XCTAssertEqual(before.minY, -18, accuracy: 3)
        host.rootView = PadStandardTimeline(input: input(), contentRevision: 1)
        await settle()
        let after = try XCTUnwrap(handle.currentPosition?())
        XCTAssertEqual(after.entryID, before.entryID)
        XCTAssertEqual(after.minY, before.minY, accuracy: 3)
    }

    private func readNearTail() async throws -> ConversationMessageRenderer.Snapshot {
        try await start()
        window.frame.size.height = 568
        let scroll = try XCTUnwrap(scroll)
        let worker = ConversationMessageRenderer(premeasureAgentText: false)
        let request = ConversationMessageRenderer.Request(sessionID: "test", messageID: "row:179",
            text: LongReplySample.body(dividers: 1), style: .agent, typography: .chat(bodySize: 14))
        let width = scroll.bounds.width - 2 * PadTimelineLayoutMetrics.horizontalMargin - 24
        let latest = try await worker.layout(worker.prepare(request), width: width)
        host.rootView = PadStandardTimeline(input: input(latest: latest), contentRevision: 2)
        await settle()
        handle.scrollbarInteraction?(true)
        handle.scrollToOffset?(scroll.contentOffset.y - 300)
        await settle()
        handle.scrollbarInteraction?(false)
        await settle()
        XCTAssertEqual(handle.currentPosition?()?.entryID, "row:179")
        return latest
    }

    // A lazy stack can temporarily publish no row frames in one layout pass.
    // Check the same typeset character at display refreshes instead.
    private func watchLine() throws -> CADisplayLink {
        let scroll = try XCTUnwrap(scroll)
        let text = try XCTUnwrap(LongReplySample.find(scroll))
        let visible = text.convert(scroll.bounds.insetBy(dx: 0, dy: 70), from: scroll)
        character = try XCTUnwrap(PadMessageText.Coordinator.captureLine(in: text, visible: visible)).character
        watchedText = text
        sampleLine()
        let link = CADisplayLink(target: self, selector: #selector(sampleLine))
        link.add(to: .main, forMode: .common)
        return link
    }
    @objc private func sampleLine() {
        guard let scroll else { return }
        if watchedText?.window == nil { watchedText = LongReplySample.find(scroll) }
        guard let view = watchedText, let y = PadMessageText.Coordinator.lineTop(in: view, utf16Index: character) else {
            positions.append(.infinity)
            return
        }
        let layer = view.layer.presentation() ?? view.layer
        positions.append(layer.convert(CGPoint(x: 0, y: y), to: nil).y)
    }

    private func assertLineStayedStill() throws {
        XCTAssertGreaterThan(positions.count, 2)
        let startY = try XCTUnwrap(positions.first)
        let worst = try XCTUnwrap(positions.map { abs($0 - startY) }.max())
        XCTAssertLessThanOrEqual(worst, 1)
    }

    func testTransientShrinkKeepsVisibleText() async throws {
        let latest = try await readNearTail()
        let link = try watchLine()
        defer { link.invalidate() }
        // 300 pt below the reader, then 170 pt inside the viewport.
        let shortened = try XCTUnwrap(frames["row:179"]).height - 470
        host.rootView = PadStandardTimeline(input: input(height: shortened, latest: latest), contentRevision: 3)
        window.layoutIfNeeded()
        try await Task.sleep(for: .milliseconds(34))
        XCTAssertEqual(try XCTUnwrap(frames["row:179"]).height, shortened, accuracy: 1)
        host.rootView = PadStandardTimeline(input: input(latest: latest), contentRevision: 4)
        await settle()
        XCTAssertEqual(handle.currentPosition?()?.entryID, "row:179")
        XCTAssertTrue(handle.hasNewMessagesBelow)
        try assertLineStayedStill()
    }

    func testChangingRowBeforeLongReplyKeepsItsReadingOffset() async throws {
        let latest = try await readNearTail()
        let id = "row:179"
        let startY = try XCTUnwrap(frames[id]).minY
        let link = try watchLine()
        defer { link.invalidate() }
        XCTAssertLessThan(startY, -100)
        for (index, omitted) in [Int?(178), nil].enumerated() {
            var next = input(omitting: omitted, latest: latest)
            next.bottomOverlayHeight = 34
            host.rootView = PadStandardTimeline(input: next, contentRevision: UInt64(index + 3))
            await settle()
            XCTAssertEqual(handle.currentPosition?()?.entryID, id)
            XCTAssertEqual(try XCTUnwrap(frames[id]).minY, startY, accuracy: 1)
        }
        try assertLineStayedStill()
    }

    func testPermanentRemovalReleasesReadingExtent() async throws {
        _ = try await readNearTail()
        host.rootView = PadStandardTimeline(input: input(height: 100), contentRevision: 3)
        await settle()
        try assertBottom()
        XCTAssertEqual(handle.currentPosition?()?.followsLatest, false)
        XCTAssertTrue(handle.hasNewMessagesBelow)
        host.rootView = PadStandardTimeline(input: input(count: 179), contentRevision: 4)
        await settle()
        XCTAssertNotEqual(handle.currentPosition?()?.entryID, "row:179")
        XCTAssertEqual(handle.currentPosition?()?.followsLatest, false)
        handle.scrollbarInteraction?(true)
        let scroll = try XCTUnwrap(scroll)
        handle.scrollToOffset?(scroll.contentSize.height - scroll.bounds.height + scroll.adjustedContentInset.bottom)
        await settle()
        handle.scrollbarInteraction?(false)
        XCTAssertEqual(handle.currentPosition?()?.followsLatest, true)
    }

    func testLatestTextClearsShortcuts() async throws {
        try await start()
        let scroll = try XCTUnwrap(scroll)
        let worker = ConversationMessageRenderer(premeasureAgentText: false)
        let text = LongReplySample.body(dividers: 24)
        for (index, overlay) in [CGFloat(0), 34, 122, 34].enumerated() {
            let request = ConversationMessageRenderer.Request(sessionID: "test", messageID: "row:179",
                text: text, style: .agent, typography: .chat(bodySize: index < 2 ? 14 : 19))
            let width = scroll.bounds.width - 2 * PadTimelineLayoutMetrics.horizontalMargin - 24
            let latest = try await worker.layout(worker.prepare(request), width: width)
            let keyboard = PadKeyboardViewport(isVisible: index == 2, isChanging: false, revision: UInt64(index))
            var next = input(latest: latest, keyboard: keyboard)
            next.bottomOverlayHeight = overlay
            window.frame.size.height = keyboard.isVisible ? 520 : 852
            host.rootView = PadStandardTimeline(input: next, contentRevision: UInt64(index + 2))
            await settle()
            try LongReplySample.assertVisible(in: scroll, overlay: overlay)
            let bottom = scroll.bounds.height - scroll.adjustedContentInset.top - scroll.adjustedContentInset.bottom
            XCTAssertEqual(try XCTUnwrap(frames["row:179"]).maxY + max(overlay, 8), bottom, accuracy: 2)
        }
    }

    func testLateInitialBookmarkCannotOverrideAReaderGesture() async throws {
        try await start(ready: false)
        handle.scrollbarInteraction?(true)
        handle.scrollToOffset?(800)
        await settle()
        handle.scrollbarInteraction?(false)
        await settle()
        let before = try XCTUnwrap(handle.currentPosition?())
        let stale = PadTimelineReadingPosition(followsLatest: false, entryID: "row:120", minY: 0)
        host.rootView = PadStandardTimeline(input: input(saved: stale), contentRevision: 1)
        await settle()
        let after = try XCTUnwrap(handle.currentPosition?())
        XCTAssertNotEqual(before.entryID, stale.entryID)
        XCTAssertEqual(after.entryID, before.entryID)
        XCTAssertEqual(after.minY, before.minY, accuracy: 3)
    }

    func testLocalRowBookmarkSurvivesNewHostingTree() async throws {
        try await start()
        handle.scrollToEntry?("row:120"); await settle()
        let bookmark = try XCTUnwrap(handle.currentPosition?())
        let id = try XCTUnwrap(bookmark.entryID)
        XCTAssertFalse(bookmark.followsLatest)
        let y = try XCTUnwrap(frames[id]).minY
        host = UIHostingController(rootView: PadStandardTimeline(input: input(saved: bookmark), contentRevision: 1))
        window.rootViewController = host
        await settle()
        XCTAssertEqual(try XCTUnwrap(frames[id]).minY, y, accuracy: 3)
        XCTAssertTrue(handle.showsJump)
    }
    override func tearDown() async throws {
        await MainActor.run {
            window?.isHidden = true
            window?.rootViewController = nil
            window = nil
            host = nil
            scroll = nil
            frames = [:]
        }
        try await super.tearDown()
    }
}
