import Foundation
import Testing
import CorptieConversation
@testable import CorptieMobileState

struct PadStandardTimelinePolicyTests {
    @MainActor @Test func resizingChatTextReplacesPreparedRowsEvenWhenTheTextIsUnchanged() async throws {
        let worker = ConversationMessageRenderer()
        let rendering = PadMessageRendering(worker: worker, motion: nil) {}
        let row = PadMessageBody()
        func request(_ typography: ConversationTypography) -> ConversationMessageRenderer.Request {
            .init(sessionID: "s", messageID: "row", text: String(repeating: "消息 Message 123。", count: 40),
                  style: .agent, typography: typography)
        }
        let initial = request(.chat(bodySize: 17))
        let larger = request(.chat(bodySize: 23))
        let original = try await worker.layout(worker.prepare(initial), width: 288)
        await row.publish(original, in: rendering)
        #expect(row.visible(for: initial, worker: worker)?.content === original.content)
        #expect(row.visible(for: larger, worker: worker) == nil)
        #expect(worker.cachedSnapshot(for: larger) == nil)
        let resized = try await worker.layout(worker.prepare(larger), width: 288)
        await row.publish(resized, in: rendering)
        #expect(row.visible(for: larger, worker: worker)?.content === resized.content)
        let oldHeight = try #require(original.fragments.first).height
        let newHeight = try #require(resized.fragments.first).height
        #expect(newHeight > oldHeight)
        #expect(!request(.chat(bodySize: 14)).belongsToSameMessage(as: request(.codexReading)))
    }

