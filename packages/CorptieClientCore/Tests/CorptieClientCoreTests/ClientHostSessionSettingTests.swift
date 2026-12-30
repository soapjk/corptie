import Foundation
import Testing
import CorptieClientCore

struct ClientHostSessionSettingTests {
    @Test(arguments: [false, true])
    func desktopAndRelayUseOneVersionedComposer(remote: Bool) async throws {
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1:4000")!)
        let host = ClientSharedHost(hostId: UUID(), name: "Host", scope: "workspace", principalId: UUID())
        let cases: [(ClientHostSessionSetting, String, String)] = [
            (.model("m"), "model", "m"), (.reasoning("high"), "reasoningLevel", "high"),
            (.serviceTier("priority"), "serviceTier", "priority"),
            (.permissions(sandbox: "read-only", approvalPolicy: "on-request"), "permissions", "read-only")
        ]
        for (setting, key, value) in cases {
            let base = BackendTransport(endpoint: endpoint, data: { request in
                let url = try #require(request.url)
                let path = "/client/v1/sessions/logical:one/composer"
                #expect(remote ? url.path.hasSuffix("/api" + path) : url.path == path)
                #expect(request.httpMethod == "POST")
                let data = try #require(request.httpBody)
                let fields = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
                #expect(fields.count == 2)
                #expect(fields["expectedRoutingVersion"] as? Int == 7)
                if key == "permissions" {
                    #expect(fields[key] as? [String: String] == ["sandbox": value, "approvalPolicy": "on-request"])
                    #expect(fields["expectedPermissions"] == nil)
                } else {
                    #expect(fields[key] as? String == value)
                }
                let reply = #"{"schemaVersion":1,"sessionId":"session:one","logicalSessionId":"logical:one","routingVersion":7,"providerId":"engine","models":[],"switchModel":{"available":true},"switchReasoning":{"available":true},"sandbox":"read-only","approvalPolicy":"on-request"}"#
                return (Data(reply.utf8), try #require(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)))
            }, bytes: { _ in throw URLError(.unsupportedURL) })
            let route = remote ? try base.workspaceTransport(to: host) : base
            let api = ClientSessionAPI(transport: route)
            if case let .permissions(sandbox, policy) = setting {
                try await api.setSessionPermissions(.init(sandbox: sandbox, approval: policy), owner: "logical:one",
                    sessionID: "session:one", version: 7)
            } else {
                let result = try await api.workspaceComposer(owner: "logical:one", sessionID: "session:one",
                    provider: "engine", version: 7, setting: setting)
                #expect(result.routingVersion == 7)
            }
        }
    }

    @Test func pairedDeviceUsesTheSameVersionedPermissionsAndConfirmedProviderSwitch() async throws {
        let endpoint = try BackendEndpoint(URL(string: "https://paired.invalid")!)
        let api = ClientSessionAPI(transport: .init(endpoint: endpoint, data: { request in
            let url = try #require(request.url)
            #expect(url.path == "/client/v1/sessions/logical:one/composer")
            let data = try #require(request.httpBody)
            let fields = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
            #expect(fields["expectedRoutingVersion"] as? Int == 7)
            let reply: String
            if let change = fields["switchProvider"] as? [String: Any] {
                #expect(Set(fields.keys) == ["switchProvider", "expectedRoutingVersion"])
                #expect(change["providerId"] as? String == "other")
                #expect(change["confirmed"] as? Bool == true)
                reply = #"{"schemaVersion":1,"sessionId":"session:one","logicalSessionId":"logical:one","routingVersion":7,"providerId":"other","status":"waitingForTurn"}"#
            } else {
                #expect(Set(fields.keys) == ["permissions", "expectedRoutingVersion"])
                #expect(fields["permissions"] as? [String: String] == ["sandbox": "read-only", "approvalPolicy": "on-request"])
                reply = #"{"schemaVersion":1,"sessionId":"session:one","logicalSessionId":"logical:one","routingVersion":7,"sandbox":"read-only","approvalPolicy":"on-request"}"#
            }
            return (Data(reply.utf8), try #require(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)))
        }, bytes: { _ in throw URLError(.unsupportedURL) }))
        try await api.setSessionPermissions(.init(sandbox: "read-only", approval: "on-request"), owner: "logical:one",
            sessionID: "session:one", version: 7)
        let status = try await api.switchWorkspaceProvider(owner: "logical:one", sessionID: "session:one", version: 7, to: "other")
        #expect(status == .waitingForTurn)
    }

    @Test func wrongOwnerOrApprovalCannotConfirmTheRequest() async throws {
        let api = ClientSessionAPI(transport: BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://localhost")!),
            data: { request in
                let url = try #require(request.url)
                let reply: String
                if url.path.hasSuffix("/approval") {
                    let data = try #require(request.httpBody)
                    let body = try JSONDecoder().decode([String: String].self, from: data)
                    #expect(body == ["itemId": "choice:cat", "optionId": "permit-once"])
                    reply = #"{"schemaVersion":1,"sessionId":"session:one","itemId":"choice:other","status":"submitted"}"#
                } else {
                    reply = #"{"schemaVersion":1,"sessionId":"session:one","logicalSessionId":"logical:other","routingVersion":7,"sandbox":"read-only","approvalPolicy":"on-request"}"#
                }
                return (Data(reply.utf8), try #require(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)))
            }, bytes: { _ in throw URLError(.unsupportedURL) }))
        await #expect(throws: ClientServiceFailure.self) {
            try await api.workspaceComposer(owner: "logical:one", sessionID: "session:one", provider: "engine",
                                            version: nil, setting: .model("m"))
        }
        await #expect(throws: ClientConnectionError.invalidResponse) {
            try await api.setSessionPermissions(.init(sandbox: "read-only", approval: "on-request"), owner: "logical:one",
                sessionID: "session:one", version: 7)
        }
        await #expect(throws: ClientConnectionError.invalidResponse) {
            try await api.respondToApproval(sessionId: "logical:one", itemId: "choice:cat", optionId: "permit-once")
        }
    }
}
