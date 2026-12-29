import Foundation
import Testing
@testable import CorptieClientCore

@Suite("Coordination progress contract")
struct CoordinationProgressTests {
    @Test func requestPreparationAndNativeTurnsRemainDistinct() throws {
        func history(_ json: String) throws -> ClientCoordinationHistory {
            try JSONDecoder().decode(ClientCoordinationHistory.self, from: Data(json.utf8))
        }
        let preparing = try history(#"{"shadowRole":"request","requestStatus":"preparing","turns":[]}"#)
        #expect(preparing.requestStatus == "preparing")
        #expect(preparing.turns.isEmpty)
        let running = try history(#"{"shadowRole":"request","requestStatus":"running","turns":[{"bindingId":"a","turnId":"native","status":"running"}]}"#)
        #expect(running.shadowRole == "request")
        #expect(running.turns.first?.turnId == "native")
        let previous = try history(#"{"turns":[]}"#)
        #expect(previous.shadowRole == nil)
        #expect(previous.requestStatus == nil)
    }

    @Test func shadowHistoryPreservesDiagnosticsAndSeparatesBindings() throws {
        let turns = try JSONDecoder().decode([ClientCoordinationTurn].self, from: Data("""
        [{"bindingId":"one","turnId":"coordination:a","status":"failed","failureCode":"CHECKLIST_CONTINUATION_RETIRED"},
         {"bindingId":"two","turnId":"coordination:a","status":"failed","failureCode":"COORDINATION_MODEL_TIMEOUT","reason":"120s"},
         {"bindingId":"two","turnId":"coordination:b","status":"completed"}]
        """.utf8))
        #expect(turns.map(\.retired) == [true, false, false])
        #expect(turns[1].reason == "120s")
        #expect(turns[0].id != turns[1].id)
    }

    @Test func decodesPreparedPreviewWithStableAssignmentIdentity() throws {
        let data = Data(#"{"version":1,"batchId":"batch:one","parentSessionId":"logical:parent","revision":4,"updatedAt":"2026-11-04T00:00:00Z","counts":{"needs_review":1},"total":5,"items":[{"assignmentId":"assignment:a","workerSessionId":"task:child","sessionId":"logical:child","title":"认证接口","state":"needs_review","summary":"待核实交付","reason":"","reportMessageId":"message:one","updatedAt":"2026-11-04T00:00:00Z"}],"hasMore":true,"focus":"等待集成","decision":""}"#.utf8)
        let progress = try JSONDecoder().decode(ClientCoordinationProgress.self, from: data)
        #expect(progress.items[0].id == "assignment:a")
        #expect(progress.items[0].state == "needs_review")
        #expect(progress.total == 5)
        #expect(progress.hasMore)
        #expect(try JSONDecoder().decode(ClientCoordinationProgress.self, from: JSONEncoder().encode(progress)) == progress)
    }
}

@Suite("Progress native integration")
struct CoordinationProgressNativeTests {
    private func document(version: Int = 1) -> Data {
        Data("""
        {"protocolVersion":1,"catalog":"native-business-v1","documentId":"detail:parent","sessionId":"logical:parent","generation":"one","revision":"one","cards":[{"id":"coordination-progress","kind":"coordinationProgress","version":\(version),"revision":"1","loadState":"ready","actions":[],"nextCursor":null,"data":{"version":1,"batchId":"batch:one","parentSessionId":"logical:parent","revision":1,"updatedAt":"2026-11-04T00:00:00Z","counts":{"needs_review":1},"total":1,"items":[{"assignmentId":"one","workerSessionId":"task:child","sessionId":"logical:child","title":"Child","state":"needs_review","summary":"","reason":"","reportMessageId":null,"updatedAt":"2026-11-04T00:00:00Z"}],"hasMore":false,"focus":"","decision":""}}],"order":["coordination-progress"]}
        """.utf8)
    }
    @Test func sharedDetailPolicyDisplaysProgressForTaskContext() throws {
        let value = try ClientDetailBusinessDocument.decode(document())
        let card = try #require(value.cards.first)
        #expect(ClientDetailCardPolicy.isVisible(card, context: .init(sessionKind: "worker", workerSessionID: "task:parent", projectID: "project:one")))
        guard case .coordinationProgress(let progress) = card.payload else { Issue.record("Progress payload missing"); return }
        #expect(progress.items[0].state == "needs_review")
        #expect(progress.items[0].statusTitle == "空闲")
    }
    @Test func futureCardVersionDoesNotBreakTheDocument() throws {
        let value = try ClientDetailBusinessDocument.decode(document(version: 2))
        guard case .unsupported = value.cards[0].payload else { Issue.record("Future card must be unsupported"); return }
    }
}

@Suite("Coordination stage presentation")
struct CoordinationStageTests {
    @Test func explicitReclamationTracksHostCleanup() throws {
        for (state, phase, expected) in [
            ("queued", "shadow", "已受理，等待接手"), ("running", "shadow", "正在核对交付"),
            ("needs_review", "reclamation", "回收中"), ("blocked", "reclamation", "回收受阻"),
            ("delivered", "reclamation", "已回收")
        ] {
            let item = ClientCoordinationProgressItem(reclamationRequested: true, assignmentId: "one",
                workerSessionId: "child", sessionId: nil, title: "子任务", state: state, phase: phase,
                summary: "", reason: "", reportMessageId: nil, updatedAt: "now")
            #expect(item.statusTitle == expected)
        }
    }

    @Test func followupBlockKeepsPreviousCompletionSeparate() throws {
        let data = Data(#"{"assignmentId":"one","workerSessionId":"child","sessionId":"session","title":"模块","state":"blocked","phase":"shadow","previousExecutionStatus":"completed","summary":"","reason":"影子处理失败","reportMessageId":null,"updatedAt":"now"}"#.utf8)
        let item = try JSONDecoder().decode(ClientCoordinationProgressItem.self, from: data)
        #expect(item.statusTitle == "后续派发受阻")
        #expect(item.previousExecutionTitle == "上一轮执行已结束，后续指令尚未送达。")
        #expect(item.previewSummary == "影子处理失败")
        var delivery = item
        delivery.phase = "delivery"
        #expect(delivery.statusTitle == "交付受阻")
        #expect(delivery.previousExecutionTitle == nil)
        delivery.phase = "reclamation"
        #expect(delivery.statusTitle == "回收受阻")
    }
}
