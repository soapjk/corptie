#if os(macOS)
import AppKit
import SwiftUI
import Testing
import CorptieClientCore
@testable import CorptieConversation

@MainActor @Suite(.serialized)
struct CoordinationProgressLayoutTests {
    private func progress(count: Int = 3, summary: String = "", title: String = "恢复测试", state: String = "running", reason: String = "", sessionID: String? = nil) throws -> ClientCoordinationProgress {
        var items = (0..<count).map { ["assignmentId":"item:\($0)", "title":title, "state":state, "summary":summary, "reason":reason, "updatedAt":""] }
        if let sessionID {
            for index in items.indices { items[index]["sessionId"] = sessionID }
        }
        return try JSONDecoder().decode(ClientCoordinationProgress.self, from: JSONSerialization.data(withJSONObject: [
            "version":1,"batchId":"batch:test","parentSessionId":"session:test","revision":1,"updatedAt":"",
            "counts":[state:count],"total":count,"items":items,"hasMore":false,"focus":"","decision":""
        ]))
    }
    @Test func singleItemOpensItsSessionOrMeaningfulDetailsOnly() throws {
        for state in ["running", "queued"] {
            let linked = try progress(count: 1, state: state, sessionID: "session:child")
            let plain = try progress(count: 1, state: state)
            #expect(linked.destination(for: linked.items[0], hasAPI: true) == .session("session:child"))
            #expect(plain.destination(for: plain.items[0], hasAPI: true) == .none)
        }
        let blocked = try progress(count: 1, state: "blocked", reason: "需要提供工作区")
        #expect(blocked.destination(for: blocked.items[0], hasAPI: true) == .details)
    }
    private func height(_ value: ClientCoordinationProgress, width: CGFloat = 600) -> CGFloat {
        let host = NSHostingView(rootView: CoordinationProgressCard(progress: value, openSession: { _ in }).frame(width: width))
        host.layoutSubtreeIfNeeded()
        return host.fittingSize.height
    }
    @Test func threePlainRowsShrinkAndHiddenRowsNeverReserveSpace() throws {
        let three = height(try progress())
        #expect(three > 70 && three < 180)
        #expect(abs(height(try progress(count: 100)) - height(try progress(count: 4))) < 1)
        #expect(abs(height(try progress(summary: " \n ")) - three) < 1)
    }
    @Test func onlyAnInputRequestCountsAsUserAction() throws {
        for state in ["needs_attention", "blocked", "paused", "waiting_dependency", "waiting_input"] {
            let value = try progress(count: 1, state: state)
            let item = try #require(value.items.first)
            #expect(item.requiresAttention == (state == "waiting_input"))
            #expect(value.waitingForInputCount == (state == "waiting_input" ? 1 : 0))
            #expect(item.hasBlockerDetails)
            if state == "needs_attention" { #expect(item.statusTitle == "待核验") }
        }
    }
    @Test func narrowCardGrowsForActualText() throws {
        let short = height(try progress(count: 1), width: 280)
        let wrapped = height(try progress(count: 1, summary: "实际进展" + String(repeating: "较长的进展说明", count: 15), title: String(repeating: "恢复测试", count: 12)), width: 280)
        #expect(wrapped > short)
        #expect(wrapped < 200)
    }
    @Test func blockingReasonAndReviewStateRemainDistinct() throws {
        let item = try #require(progress(count: 1, summary: "旧进度", state: "blocked", reason: "需要提供工作区").items.first)
        #expect(item.previewSummary == "需要提供工作区")
        #expect(item.statusTitle == "受阻")
        #expect(try progress(count: 1, state: "needs_review").items.first?.statusTitle == "空闲")
        #expect(try progress(count: 1, state: "future").items.first?.statusTitle == "状态待确认")
    }
}
#endif
