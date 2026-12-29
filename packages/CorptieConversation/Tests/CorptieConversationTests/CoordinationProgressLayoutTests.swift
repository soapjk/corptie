#if os(macOS)
import AppKit
import SwiftUI
import Testing
import CorptieClientCore
@testable import CorptieConversation

@MainActor @Suite(.serialized)
struct CoordinationProgressLayoutTests {
    @Test func shadowHistoryReadsOnlyWhenVisibleAndConnected() throws {
        let rows = try JSONDecoder().decode(ClientCoordinationHistory.self, from: Data("""
            {"shadowRole":"summary","turns":[{"turnId":"coordination:two","bindingId":"shadow","status":"completed"},
             {"turnId":"coordination:one","bindingId":"shadow","status":"failed","reason":"120s"}]}
            """.utf8))
        var reads = 0
        func history(active: Bool = true, online: Bool = true, compact: Bool = false) -> some View {
            ShadowCoordinationHistory<ClientMessage>(compact: compact, diagnostics: [],
                online: online, active: active, current: nil) {
                reads += 1
                return rows
            }.frame(width: 360, height: 320)
        }
        let host = NSHostingView(rootView: history(active: false))
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 360, height: 320),
                              styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderBack(nil)
        defer { window.contentView = nil; window.close() }
        for (view, expected) in [(history(active: false), 0), (history(online: false), 0),
                                 (history(compact: true), 0), (history(), 1), (history(), 1)] {
            host.rootView = view
            host.layoutSubtreeIfNeeded()
            RunLoop.main.run(until: Date().addingTimeInterval(0.08))
            #expect(reads == expected)
        }
        #expect(host.fittingSize.width == 360)
    }

    @Test func requestHistoryRefreshesAtTurnStartWithoutPolling() throws {
        let preparing = try JSONDecoder().decode(ClientCoordinationHistory.self,
            from: Data(#"{"shadowRole":"request","requestStatus":"preparing","turns":[]}"#.utf8))
        let turn = #"{"turnId":"native","bindingId":"shadow","status":"running"}"#
        let running = try JSONDecoder().decode(ClientCoordinationHistory.self,
            from: Data("{\"shadowRole\":\"request\",\"requestStatus\":\"running\",\"turns\":[\(turn)]}".utf8))
        let current = try JSONDecoder().decode(ConversationExecutionTurn.self, from: Data(turn.utf8))
        var reads = 0
        func history(_ current: ConversationExecutionTurn?, width: CGFloat) -> some View {
            ShadowCoordinationHistory<ClientMessage>(compact: false, diagnostics: [],
                online: true, active: true, current: current) {
                reads += 1
                return current == nil ? preparing : running
            }.frame(width: width, height: 280)
        }
        let host = NSHostingView(rootView: history(nil, width: 280))
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 280, height: 280),
                              styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        window.orderBack(nil)
        defer { window.contentView = nil; window.close() }
        let states: [(ConversationExecutionTurn?, CGFloat, Int)] = [(nil, 280, 1), (current, 280, 2), (current, 820, 2)]
        for (turn, width, expected) in states {
            host.rootView = history(turn, width: width)
            host.layoutSubtreeIfNeeded()
            RunLoop.main.run(until: Date().addingTimeInterval(0.08))
            #expect(reads == expected)
            #expect(host.fittingSize.width == width)
        }
    }

    private func progress(count: Int = 3, summary: String = "", title: String = "恢复测试", state: String = "running", reason: String = "", sessionID: String? = nil, report: String? = nil, batch: String = "batch:test", revision: Int = 1) throws -> ClientCoordinationProgress {
        var items = (0..<count).map { ["assignmentId":"item:\($0)", "title":title, "state":state, "summary":summary, "reason":reason, "updatedAt":""] }
        if let report { items[0]["reportMessageId"] = report }
        if let sessionID {
            for index in items.indices { items[index]["sessionId"] = sessionID }
        }
        return try JSONDecoder().decode(ClientCoordinationProgress.self, from: JSONSerialization.data(withJSONObject: [
            "version":1,"batchId":batch,"parentSessionId":"session:test","revision":revision,"updatedAt":"",
            "counts":[state:count],"total":count,"items":items,"hasMore":false,"focus":"","decision":""
        ]))
    }
    @Test func resultsStayInParentAndCompletedWorkLeavesComposer() throws {
        let running = try progress(count: 1)
        let reported = try progress(count: 1, state: "idle", sessionID: "child", report: "final:release", revision: 2)
        let item = try #require(reported.items.first)
        #expect(item.statusTitle == "已回报")
        #expect(reported.destination(for: item, hasAPI: true) == .details)
        #expect(reported.destination(for: item, hasAPI: false) == .session("child"))
        let waiting = try progress(count: 1, state: "waiting_input", batch: "another")
        let values = [reported, waiting, running]
        #expect(ClientCoordinationProgress.activeBatches(values, owner: "session:test") == [waiting])
        #expect(ClientCoordinationProgress.activeBatches(values, owner: "another-owner").isEmpty)
        #expect(ClientCoordinationProgress.activeBatches([running, waiting], owner: "session:test") == [waiting, running])
        #expect(ClientCoordinationProgress.activeBatches([running, reported], owner: "session:test").isEmpty)
    }
    @Test func parentResultMetadataSurvivesLiveAndHistoricalDelivery() throws {
        let json = #"{"kind":"child_result","phase":"reported","sessionId":"parent","batchId":"release","reportId":"child-result:one","planId":"plan:one"}"#
        let event = try JSONDecoder().decode(ConversationCoordinationEvent.self, from: Data(json.utf8))
        let raw = "{\"coordinationEvent\":" + json + "}"
        #expect(ConversationCoordinationEvent(rawMetadataJSON: raw) == event)
        #expect(event.reportId == "child-result:one")
        #expect(event.planId == "plan:one")
    }
    @Test func activeBatchesShareOneCollapsedSubtaskShortcut() throws {
        let running = try progress(count: 1, title: String(repeating: "主站上线", count: 20))
        let waiting = try progress(count: 1, state: "waiting_input", batch: "another")
        func context(_ batches: [ClientCoordinationProgress], owner: String = "session:test") -> ConversationChildProgress? {
            ConversationChildProgress(activeBatches: batches, owner: owner, api: {
                Issue.record("Collapsed shortcuts must not fetch progress")
                throw CancellationError()
            }, openArtifact: { _ in }, openSession: { _ in })
        }
        #expect(context([]) == nil)
        #expect(context([running], owner: "another-owner") == nil)
        #expect(context([running])?.needsInput == false)
        let both = try #require(context([running, waiting]))
        #expect(both.isRunning && both.needsInput)
        for count in [0, 4] {
            let bar = ConversationShortcutBar(checklistBadge: "0/3", childCount: count, runningChildren: count > 0,
                noticeCount: 0, showsQuickMessages: true, childProgress: both,
                quickMessages: { _ in EmptyView() }, panel: { _, _ in EmptyView() })
            #expect(bar.visibleShortcuts == [.checklist, .children, .quick])
            for width: CGFloat in [280, 393, 820] {
                let host = NSHostingView(rootView: bar.frame(width: width))
                host.layoutSubtreeIfNeeded()
                #expect(host.fittingSize == CGSize(width: width, height: 34))
            }
        }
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
