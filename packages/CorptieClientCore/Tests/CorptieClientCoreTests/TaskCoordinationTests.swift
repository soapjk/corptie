import Foundation
import Testing
@testable import CorptieClientCore

struct TaskCoordinationTests {
    @Test func onlyBoundWorkersWithAnExplicitModeCanSwitch() throws {
        var fields: [String: Any] = ["id":"session:a", "logicalSessionId":"logical:a", "title":"T",
            "executionStatus":"idle", "updatedAt":"now", "sessionKind":"worker"]
        func mode() throws -> ClientSessionSuperMode? {
            let session = try JSONDecoder().decode(ClientSession.self, from: JSONSerialization.data(withJSONObject: fields))
            return ClientSessionSuperMode(session: session)
        }
        #expect(try mode() == nil)
        fields["superAgentEnabled"] = false
        fields["superAgentRevision"] = 2
        let worker = try #require(try mode())
        #expect(!worker.enabled)
        fields["sessionPurpose"] = "coordinationShadow"
        #expect(try mode() == nil)
        fields["sessionPurpose"] = "ordinary"
        for kind in ["assistantChat", "projectChat"] {
            fields["sessionKind"] = kind
            #expect(try mode() == nil)
        }
        fields["sessionKind"] = "worker"
        fields["logicalSessionId"] = "task:a"
        #expect(try mode() == nil)
    }

