import Foundation
import Testing
@testable import CorptieClientCore

struct ProjectSessionAutomationTests {
    @Test @MainActor func idleProjectDraftChecksAreBoundedAndNeverCrossHostPrincipals() {
        let host = UUID()
        let a = ClientWorkspaceScope(hostID: host, principalID: UUID())
        let b = ClientWorkspaceScope(hostID: host, principalID: UUID())
        var projects: [ProjectAutomationMonitor.Project] = (0..<101).map { ("project:\($0)", "Local", false) }
        projects += [(a.scopedID("a"), "A", false), (a.scopedID("b"), "B", false), (b.scopedID("a"), "C", false),
                     ("project:active", "Active", true)]
        let groups = ProjectAutomationMonitor.groups(projects)
        #expect(groups.map(\.count).sorted() == [1, 1, 1, 2, 100])
        #expect(groups.first?.first?.id == "project:active")
        for group in groups {
            #expect(Set(group.map { ClientWorkspaceScope.parse($0.id)?.scope }).count == 1)
        }
    }

    @Test func independentDraftUsesTheSavedRevisionAndOnlyEncodesEdits() throws {
        let saved = ProjectSessionAutomation(autoCleanupSessions: false, autoAdvanceSessions: false, revision: 8)
        var draft = ProjectAutomationDraft(saved)
        #expect(draft.change == nil)
        draft.value.autoAdvanceSessions = true
        #expect(draft.change?.autoCleanupSessions == false)
        draft.value.autoCleanupSessions = true
        var update = ClientProjectUpdate(requestId: "settings_123")
        update.sessionAutomation = draft.change
        let payload = try JSONSerialization.jsonObject(with: JSONEncoder().encode(update)) as? [String: Any]
        let settings = try #require(payload?["sessionAutomation"] as? [String: Any])
        #expect(settings["autoCleanupSessions"] as? Bool == true)
        #expect(settings["autoAdvanceSessions"] as? Bool == true)
        #expect(settings["revision"] as? Int == 8)
        draft = ProjectAutomationDraft(saved)
        #expect(!draft.value.enabled)
        #expect(draft.change == nil)
        var unloaded = ProjectAutomationDraft(nil)
        unloaded.value.autoCleanupSessions = true
        #expect(unloaded.change == nil)
    }

    @Test @MainActor func protectionOnlyReturnsClearIdentifiersInTheBoundProject() async throws {
        for paired in [true, false] {
            let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1:1234")!)
            let transport = BackendTransport(endpoint: endpoint, data: { request in
                #expect(request.url?.path == (paired ? "/client/v1/session-cleanups/protection" : "/session-cleanups/protection"))
                #expect(request.httpMethod == "POST")
                let data = try #require(request.httpBody)
                let body = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
                #expect(body["projectId"] as? String == "project:one")
                let targets = try #require(body["targets"] as? [[String: String]])
                let result: String
                if let cursor = body["cursor"] as? String {
                    #expect(cursor == "page2")
                    #expect(targets.isEmpty)
                    result = #"{"schemaVersion":1,"items":[{"workerSessionId":"c","logicalSessionId":"c","sessionId":"c","state":"eligible","stamp":"t3","automatic":false}]}"#
                } else if targets.isEmpty {
                    result = #"{"schemaVersion":1,"items":[{"workerSessionId":"a","logicalSessionId":"a","sessionId":"a","state":"eligible","stamp":"t1"},{"workerSessionId":"b","logicalSessionId":"b","sessionId":"b","state":"eligible","stamp":"t2"}],"next":"page2","notices":[{"id":"notice","kind":"advance"}]}"#
                } else {
                    #expect(targets == [["workerSessionId":"b","logicalSessionId":"b","stamp":"t2"]])
                    result = #"{"schemaVersion":1,"items":[]}"#
                }
                return (Data(result.utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            }, bytes: { _ in throw ClientConnectionError.invalidResponse })
            let client = TaskSessionCleanupClient(transport: transport, paired: paired)
            var checked: [String] = []
            let notices = try await client.checkAutomation(projectID: "project:one") { items in
                checked += items.map(\.id)
                if items.first?.id == "c" { #expect(items.first?.automatic == false) }
                return ["a", "c"]
            }
            #expect(checked == ["a", "b", "c"])
            #expect(notices.first?.id == "notice")
        }
    }
}
