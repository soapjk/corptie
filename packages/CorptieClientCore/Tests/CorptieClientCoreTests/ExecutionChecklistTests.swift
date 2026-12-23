import Foundation
import Testing
@testable import CorptieClientCore

struct ExecutionChecklistTests {
    @Test func taskChecklistRetainsIdentityAndStaysOutsideProcessing() throws {
        let source: [String: Any] = [
            "id": "checklist:task:one", "type": "executionChecklist", "turnId": "turn:one", "text": "执行清单 1/2",
            "executionPlan": ["schemaVersion": 1, "planId": "checklist:task:one", "workerSessionId": "logical:one", "revision": 3,
                "lifecycle": "paused", "completedCount": 1, "stopReason": "user_interrupted", "executionAvailable": false,
                "updatedAt": "2026-11-03T00:00:00Z", "steps": [
                    ["stepId": "item:one", "ordinal": 0, "text": "实现", "status": "completed", "condition": "类型一致"],
                    ["stepId": "item:two", "ordinal": 1, "text": "验证", "status": "blocked", "reason": "需要用户输入"]]]
        ]
        let item = try JSONDecoder().decode(ClientMessage.self, from: JSONSerialization.data(withJSONObject: source))
        let plan = try #require(item.executionPlan)
        #expect(plan.workerSessionId == "logical:one")
        #expect(plan.isExecutionChecklist)
        #expect(plan.logicalSessionId == nil)
        #expect(plan.matchesChecklistOwner(logicalSessionID: "logical:one", workerSessionID: "logical:one"))
        #expect(!plan.matchesChecklistOwner(logicalSessionID: "logical:one", workerSessionID: "logical:other"))
        #expect(throws: ClientServiceFailure.self) { try ClientSessionOwnershipContract.requireLogicalID(plan.logicalSessionId) }
        #expect(plan.completedCount == 1)
        #expect(plan.executionAvailable == false)
        #expect(plan.steps[1].reason == "需要用户输入")
        let entries = ConversationTimeline.makeEntries(from: [item])
        #expect(entries.count == 1)
        #expect(!entries[0].isProcessGroup)
        #expect(item.presentationKind == .executionPlan)
    }
    @Test func cachedChecklistRemainsReadableWithoutGrantingItsOldKeyAuthority() throws {
        let bytes = Data(#"{"schemaVersion":1,"planId":"checklist:task:one","taskId":"task:one","revision":2,"lifecycle":"active","updatedAt":"now","steps":[]}"#.utf8)
        let plan = try JSONDecoder().decode(ConversationExecutionPlan.self, from: bytes)
        #expect(plan.isExecutionChecklist)
        #expect(plan.workerSessionId == nil)
        #expect(!plan.matchesChecklistOwner(logicalSessionID: "logical:one", workerSessionID: "logical:one"))
        let encoded = String(decoding: try JSONEncoder().encode(plan), as: UTF8.self)
        #expect(!encoded.contains("taskId"))
    }

    @Test func mutationPreservesOperationIdentityForSafeRetry() throws {
        let command = ExecutionChecklistCommand(action: "status", planID: "plan:one", revision: 7, itemID: "item:one", status: "pending")
        let first = try JSONEncoder().encode(command), second = try JSONEncoder().encode(command)
        let firstObject = try #require(JSONSerialization.jsonObject(with: first) as? NSDictionary)
        let secondObject = try #require(JSONSerialization.jsonObject(with: second) as? NSDictionary)
        #expect(firstObject == secondObject)
        #expect(firstObject["planId"] as? String == "plan:one")
        #expect(firstObject["expectedRevision"] as? Int == 7)
        #expect(firstObject["workerSessionId"] == nil)
    }
    @Test func childAssignmentDecodesAndCommandsReuseTheExistingEndpointShape() throws {
        let data = Data(#"{"schemaVersion":1,"planId":"plan:one","revision":1,"closed":true,"lifecycle":"active","updatedAt":"now","steps":[{"stepId":"one","ordinal":0,"text":"API","status":"pending","assignment":{"workerSessionId":"logical:child","dispatchId":"dispatch:one","title":"API child","status":"running"}},{"stepId":"two","ordinal":1,"text":"Verify","status":"pending"}]}"#.utf8)
        let plan = try JSONDecoder().decode(ConversationExecutionPlan.self, from: data)
        #expect(plan.closed == true)
        #expect(plan.steps[0].assignment?.workerSessionId == "logical:child")
        #expect(plan.steps[0].assignment?.destinationSessionID == "logical:child")
        #expect(plan.steps[1].assignment == nil)
        let command = ExecutionChecklistCommand(action: "assign", planID: plan.planId, revision: plan.revision, itemIDs: ["one", "two"], dispatchID: "dispatch:one")
        let fields = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(command)) as? [String: Any])
        #expect(fields["itemIds"] as? [String] == ["one", "two"])
        #expect(fields["dispatchId"] as? String == "dispatch:one")
        #expect(fields["workerSessionId"] == nil)
    }