    @MainActor @Test func lateHistoryWaitsForIdleWithoutFreezingNewRepliesOrDeletes() {
        let motion = PadTimelineMotion()
        let before = ["a", "b"]
        let after = (0..<100).map { "history:\($0)" } + before + ["c"]
        motion.begin(firstRowID: before.first)
        #expect(motion.presentedIDs(before) == before)
        #expect(motion.presentedIDs(after) == ["a", "b", "c"])
        #expect(motion.presentedIDs(["b", "c"]) == ["b", "c"])
        motion.end()
        #expect(motion.presentedIDs(after) == after)
        #expect(PadStandardTimelinePolicy.prependsHistory(
            previous: ["__history__"] + before, current: ["__history__"] + after))
        #expect(!PadStandardTimelinePolicy.prependsHistory(previous: before, current: before + ["c"]))
        #expect(!PadStandardTimelinePolicy.prependsHistory(previous: ["__history__"], current: after))
        #expect(!PadStandardTimelinePolicy.prependsHistory(previous: before, current: ["x", "y", "z"]))
    }

    @MainActor @Test func coldAndStreamingBodiesStayStableUntilMotionEnds() async throws {
        let worker = ConversationMessageRenderer()
        let motion = PadTimelineMotion()
        let rendering = PadMessageRendering(worker: worker, motion: motion) {}
        let initial = ConversationMessageRenderer.Request(sessionID: "s", messageID: "row",
            text: "开始", style: .agent, typography: .codexReading)
        let append = ConversationMessageRenderer.Request(sessionID: "s", messageID: "row",
            text: initial.text + String(repeating: "长回复内容。", count: 150), style: .agent, typography: .codexReading)
        let row = PadMessageBody()
        #expect(row.visible(for: initial, worker: worker) == nil)
        motion.begin(firstRowID: "row")
        let cold = try await worker.layout(worker.prepare(initial), width: 300)
        let commit = Task { await row.publish(cold, in: rendering) }
        await Task.yield()
        // A SwiftUI re-evaluation must not pick up the worker's newer cache hit.
        #expect(row.visible(for: initial, worker: worker) == nil)
        motion.end()
        await commit.value
        let reused = PadMessageBody()
        #expect(reused.visible(for: initial, worker: worker)?.content === cold.content)
        motion.begin(firstRowID: "row")
        let long = try await worker.layout(worker.prepare(append), width: 300)
        let fragment = try #require(long.fragments.first)
        #expect(fragment.height > 600)
        let update = Task { await reused.publish(long, in: rendering) }
        await Task.yield()
        #expect(reused.visible(for: append, worker: worker)?.content === cold.content)
        // A second drag can start before the resumed task runs.
        motion.end()
        motion.begin(firstRowID: "row")
        await Task.yield()
        #expect(reused.visible(for: append, worker: worker)?.content === cold.content)
        motion.end()
        await update.value
        #expect(reused.visible(for: append, worker: worker)?.content === long.content)
        #expect(reused.visible(for: initial, worker: worker) == nil)
    }

    @MainActor @Test func recycledRowCancelsPendingPublicationEvenDuringAnOngoingDrag() async throws {
        let worker = ConversationMessageRenderer()
        let motion = PadTimelineMotion()
        let rendering = PadMessageRendering(worker: worker, motion: motion) {
            Issue.record("A cancelled row must never capture the reading position")
        }
        let row = PadMessageBody()
        let request = ConversationMessageRenderer.Request(sessionID: "s", messageID: "a",
            text: "旧消息", style: .agent, typography: .codexReading)
        #expect(row.visible(for: request, worker: worker) == nil)
        let result = try await worker.layout(worker.prepare(request), width: 300)
        motion.begin(firstRowID: "a")
        let old = Task { await row.publish(result, in: rendering) }
        await Task.yield()
        old.cancel()
        await old.value
        #expect(motion.active)
        motion.end()
        #expect(row.visible(for: request, worker: worker) == nil)
    }

    @MainActor @Test func heldTailPublishesNewestRevisionOnly() async throws {
        let worker = ConversationMessageRenderer(premeasureAgentText: false)
        let row = PadMessageBody()
        let motion = PadTimelineMotion()
        var commits = 0
        let rendering = PadMessageRendering(worker: worker, motion: motion) { commits += 1 }
        func snapshot(_ text: String) async throws -> ConversationMessageRenderer.Snapshot {
            try await worker.layout(worker.prepare(.init(sessionID: "one", messageID: "reply",
                text: text, style: .agent, typography: .codexReading)), width: 337)
        }
        let first = try await snapshot("开头")
        await row.publish(first, in: rendering)
        let stale = try await snapshot("开头 + 1")
        let newest = try await snapshot("开头 + 1 + 2")
        let request = newest.content.request
        motion.setHeldTail("tail")
        let superseded = Task { await row.publish(stale, in: rendering, holding: "tail") }
        await Task.yield()
        superseded.cancel()
        await superseded.value
        let current = Task { await row.publish(newest, in: rendering, holding: "tail") }
        await Task.yield()
        #expect(commits == 1)
        #expect(row.visible(for: request, worker: worker)?.content === first.content)
        await motion.waitUntilIdle(holding: "other")
        motion.begin(firstRowID: "first")
        motion.setHeldTail(nil)
        await Task.yield()
        #expect(commits == 1)
        motion.end()
        await current.value
        #expect(commits == 2)
        #expect(row.visible(for: request, worker: worker)?.content === newest.content)
        #expect(row.visible(for: .init(sessionID: "two", messageID: "reply", text: request.text,
            style: .agent, typography: .codexReading), worker: worker) == nil)
        #expect(row.visible(for: .init(sessionID: "one", messageID: "reply", text: "完全替换",
            style: .agent, typography: .codexReading), worker: worker) == nil)
    }

    @MainActor @Test func terminalStatusReleasesHeldTail() async throws {
        for status in ["running", "inProgress", "in_progress", "streaming"] {
            #expect(PadMessageBody.isStreaming(turnStatus: status, status: nil))
            #expect(PadMessageBody.isStreaming(turnStatus: "running", status: status))
        }
        for status in ["completed", "failed", "cancelled", "interrupted"] {
            #expect(!PadMessageBody.isStreaming(turnStatus: status, status: "running"))
            #expect(!PadMessageBody.isStreaming(turnStatus: "running", status: status))
        }
        #expect(!PadMessageBody.isStreaming(turnStatus: nil, status: "streaming"))
        let worker = ConversationMessageRenderer()
        let motion = PadTimelineMotion()
        let rendering = PadMessageRendering(worker: worker, motion: motion) {}
        let row = PadMessageBody()
        let request = ConversationMessageRenderer.Request(sessionID: "s", messageID: "r",
            text: "状态结束时正文未变", style: .agent, typography: .codexReading)
        #expect(row.visible(for: request, worker: worker) == nil)
        let snapshot = try await worker.layout(worker.prepare(request), width: 337)
        motion.setHeldTail("r")
        let waiting = Task { await row.publish(snapshot, in: rendering, holding: "r") }
        await Task.yield()
        #expect(row.visible(for: request, worker: worker) == nil)
        waiting.cancel()
        await waiting.value
        let terminal = PadMessageBody.isStreaming(turnStatus: "completed", status: nil)
        try #require(!terminal)
        await row.publish(snapshot, in: rendering, holding: terminal ? "r" : nil)
        #expect(row.visible(for: request, worker: worker)?.content === snapshot.content)
        motion.setHeldTail(nil)
    }

    private func geometry(_ height: CGFloat, _ offset: CGFloat, viewport: CGFloat = 710) -> PadNativeTimelineGeometry {
        .init(contentHeight: height, viewportHeight: viewport, topInset: 0, bottomInset: 0, offset: offset)
    }
    @Test func stationaryStreamWaitsForBothBottomReportsAndAVisibleReply() {
        var policy = PadStandardTimelinePolicy()
        let viewport = CGRect(x: 0, y: 0, width: 390, height: 710)
        let reply = CGRect(x: 16, y: -1298, width: 358, height: 2000)
        let bottom = geometry(3000, 2290)
        policy.observeBottom(false, keyboardChanging: false)
        policy.contentChanged()
        #expect(policy.followsLatest)
        #expect(!policy.tailIsSettled(bottom, frame: reply, viewport: viewport))
        policy.observeBottom(true, keyboardChanging: false)
        #expect(!policy.tailIsSettled(geometry(3000, 2200), frame: reply, viewport: viewport))
        #expect(!policy.tailIsSettled(bottom, frame: nil, viewport: viewport))
        #expect(!policy.tailIsSettled(bottom, frame: reply.offsetBy(dx: 0, dy: -710), viewport: viewport))
        #expect(policy.tailIsSettled(bottom, frame: reply, viewport: viewport))
        #expect(policy.followsLatest)
    }

    @Test func missingRowsRecoverByReadingIntentWithoutClearingUnread() {
        let ids = ["__history__", "old", "reading", "latest"]
        var policy = PadStandardTimelinePolicy()
        func target(_ bookmark: String?, visible: String? = nil) -> String? {
            policy.recoveryTarget(ids: ids, bookmarkID: bookmark, visibleID: visible)
        }
        #expect(policy.recoveryTarget(ids: [], bookmarkID: nil, visibleID: nil) == nil)
        #expect(policy.recoveryTarget(ids: ["__history__"], bookmarkID: nil, visibleID: nil) == nil)
        #expect(target("old") == "latest")
        policy.beginInteraction(bottom: true)
        #expect(target("reading") == nil)
        policy.endInteraction(bottom: false)
        policy.contentChanged()
        policy.observeBottom(true, keyboardChanging: false)
        #expect(target("reading", visible: "old") == "reading")
        #expect(target("removed", visible: "old") == "old")
        #expect(target(nil, visible: "__history__") == nil)
        #expect(target("removed") == nil)
        #expect(!policy.followsLatest && policy.unreadBelow)
        policy.begin(saved: .init(followsLatest: false, entryID: "reading", minY: -200))
        #expect(target("reading") == "reading")
        #expect(target("unloaded", visible: "latest") == nil)
        policy.jump()
        #expect(target("reading") == "latest")
    }

    @Test func passiveShrinkAndRecoveryKeepHistory() {
        var policy = PadStandardTimelinePolicy()
        let before = geometry(3246, 1936)
        let compressed = geometry(2476, 1766)
        let recovered = geometry(3688, 1936)
        policy.beginInteraction(bottom: before.isAtBottom)
        policy.endInteraction(bottom: false)
        for (count, sample) in [(12, compressed), (13, recovered)] {
            policy.contentChanged()
            policy.observeBottom(sample.isAtBottom, keyboardChanging: false)
            #expect(policy.atBottom == (count == 12))
            #expect(!policy.followsLatest && policy.unreadBelow)
        }
        #expect(!PadStandardTimelinePolicy.confirmsBottom(after: before, now: compressed))
        #expect(!PadStandardTimelinePolicy.confirmsBottom(after: before, now: geometry(3246, 2546, viewport: 700)))
    }
    @Test func passiveBottomDoesNotClearUnread() {
        var policy = PadStandardTimelinePolicy()
        policy.beginInteraction(bottom: false)
        policy.endInteraction()
        policy.contentChanged()
        policy.observeBottom(true, keyboardChanging: false)
        policy.beginInteraction(bottom: true)
        policy.endInteraction(bottom: true, userReachedBottom: false)
        #expect(!policy.followsLatest && policy.unreadBelow)
        policy.beginInteraction(bottom: false)
        policy.endInteraction(bottom: true, userReachedBottom: true)
        #expect(policy.followsLatest && !policy.unreadBelow)
    }
    @Test func bottomBounceWithoutGeometryCallbackKeepsFollowingThroughKeyboardChange() {
        var policy = PadStandardTimelinePolicy()
        policy.beginInteraction(bottom: true)
        // Bottom remains true, so Equatable geometry emits no new callback.
        #expect(policy.followsLatest)
        policy.observeBottom(false, keyboardChanging: true)
        policy.endInteraction(bottom: false, keyboardChanging: true)
        #expect(policy.followsLatest)
    }
    @Test func manuallyReachingBottomRestoresFollowingDuringKeyboardTransition() {
        var policy = PadStandardTimelinePolicy()
        policy.beginInteraction(bottom: false)
        #expect(!policy.followsLatest)
        policy.observeBottom(true, keyboardChanging: true, source: .gesture)
        #expect(policy.followsLatest)
        policy.endInteraction(bottom: true, keyboardChanging: true)
        #expect(policy.followsLatest)
    }
    @Test func idleBottomRestoresFollowingEvenWithoutFinalGeometryCallback() {
        var policy = PadStandardTimelinePolicy()
        policy.beginInteraction(bottom: false)
        policy.endInteraction(bottom: true, keyboardChanging: true)
        #expect(policy.followsLatest)
    }
    @Test func explicitJumpSurvivesLateGeometryAndIdleCallbacks() {
        var policy = PadStandardTimelinePolicy()
        policy.beginInteraction(bottom: false)
        policy.jump()
        policy.observeBottom(false, keyboardChanging: false)
        policy.endInteraction(bottom: false)
        #expect(policy.followsLatest)
        policy.observeBottom(true, keyboardChanging: false)
        #expect(policy.followsLatest && policy.atBottom)
    }
    @Test func lateBottomGeometryResumesFollowingAfterIdle() {
        var policy = PadStandardTimelinePolicy()
        policy.beginInteraction()
        policy.observeBottom(false, keyboardChanging: false, source: .gesture)
        policy.endInteraction()
        #expect(!policy.followsLatest)
        let end = geometry(3246, 2534)
        let arrived = geometry(3246, 2536)
        #expect(PadStandardTimelinePolicy.confirmsBottom(after: end, now: arrived))
        #expect(!PadStandardTimelinePolicy.confirmsBottom(after: end, now: geometry(3245, 2536)))
        policy.observeBottom(true, keyboardChanging: false, source: .finalGesturePosition)
        #expect(policy.followsLatest)
        policy.contentChanged()
        policy.observeBottom(false, keyboardChanging: false)
        #expect(policy.followsLatest && !policy.unreadBelow)
    }
    @Test func idleUsesCurrentGeometryAndCannotOverrideExplicitJump() {
        var policy = PadStandardTimelinePolicy()
        policy.beginInteraction()
        policy.observeBottom(false, keyboardChanging: false)
        policy.endInteraction(bottom: true)
        #expect(policy.followsLatest && policy.atBottom)
        policy.jump()
        policy.endInteraction(bottom: false)
        #expect(policy.followsLatest)
    }
    @Test func keyboardIntermediateGeometryDoesNotChangeReadingIntent() {
        var policy = PadStandardTimelinePolicy()
        policy.beginInteraction()
        policy.observeBottom(true, keyboardChanging: false)
        policy.observeBottom(false, keyboardChanging: true)
        policy.endInteraction(bottom: false, keyboardChanging: true)
        #expect(policy.followsLatest)
        policy.observeBottom(true, keyboardChanging: false)
        #expect(policy.followsLatest)
        policy.beginInteraction()
        policy.endInteraction(bottom: false)
        policy.observeBottom(true, keyboardChanging: true)
        #expect(!policy.followsLatest)
    }
    @Test func restoringHistoryDoesNotResumeFollowingOnTemporaryBottomGeometry() {
        var policy = PadStandardTimelinePolicy()
        policy.begin(saved: .init(followsLatest: false, entryID: "old", minY: 0))
        policy.observeBottom(true, keyboardChanging: false)
        #expect(!policy.followsLatest)
        policy.restored()
        policy.observeBottom(false, keyboardChanging: false)
        policy.contentChanged()
        #expect(!policy.followsLatest && policy.unreadBelow)
    }
    @Test func historyIsNotPulledByNewMessagesAndExplicitJumpOverridesIt() {
        var policy = PadStandardTimelinePolicy()
        policy.beginInteraction()
        policy.observeBottom(false, keyboardChanging: false, source: .gesture)
        policy.contentChanged()
        #expect(!policy.followsLatest && policy.unreadBelow)
        #expect(policy.showsJump(hasMessages: true, keyboardVisible: false, keyboardChanging: false))
        policy.jump()
        #expect(policy.followsLatest && !policy.interacting && !policy.unreadBelow)
        policy.observeBottom(true, keyboardChanging: false)
        #expect(!policy.showsJump(hasMessages: true, keyboardVisible: false, keyboardChanging: false))
    }
    @Test func keyboardChangesDoNotChangeReadingIntent() {
        var policy = PadStandardTimelinePolicy()
        policy.observeBottom(false, keyboardChanging: true)
        #expect(policy.followsLatest)
        #expect(!policy.showsJump(hasMessages: true, keyboardVisible: true, keyboardChanging: false))
        #expect(!policy.showsJump(hasMessages: true, keyboardVisible: false, keyboardChanging: true))
    }
    @Test func bottomTouchPreservesFollowingAndLeavingBottomSuspendsIt() {
        var policy = PadStandardTimelinePolicy()
        policy.beginInteraction()
        #expect(policy.followsLatest)
        policy.observeBottom(false, keyboardChanging: false, source: .gesture)
        #expect(!policy.followsLatest)
        policy.observeBottom(true, keyboardChanging: false, source: .gesture)
        policy.endInteraction()
        #expect(policy.followsLatest)
        policy.beginInteraction(); policy.observeBottom(false, keyboardChanging: false)
        policy.jump(); policy.endInteraction()
        #expect(policy.followsLatest, "An idle callback must not cancel an explicit jump")
    }
    @Test func systemVisibleBoundaryAndBounceDetermineBottom() {
        #expect(!PadStandardTimelinePolicy.bottomReached(visibleBottom: 700, contentHeight: 1000))
        #expect(PadStandardTimelinePolicy.bottomReached(visibleBottom: 1000, contentHeight: 1000))
        #expect(PadStandardTimelinePolicy.bottomReached(visibleBottom: 1040, contentHeight: 1000))
        #expect(!PadStandardTimelinePolicy.bottomReached(visibleBottom: .infinity, contentHeight: 1000))
    }
    @Test func restoringIsCancelledByUserInteraction() {
        var policy = PadStandardTimelinePolicy()
        policy.begin(saved: .init(followsLatest: false, entryID: "history", minY: -50))
        #expect(policy.restoring && !policy.followsLatest)
        policy.beginInteraction()
        #expect(!policy.restoring)
    }
    @Test func bookmarkAlignmentUsesLocalRowGeometryNotGlobalEstimatedOffset() {
        let anchor = PadStandardTimelinePolicy.restorationAnchor(minY: -50, viewportHeight: 600, rowHeight: 200)
        #expect(anchor == -0.125)
        #expect(PadStandardTimelinePolicy.restorationAnchor(minY: 0, viewportHeight: 600, rowHeight: 600) == nil)
    }
}
