import Foundation
import Testing
@testable import CorptieClientCore

struct ConversationErrorProjectionTests {
    private func decode(_ json: String) throws -> [ClientMessage] {
        try JSONDecoder().decode([ClientMessage].self, from: Data(json.utf8))
    }

    @Test func standaloneLinkedAndBackgroundErrorsShareOneListWhileActionsRemain() throws {
        let items = try decode(#"""
        [
          {"id":"owner","type":"userMessage","turnId":"t","text":"private input","userMessageStatus":"failed","processingError":"failed"},
          {"id":"reply","type":"agentMessage","turnId":"r","text":"retry me","turnStatus":"failed","replyAssociation":{"replyToMessageId":"owner"},"coordinationEvent":{"kind":"failure","sessionId":"s","requestId":"r","retryable":true}},
          {"id":"coordination:1:failure","type":"system","turnId":"coordination:1","text":"background","status":"failed"},
          {"id":"checklist-notice:p:failure:3","type":"agentMessage","turnId":"checklist","text":"needs attention","turnStatus":"completed","coordinationEvent":{"kind":"failure","batchId":"p"}},
          {"id":"local","type":"error","text":"offline"},
          {"id":"approval","type":"approval","text":"failed?","turnStatus":"failed"},
          {"id":"decision","type":"agentMessage","text":"review","coordinationEvent":{"kind":"decision"}},
          {"id":"delivery","type":"agentMessage","text":"delivery","coordinationEvent":{"kind":"delivery"}},
          {"id":"partial","type":"agentMessage","text":"partial reply","turnStatus":"failed"},
          {"id":"ordinary","type":"system","text":"请求未完成"},
          {"id":"later","type":"agentMessage","turnId":"new","text":"success","turnStatus":"completed"}
        ]
        """#)
        let errors = ConversationErrorProjection(items: items)
        let entries = ConversationTimeline.makeEntries(from: items).filter { !errors.isErrorOnly($0) }
        #expect(entries.map(\.id) == ["message:owner", "message:approval", "message:decision", "message:delivery",
                                    "message:partial", "message:ordinary", "message:later"])
        #expect(errors.records.map(\.text) == ["offline", "needs attention", "background", "retry me"])
        #expect(errors.records.last?.event.requestId == "r")
        #expect(errors.records.last?.event.retryable == true)
        #expect(errors.records.first?.event.retryable == nil)
        #expect(!errors.records.contains { $0.text == "private input" })
        #expect(ConversationErrorProjection(items: items + items).records == errors.records)
    }

    @Test func removeErrorOnlyProcessesWithoutHidingRealWorkOrRevivingRecoveredErrors() throws {
        let items = try decode(#"""
        [
          {"id":"turn-failure:local:x","turnId":"x","type":"error","text":"local failure","turnStatus":"failed"},
          {"id":"work","turnId":"t","type":"commandExecution","text":"tool","turnStatus":"failed"},
          {"id":"turn-failure:b:t","turnId":"t","type":"system","text":"failed","turnStatus":"failed"},
          {"id":"retry","turnId":"later","type":"error","text":"stale","turnStatus":"completed"},
          {"id":"done","turnId":"later","type":"agentMessage","text":"succeeded","turnStatus":"completed"}
        ]
        """#)
        let errors = ConversationErrorProjection(items: items)
        #expect(errors.records.map(\.text) == ["failed", "local failure"])
        let entries = ConversationTimeline.makeEntries(from: items).filter { !errors.isErrorOnly($0) }
        #expect(entries.map(\.id) == ["process:t", "message:done"])
        let local = ClientMessage(id: "outgoing", text: "private input", submissionState: .failed)
        let failed = ConversationErrorProjection(items: [local])
        let detail = try #require(failed.records.first?.text)
        #expect(detail.contains("delivery:local:outgoing"))
        #expect(!detail.contains("private input"))
        #expect(ConversationTimeline.makeEntries(from: [local]).filter { !failed.isErrorOnly($0) }.map(\.id) == ["message:outgoing"])
        #expect(ConversationErrorProjection(items: [ClientMessage(id: "outgoing", text: "private input", submissionState: .completed)]).records.isEmpty)
    }

    @Test func blankDiagnosticsPreferTheirOwnOrLinkedReasonAndPreserveTraceFields() throws {
        let items = try decode(#"""
        [
          {"id":"linked","type":"error","text":"  ","replyAssociation":{"replyToMessageId":"input"}},
          {"id":"input","type":"userMessage","status":"failed","text":"private content","processingError":"upload failed"},
          {"id":"other","type":"userMessage","turnId":"t","status":"failed","text":"private content","processingError":"route lost"},
          {"id":"empty","type":"system","turnId":"t","turnStatus":"failed","text":""},
          {"id":"own","type":"error","text":"","processingError":"read timed out"},
          {"id":"notice","type":"agentMessage","text":"\n","coordinationEvent":{"kind":"failure","errorCode":"BUSY","phase":"dispatch","requestId":"r-123"}},
          {"id":"failed","type":"userMessage","status":"failed","text":"private content","executionBlock":{"kind":"settled","code":"BLOCKED","message":" "}},
          {"id":"unknown","type":"error","status":"unknown","text":"unconfirmed"}
        ]
        """#)
        let records = ConversationErrorProjection(items: items).records
        let reasons = Dictionary(uniqueKeysWithValues: records.map { ($0.id, $0.text) })
        #expect(records.count == 6)
        #expect(reasons["linked"] == "upload failed")
        #expect(reasons["empty"] == "route lost")
        #expect(reasons["own"] == "read timed out")
        #expect(reasons["failed"]?.contains("BLOCKED") == true)
        let notice = try #require(reasons["notice"])
        #expect(notice.contains("BUSY") && notice.contains("dispatch") && notice.contains("r-123"))
        #expect(records.first { $0.id == "unknown" }?.outcomeUnknown == true)
        #expect(records.allSatisfy { !$0.text.isEmpty && !$0.text.contains("private content") })
        #expect(!ConversationErrorRecord(localMessage: "  \n").text.isEmpty)
    }

    @Test func newerVersionsSupersedeStaleDiagnosticsAndEmptyFailureRowsKeepTheirReason() throws {
        let items = try decode(#"""
        [
          {"id":"reply","type":"agentMessage","text":"old","coordinationEvent":{"kind":"failure"}},
          {"id":"input","type":"userMessage","text":"private","userMessageStatus":"failed"},
          {"id":"reply","type":"agentMessage","text":"success","turnStatus":"completed"},
          {"id":"input","type":"userMessage","text":"private","userMessageStatus":"consumed"},
          {"id":"failed","type":"userMessage","turnId":"t","text":"private","userMessageStatus":"consumed","turnStatus":"failed","processingError":"no output"}
        ]
        """#)
        let errors = ConversationErrorProjection(items: items)
        #expect(errors.records.map(\.text) == ["no output"])
        let latest = ConversationTimeline.makeEntries(from: Array(items.suffix(3))).filter { !errors.isErrorOnly($0) }
        #expect(latest.map(\.id) == ["message:reply", "message:input", "process:input:input", "message:failed"])
        #expect(latest[2].processReplyState == .completed)
    }

    @Test func checklistNoticesRetireOnlyForTheMatchingPlanAndGeneration() throws {
        let items = try decode(#"""
        [{"id":"checklist-notice:p:failure:3","type":"agentMessage","turnId":"plan","text":"needs attention","turnStatus":"completed","coordinationEvent":{"kind":"failure","batchId":"p"}}]
        """#)
        let record = try #require(ConversationErrorProjection(items: items).records.first)
        func checklist(_ id: String, _ generation: Int, _ state: String) throws -> ClientMessage {
            try #require(decode(#"""
            [{"id":"plan","type":"executionChecklist","text":"","executionPlan":{"schemaVersion":1,"planId":"\#(id)","revision":1,"logicalSessionId":"s","lifecycle":"active","steps":[],"updatedAt":"today","continuation":{"enabled":true,"state":"\#(state)","generation":\#(generation),"nextStepIds":[],"canPause":false,"canResume":false}}}]
            """#).first)
        }
        for (id, generation, state, resolved) in [
            ("other", 4, "completed", false), ("p", 2, "running", false),
            ("p", 3, "needs_attention", false), ("p", 3, "running", true),
            ("p", 3, "completed", true), ("p", 4, "needs_attention", true)
        ] {
            let plan = try checklist(id, generation, state)
            #expect(record.resolved(by: plan.executionPlan) == resolved)
            #expect(ConversationErrorProjection(items: [plan] + items).records.isEmpty == resolved)
            #expect(ConversationErrorProjection(items: items + [plan]).records.isEmpty == resolved)
        }
    }

    @Test func dismissalsAreScopedAndAChangedOccurrenceGetsANewIdentity() throws {
        let local = ConversationErrorRecord(localMessage: "offline")
        #expect(local.createdAt.flatMap(ConversationTimestampText.date) != nil)
        let messages = try decode(#"""
        [{"id":"same","type":"error","text":"private error","createdAt":"2026-12-16T12:00:00Z"},
         {"id":"same","type":"error","text":"private error","createdAt":"2026-12-16T12:00:01Z"},
         {"id":"same","type":"error","text":"new error","createdAt":"2026-12-16T12:00:01Z"}]
        """#)
        let keys = messages.compactMap { ConversationErrorProjection(items: [$0]).records.first?.dismissalID }
        #expect(Set(keys).count == 3)
        #expect(!keys.joined().contains("private"))
        let scopes = [("host:a", "b", "s"), ("host", "a:b", "s"), ("host", "a:b", "t"), ("host", "b", "s")]
        #expect(Set(scopes.map { ConversationErrorRecord.dismissalKey(host: $0.0, device: $0.1, sessionID: $0.2) }).count == scopes.count)
    }
}
