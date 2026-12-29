import Foundation
import Testing
@testable import CorptieClientCore

struct ProjectSessionAutomationTests {
    @Test @MainActor func onlyEnabledProjectsReadNoticesAndNothingIsSentForIdleProjects() async {
        var opened: [String] = []
        var notified: [String] = []
        let monitor = Task { @MainActor in
            await ProjectAutomationMonitor.run(projects: {
                [("idle", "Idle", false), ("active", "Active", true)]
            }, open: { project in
                opened.append(project)
                return TaskSessionCleanupClient { body, action in
                    #expect(action == "notices")
                    #expect(body?.projectId == "active")
                    #expect(body?.targets == nil)
                    return .init(notices: [.init(id: "notice", kind: .cleanup, reason: nil)],
                                 requestId: nil, items: [], next: nil, finished: nil)
                }
            }, localize: { $0 }, notify: { event, project in
                notified.append(project)
                withUnsafeCurrentTask { $0?.cancel() }
            })
        }
        await monitor.value
        #expect(opened == ["active"])
        #expect(notified == ["active"])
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

    @Test @MainActor func automationReadsNoticesWithOnlyTheBoundProject() async throws {
        for paired in [true, false] {
            let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1:1234")!)
            let transport = BackendTransport(endpoint: endpoint, data: { request in
                #expect(request.url?.path == (paired ? "/client/v1/session-cleanups/notices" : "/session-cleanups/notices"))
                #expect(request.httpMethod == "POST")
                let data = try #require(request.httpBody)
                let body = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
                #expect(body["projectId"] as? String == "project:one")
                #expect(body.count == 1)
                let result = #"{"schemaVersion":1,"items":[],"notices":[{"id":"notice","kind":"advance"}]}"#
                return (Data(result.utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            }, bytes: { _ in throw ClientConnectionError.invalidResponse })
            let client = TaskSessionCleanupClient(transport: transport, paired: paired)
            let notices = try await client.automationNotices(projectID: "project:one")
            #expect(notices.first?.id == "notice")
        }
    }
}