    @Test func logicalChecklistDoesNotRequireAnOldTaskOrNavigateToAnOldExecution() throws {
        let data = Data(#"{"schemaVersion":1,"planId":"checklist:stable","logicalSessionId":"logical:one","revision":7,"lifecycle":"active","updatedAt":"now","steps":[{"stepId":"item:one","ordinal":0,"text":"API","status":"pending","assignment":{"logicalSessionId":"logical:child","sessionId":"session:old","dispatchId":"dispatch:one","status":"stopped"}}]}"#.utf8)
        var plan = try JSONDecoder().decode(ConversationExecutionPlan.self, from: data)
        #expect(plan.workerSessionId == nil)
        #expect(plan.isExecutionChecklist)
        #expect(plan.matchesChecklistOwner(logicalSessionID: "logical:one", workerSessionID: nil))
        #expect(plan.steps.first?.assignment?.destinationSessionID == "logical:child")
        #expect(plan.steps.first?.assignment?.dispatchId == "dispatch:one")
        #expect(plan.steps.first?.status == "pending")
        plan.workerSessionId = "task:old"
        #expect(!plan.matchesChecklistOwner(logicalSessionID: "logical:other", workerSessionID: "task:old"))
    }

    @Test func checklistCommandsPinOwnerPlanRevisionAndOperationAcrossTransports() async throws {
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1")!)
        let command = ExecutionChecklistCommand(action: "status", planID: "checklist:stable", revision: 7, itemID: "item:one", status: "completed")
        for route in [ClientDetailAPI.Route.desktop, .pairedDevice] {
            for scenario in ["match", "wrongEnvelope", "wrongOwner", "wrongPlan", "taskOnly"] {
                let transport = BackendTransport(endpoint: endpoint, data: { request in
                    let url = try #require(request.url)
                    let prefix = route == .desktop ? "" : "/client/v1"
                    #expect(url.path == prefix + "/sessions/logical:one/execution-checklist")
                    if request.httpMethod == "POST" {
                        let data = try #require(request.httpBody)
                        let fields = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
                        #expect(fields["operationId"] as? String == command.operationId)
                        #expect(fields["expectedRevision"] as? Int == 7)
                        #expect(fields["planId"] as? String == "checklist:stable")
                        #expect(fields["workerSessionId"] == nil)
                    } else {
                        #expect(request.httpMethod == "GET")
                        let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems
                        #expect(query == [URLQueryItem(name: "planId", value: "checklist:stable")])
                    }
                    var plan: [String: Any] = ["schemaVersion": 1, "revision": 8, "updatedAt": "now",
                        "lifecycle": "active", "steps": [], "workerSessionId": "task:old",
                        "planId": scenario == "wrongPlan" ? "checklist:other" : "checklist:stable"]
                    if scenario != "taskOnly" {
                        plan["logicalSessionId"] = scenario == "wrongOwner" ? "logical:other" : "logical:one"
                    }
                    let body = try JSONSerialization.data(withJSONObject: ["checklist": plan, "writesAllowed": true,
                        "logicalSessionId": scenario == "wrongEnvelope" ? "logical:other" : "logical:one"] as [String: Any])
                    return (body, HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
                }, bytes: { _ in throw URLError(.unsupportedURL) })
                let api = ClientExecutionChecklistAPI(transport: transport, route: route)
                if scenario == "match" {
                    let result = try await api.read(logicalSessionID: "logical:one", planID: command.planId)
                    #expect(result.writesAllowed == true)
                    let updated = try await api.update(logicalSessionID: "logical:one", command: command)
                    #expect(updated.checklist?.revision == 8)
                } else {
                    await #expect(throws: ClientConnectionError.self) {
                        try await api.read(logicalSessionID: "logical:one", planID: command.planId)
                    }
                    await #expect(throws: ClientConnectionError.self) {
                        try await api.update(logicalSessionID: "logical:one", command: command)
                    }
                }
            }
        }
    }
}
