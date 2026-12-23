import Foundation
import Testing
@testable import CorptieClientCore

struct CreationComposerTests {
    @Test func defaultModelNamesAndChangesUseOnlyTheSelectedProvider() throws {
        let catalog = ClientProviderModels(currentModel: "engine.default", currentReasoningLevel: "low", catalog: [
            .init(id: "engine.default", name: "Default on remote", description: nil, defaultReasoningLevel: nil,
                  reasoningLevels: ["low", "high"], serviceTiers: nil)
        ])
        let selection = SessionModelSelection(providerId: "engine", reasoningLevel: "high", serviceTier: "priority")
        #expect(selection.modelName(in: catalog) == "Default on remote")
        #expect(selection.modelName(in: nil) == nil)
        #expect(selection.choosing(provider: "engine", model: nil) == selection)
        let other = selection.choosing(provider: "other", model: "own")
        #expect(other.modelName(in: nil) == "own")
        #expect(other.reasoningLevel == nil && other.serviceTier == nil)
    }

    @Test func oldHostWithoutPermissionCapabilityCannotBeConfigured() throws {
        let data = Data(#"{"schemaVersion":1,"agents":[],"providers":[{"id":"p","name":"Engine","available":true}]}"#.utf8)
        let chat = try JSONDecoder().decode(ClientChatCreationOptions.self, from: data)
        let provider = ClientCatalogProvider(chat: try #require(chat.providers.first), settings: nil)
        let config = ClientCreationConfiguration(provider: provider, permission: .choices.last,
            selection: .init(providerId: "p", reasoningLevel: "high", serviceTier: "priority"))
        #expect(config.permission == nil && config.reasoning == nil && config.serviceTier == nil)
    }

    @Test func workspaceRetryRechecksTheSameRemoteSessionBeforeApplyingSettings() async throws {
        actor Target {
            var calls: [String] = []
            func respond(_ request: URLRequest) throws -> (Data, HTTPURLResponse) {
                let url = try #require(request.url)
                #expect(url.path.contains("/api/client/v1/sessions/logical:target/"))
                let body: String
                if url.path.hasSuffix("/capabilities") {
                    calls.append("read")
                    let available = calls.count > 1
                    body = #"""
                    {"schemaVersion":1,"sessionId":"session:target","logicalSessionId":"logical:target","providerId":"engine",
                     "readMessages":true,"send":{"available":true},"stop":{"available":false},"switchReasoning":{"available":true},
                     "workspace":{"providers":[],"switchProvider":{"available":false}},"routingVersion":4,
                     "updatePermissions":{"available":\#(available),"reason":"SESSION_BUSY"},"sandbox":"workspace-write"}
                    """#
                } else {
                    #expect(url.path.hasSuffix("/composer"))
                    let payload = try #require(request.httpBody)
                    let fields = try #require(try JSONSerialization.jsonObject(with: payload) as? [String: Any])
                    #expect(fields["expectedRoutingVersion"] as? Int == 4)
                    #expect(fields["initialPermissions"] == nil)
                    if let permission = fields["permissions"] as? [String: String] {
                        calls.append("permissions")
                        #expect(permission["sandbox"] == "read-only")
                        let expected = try #require(fields["expectedPermissions"] as? [String: Any])
                        #expect(expected["sandbox"] as? String == "workspace-write")
                        #expect(expected["approvalPolicy"] is NSNull)
                        body = #"{"schemaVersion":1,"sessionId":"session:target","logicalSessionId":"logical:target","routingVersion":4,"sandbox":"read-only","approvalPolicy":"on-request"}"#
                    } else {
                        calls.append("reasoning")
                        #expect(fields["reasoningLevel"] as? String == "high")
                        body = #"{"schemaVersion":1,"sessionId":"session:target","providerId":"engine","routingVersion":4,"models":[],"currentReasoningLevel":"high","switchModel":{"available":false},"switchReasoning":{"available":true}}"#
                    }
                }
                return (Data(body.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            }
        }
        let target = Target()
        let host = ClientSharedHost(hostId: UUID(), name: "Host", scope: "workspace", principalId: UUID())
        let base = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!), data: { request in
            #expect(request.value(forHTTPHeaderField: "X-Corptie-Host-Principal") == host.principalId?.uuidString.lowercased())
            return try await target.respond(request)
        }, bytes: { _ in throw ClientConnectionError.invalidResponse })
        let api = ClientSessionAPI(transport: try base.workspaceTransport(to: host))
        let provider = ClientCatalogProvider(workspaceProvider: "engine", name: "Engine", available: true,
                                             models: true, reasoning: true, permissions: true)
        let config = ClientCreationConfiguration(provider: provider, permission: .choices.first,
            selection: .init(providerId: "engine", reasoningLevel: "high"))
        await #expect(throws: ClientServiceFailure.self) {
            try await config.apply(api: api, requestID: "create", sessionID: "session:target", owner: "logical:target")
        }
        try await config.apply(api: api, requestID: "create", sessionID: "session:target", owner: "logical:target")
        #expect(await target.calls == ["read", "read", "permissions", "reasoning"])
    }

    @Test func pairedInitialPermissionUsesTheOriginalReceiptAndVerifiesTheResponse() async throws {
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: { request in
                let url = try #require(request.url)
                let body: String
                if url.path.hasSuffix("/capabilities") {
                    body = #"{"schemaVersion":1,"sessionId":"session:new","logicalSessionId":"logical:new","providerId":"engine","readMessages":true,"send":{"available":true},"stop":{"available":false}}"#
                } else {
                    #expect(url.path == "/client/v1/sessions/logical:new/composer")
                    let input = try JSONDecoder().decode([String: [String: String]].self, from: #require(request.httpBody))
                    let initial = try #require(input["initialPermissions"])
                    #expect(initial["providerId"] == "engine" && initial["sandbox"] == "read-only")
                    #expect(initial["requestId"] == "original-id" || initial["requestId"] == "wrong-result")
                    let actual = initial["requestId"] == "original-id" ? "read-only" : "workspace-write"
                    body = #"{"schemaVersion":1,"sessionId":"session:new","logicalSessionId":"logical:new","routingVersion":1,"sandbox":"\#(actual)","approvalPolicy":"on-request"}"#
                }
                return (Data(body.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            }, bytes: { _ in throw ClientConnectionError.invalidResponse })
        let api = ClientSessionAPI(transport: transport)
        let provider = ClientCatalogProvider(workspaceProvider: "engine", name: "Engine", available: true,
                                             models: true, permissions: true)
        let config = ClientCreationConfiguration(provider: provider, permission: .choices.first, selection: .init(providerId: "engine"))
        try await config.apply(api: api, requestID: "original-id", sessionID: "session:new", owner: nil)
        await #expect(throws: ClientConnectionError.self) {
            try await config.apply(api: api, requestID: "wrong-result", sessionID: "session:new", owner: "logical:new")
        }
        await #expect(throws: ClientConnectionError.self) {
            try await config.apply(api: api, requestID: "original-id", sessionID: "session:other", owner: nil)
        }
    }
}
