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
        policy.observeBottom(true, keyboardChanging: true)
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
        policy.observeBottom(false, keyboardChanging: false)
        policy.endInteraction()
        #expect(!policy.followsLatest)
        policy.observeBottom(true, keyboardChanging: false)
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
        policy.observeBottom(false, keyboardChanging: false)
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
        policy.observeBottom(false, keyboardChanging: false)
        #expect(!policy.followsLatest)
        policy.observeBottom(true, keyboardChanging: false)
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
