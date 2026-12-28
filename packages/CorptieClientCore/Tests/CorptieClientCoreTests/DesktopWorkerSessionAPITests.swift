import Foundation
import Testing
@testable import CorptieClientCore

struct DesktopWorkerSessionAPITests {
    private func transport(_ response: String = "{}", status: Int = 200,
                           verify: @escaping @Sendable (URLRequest) throws -> Void) throws -> BackendTransport {
        try BackendTransport(endpoint: BackendEndpoint(URL(string: "http://127.0.0.1:47321")!), data: { request in
            try verify(request)
            return (Data(response.utf8), HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!)
        }, bytes: { _ in throw ClientConnectionError.invalidResponse })
    }

    private func api(_ method: String, _ path: String,
                     verify: @escaping @Sendable (URLRequest) throws -> Void = { _ in }) throws -> ClientDesktopWorkerSessionAPI {
        try ClientDesktopWorkerSessionAPI(transport: transport { request in
            #expect(request.httpMethod == method)
            #expect(request.url?.path == path)
            try verify(request)
        })
    }

    @Test func pagesAndHistoryUseResourceEndpoints() async throws {
        _ = try await api("GET", "/worker-sessions").page(projectID: nil, cursor: nil)
        _ = try await api("GET", "/projects/project:one/worker-sessions") { request in
            let query = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems
            #expect(query == [.init(name: "limit", value: "50"), .init(name: "includeCompleted", value: "true"),
                              .init(name: "cursor", value: "page&2")])
        }.page(projectID: "project:one", cursor: "page&2")
        _ = try await api("GET", "/worker-sessions/session:a").detail("session:a")
        _ = try await api("GET", "/worker-sessions/session:a/snapshots").snapshots("session:a")
    }

    @Test func boardCreationUsesTheDirectUserAndSessionActionsKeepTheirAuthenticatedSource() async throws {
        var creation = ClientWorkerSessionCreation(requestId: "session:a", projectId: "project:one", title: "Child",
                                                   mainRoleId: "agent:a", providerId: "provider:a")
        creation.parentWorkerSessionId = "session:parent"
        _ = try await api("POST", "/desktop/worker-sessions/create") { request in
            #expect(request.value(forHTTPHeaderField: "X-Corptie-Logical-Session-Id") == nil)
            #expect(request.value(forHTTPHeaderField: "X-Corptie-Operation-Id") == "session:a")
            let body = try JSONDecoder().decode([String: String].self, from: #require(request.httpBody))
            #expect(body == ["id": "session:a", "idempotencyKey": "session:a",
                             "projectId": "project:one", "title": "Child", "mainAgentId": "agent:a",
                             "providerId": "provider:a", "parentLogicalSessionId": "session:parent"])
        }.create(creation, sourceSessionID: nil)
        _ = try await api("POST", "/worker-sessions") { request in
            #expect(request.value(forHTTPHeaderField: "X-Corptie-Logical-Session-Id") == "session:source")
            #expect(request.value(forHTTPHeaderField: "X-Corptie-Operation-Id") == "session:a")
            let body = try JSONDecoder().decode([String: String].self, from: #require(request.httpBody))
            #expect(body == ["id": "session:a", "idempotencyKey": "session:a", "sourceSessionId": "session:source",
                             "projectId": "project:one", "title": "Child", "mainAgentId": "agent:a",
                             "providerId": "provider:a", "parentLogicalSessionId": "session:parent"])
        }.create(creation, sourceSessionID: "session:source")
        _ = try await api("POST", "/worker-sessions/session:a/start") { request in
            #expect(request.value(forHTTPHeaderField: "X-Corptie-Logical-Session-Id") == "session:source")
        }.start("session:a", sourceSessionID: "session:source", command: ["workerSessionId": "session:a"])
        try await api("POST", "/worker-sessions/session:a/restart").restart("session:a")
        let saved = try ClientDesktopWorkerSessionAPI(transport: transport(#"{"workerSessionId":"session:a"}"#,
                                                                          status: 409) { _ in })
        await #expect(throws: ClientServiceFailure(statusCode: 409, code: "WORKER_SESSION_SAVED")) {
            try await saved.create(creation, sourceSessionID: nil)
        }
    }

    @Test func mutationsAreScopedToTheOwner() async throws {
        var changes = ClientWorkerSessionUpdate()
        changes.mainRoleId = "agent:new"
        _ = try await api("PATCH", "/sessions/session:a/management") { request in
            let body = try JSONDecoder().decode([String: String].self, from: #require(request.httpBody))
            #expect(body == ["mainAgentId": "agent:new"])
        }.update("session:a", changes: changes)
        _ = try await api("POST", "/sessions/session:a/actions/archive").archive("session:a", archived: true)
        _ = try await api("POST", "/sessions/session:a/actions/restore").restore("session:a")
        _ = try await api("GET", "/sessions/session:a/worktree").worktree("session:a")
        _ = try await api("POST", "/sessions/session:a/worktree/reclaim").reclaimWorktree("session:a")
        _ = try await api("POST", "/sessions/session:a/reject-acceptance").rejectAcceptance("session:a")
        _ = try await api("PUT", "/sessions/session:a/acceptance-assessment").assess("session:a", assessment: ["results": [] as [String]])
        _ = try await api("POST", "/sessions/session:a/revisions").revise("session:a", revision: 5,
            sourceSessionID: "session:source", title: "New", summary: "Change", sourceMessageID: nil)
    }

    @Test func deletionOnlyUsesCurrentOptionsAndChecksScope() async throws {
        _ = try await api("GET", "/sessions/session:a/deletion").inspectDeletion("session:a")
        for force in [false, true] {
            var options = ClientWorkerSessionDeletionOptions()
            options.selection = try JSONDecoder().decode(ClientDeletionSelection.self, from:
                Data(#"{"workerSessionId":"session:a","projectId":"project:one","sessionIds":["session:a"],"childIds":[],"artifactIds":[],"jobIds":[]}"#.utf8))
            _ = try await api("POST", "/sessions/session:a/actions/delete") { request in
                let data = try #require(request.httpBody)
                let body = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
                #expect(body["deleteAssociatedWorkerSessions"] == nil)
                let selection = try #require(body["selection"] as? [String: Any])
                #expect(selection["workerSessionId"] as? String == "session:a")
                #expect(selection["processKeys"] == nil)
                #expect(body["deleteAssociatedTasks"] == nil)
                #expect(body["expectedProjectId"] as? String == "project:one")
                #expect(body["expectedWorkerSessionId"] as? String == "session:a")
                #expect(body["acknowledgeDataLoss"] as? Bool == (force ? true : nil))
            }.delete("session:a", expectedWorkerSessionID: "session:a", projectID: "project:one", force: force,
                     deleteWorktree: false, artifactDisposition: "retain", options: options)
        }
        _ = try await api("GET", "/worker-session-deletion-operations/op").deletionProgress("op")
        let blocked = try ClientDesktopWorkerSessionAPI(transport: transport { _ in Issue.record("Unexpected request") })
        await #expect(throws: ClientConnectionError.invalidResponse) {
            try await blocked.delete("session:other", expectedWorkerSessionID: "session:a", projectID: "project:one",
                                     force: false, deleteWorktree: false, artifactDisposition: "retain", options: .init())
        }
        await #expect(throws: ClientServiceFailure.self) { try await blocked.detail("task:old") }
        let remote = try BackendTransport(endpoint: BackendEndpoint(URL(string: "https://unit-test.invalid")!),
            data: { _ in throw ClientConnectionError.invalidResponse }, bytes: { _ in throw ClientConnectionError.invalidResponse })
        #expect(throws: ClientConnectionError.outsideEndpoint) { try ClientDesktopWorkerSessionAPI(transport: remote) }
    }

    @Test func deviceBindingRequiresAPositiveReceiptAndIdentityMatch() async throws {
        let connection = try ClientDeviceConnectionAPI(transport: transport(#"{"bound":true,"sameDevice":true,"deviceIcon":"mac"}"#) { request in
            #expect(request.url?.path == "/client/v1/device-identity")
            #expect(request.httpMethod == "POST")
            #expect(request.value(forHTTPHeaderField: "X-Corptie-Device-Icon") == DeviceIcon.local.rawValue)
            let body = try JSONDecoder().decode([String: String].self, from: #require(request.httpBody))
            #expect(body == ["proof": "token", "pairedDeviceId": "paired"])
        })
        let icon = try await connection.bindDeviceKey(proof: ["proof": "token"], matching: "paired")
        #expect(icon == .mac)
        for response in [#"{"bound":false,"sameDevice":true}"#, #"{"bound":true}"#, #"{"bound":true,"sameDevice":false}"#] {
            let client = try ClientDeviceConnectionAPI(transport: transport(response) { _ in })
            await #expect(throws: ClientServiceFailure.self) { try await client.bindDeviceKey(proof: [:], matching: "paired") }
        }
        let incomplete = try ClientDeviceConnectionAPI(transport: transport { _ in })
        await #expect(throws: DecodingError.self) { try await incomplete.bindDeviceKey(proof: [:]) }
    }
}