    @Test func modeReceiptMustAdvanceTheExactOwnerAndConfirmTheRequestedValue() throws {
        let input = #"{"id":"session:a","logicalSessionId":"logical:a","workerSessionId":"logical:a","sessionKind":"worker","title":"T","executionStatus":"idle","updatedAt":"now","superAgentEnabled":true,"superAgentRevision":7}"#
        let session = try JSONDecoder().decode(ClientSession.self, from: Data(input.utf8))
        let mode = try #require(ClientSessionSuperMode(session: session))
        let body = #"{"schemaVersion":1,"requestId":"update_123","kind":"task_update","sessionId":"","status":"completed","updatedAt":"now","entityResult":{"logicalSessionId":"logical:a","sessionId":"session:a","workerSessionId":"logical:a","coordinationEnabled":false,"resourceVersion":8}}"#
        func confirms(_ json: String) throws -> Bool {
            let receipt = try JSONDecoder().decode(ClientCommandReceipt.self, from: Data(json.utf8))
            return mode.confirms(receipt, requestID: "update_123", enabled: false)
        }
        #expect(try confirms(body))
        let current = body.replacingOccurrences(of: "task_update", with: "worker_session_update")
            .replacingOccurrences(of: "resourceVersion", with: "ownershipRevision")
        #expect(try confirms(current))
        #expect(try !confirms(current.replacingOccurrences(of: "logical:a", with: "logical:b")))
        #expect(try !confirms(current.replacingOccurrences(of: ":8}", with: ":7}")))
        for (from, to) in [(#""logicalSessionId":"logical:a""#,#""logicalSessionId":"logical:b""#),
                           (#""workerSessionId":"logical:a""#,#""workerSessionId":"logical:b""#), ("session:a","session:b"),
                           ("update_123","update_456"), ("completed","rejected"), ("false","true"),
                           ("task_update","task_archive"), (":8}",":7}"), (":8}",":6}")] {
            let valid = try confirms(body.replacingOccurrences(of: from, with: to))
            #expect(!valid)
        }
    }

    @Test func parallelRequestsHaveIndependentIdentityAndFailureState() throws {
        let payload = #"{"status":"enforced","reason":"并行处理","requests":[{"requestId":"request:1","messageId":"message:1","status":"running","question":"第一个问题"},{"requestId":"request:2","messageId":"message:2","status":"failed","question":"第二个问题","errorMessage":"模型暂不可用","phase":"reading"}]}"#
        let execution = try JSONDecoder().decode(ClientCoordinationExecution.self, from: Data(payload.utf8))
        #expect(execution.requests?.count == 2)
        #expect(execution.requests?.first?.statusLabel == "处理中")
        #expect(execution.requests?.last?.errorMessage == "模型暂不可用")
        #expect(execution.requests?.last?.id == "request:2")
    }
    @Test func shadowStateIsIndependentOfInteractiveExecution() throws {
        let payload = #"{"status":"enforced","reason":"后台协调","shadow":{"sessionId":"logical:shadow","status":"running","lastReportAt":"2026-11-13T03:00:00Z","pendingDecisions":1,"reports":[{"id":"report:1","text":"交付结果","createdAt":"2026-11-13T03:00:00Z"}]}}"#
        let execution = try JSONDecoder().decode(ClientCoordinationExecution.self, from: Data(payload.utf8))
        #expect(execution.status == "enforced")
        #expect(execution.shadow?.statusLabel == "影子会话处理中")
        #expect(execution.shadow?.pendingDecisions == 1)
        #expect(execution.shadow?.reports.first?.id == "report:1")
    }
    @Test func modeDefaultsOffAndDispatchStateDecodesWithoutChangingAcceptance() throws {
        let legacy = #"{"id":"task:1","title":"T","projectId":"project:1","lifecycleState":"active","executionStatus":"idle","updatedAt":"now"}"#
        let previous = try JSONDecoder().decode(ClientWorkerSession.self, from: Data(legacy.utf8))
        #expect(!previous.coordinationEnabled)
        #expect(previous.coordinationDispatches.isEmpty)
        var object = try #require(JSONSerialization.jsonObject(with: Data(legacy.utf8)) as? [String: Any])
        object["coordinationEnabled"] = true
        object["coordinationDispatches"] = [["dispatchId": "dispatch:1", "workerSessionId": "task:child", "title": "Child", "status": "completed"]]
        let current = try JSONDecoder().decode(ClientWorkerSession.self, from: JSONSerialization.data(withJSONObject: object))
        #expect(current.coordinationEnabled)
        #expect(current.coordinationDispatches.count == 1)
        #expect(current.coordinationDispatches[0].statusLabel.contains("未代表验收"))
        #expect(current.lifecycleState == previous.lifecycleState)
    }
    @Test func waitingForParentWorkspaceIsNotAReportedFailure() throws {
        let payload = #"{"dispatchId":"dispatch:waiting","workerSessionId":null,"title":"Child","status":"waiting_workspace","errorCode":"TASK_HIERARCHY_BUSY"}"#
        let dispatch = try JSONDecoder().decode(ClientWorkerSessionCoordinationDispatch.self, from: Data(payload.utf8))
        #expect(dispatch.statusLabel == "等待父工作区操作完成")
    }
    @Test func dispatchWaitAndBlockUseTheServerReason() throws {
        for status in ["waiting_dispatch", "blocked", "failed"] {
            let data = try JSONSerialization.data(withJSONObject: ["dispatchId": "dispatch:1", "title": "Child", "status": status,
                "errorCode": "MAILBOX_PAUSED", "errorMessage": "接收会话的邮箱已暂停自动处理。"])
            let dispatch = try JSONDecoder().decode(ClientWorkerSessionCoordinationDispatch.self, from: data)
            #expect(dispatch.statusLabel == "接收会话的邮箱已暂停自动处理。")
        }
    }
    @Test func updateUsesOneTypedUserCommand() throws {
        var command = ClientWorkerSessionUpdate(requestId: "coordination:1")
        command.coordinationEnabled = true
        let object = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(command)) as? [String: Any])
        #expect(object["coordinationEnabled"] as? Bool == true)
        #expect(object.keys.sorted() == ["coordinationEnabled", "requestId"])
    }
    @Test func nativeTaskPayloadCarriesTheSameModeAndStates() throws {
        let payload = #"{"workerSessionId":"task:1","title":"T","status":"in_progress","description":"","acceptanceCriteria":"","verificationCriteria":"","resourceRevision":"2","summary":{"state":"pending","focus":"","progress":"","intervention":"none","reason":"","nextAction":"","current":false},"coordinationEnabled":true,"coordinationDispatches":[{"dispatchId":"dispatch:1","workerSessionId":null,"title":"准备子任务","status":"preparing","errorCode":null}]}"#
        let task = try JSONDecoder().decode(ClientDetailBusinessWorkerSession.self, from: Data(payload.utf8))
        #expect(task.coordinationEnabled == true)
        #expect(task.coordinationDispatches?.first?.status == "preparing")
        #expect(task.coordinationExecution == nil)
        var object = try #require(JSONSerialization.jsonObject(with: Data(payload.utf8)) as? [String: Any])
        for (status, label) in [("pending", "等待生效"), ("enforced", "强协调已启用"), ("unsupported", "当前运行环境不支持")] {
            object["coordinationExecution"] = ["status": status, "reason": "server authority"]
            let updated = try JSONDecoder().decode(ClientDetailBusinessWorkerSession.self, from: JSONSerialization.data(withJSONObject: object))
            #expect(updated.coordinationExecution?.statusLabel == label)
            #expect(updated.coordinationExecution?.reason == "server authority")
        }
    }
}
