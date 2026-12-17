import Foundation
import Testing
@testable import CorptieClientCore

struct ManagementSettingsTests {
    private func client(_ respond: @escaping @Sendable (URLRequest) throws -> String) throws -> ClientManagementSettingsAPI {
        let endpoint = try BackendEndpoint(URL(string: "https://device.example")!)
        return ClientManagementSettingsAPI(transport: BackendTransport(endpoint: endpoint, data: { request in
            let url = try #require(request.url)
            let response = try #require(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil))
            return (Data(try respond(request).utf8), response)
        }, bytes: { _ in throw ClientConnectionError.invalidResponse }))
    }

    @Test func roleUpdatesCarryOriginalVersionAndNeverSubmitLocalPaths() async throws {
        let api = try client { request in
            #expect(request.url?.path == "/client/v1/settings/roles/agent:example")
            if request.httpMethod == "GET" {
                return #"{"schemaVersion":1,"value":{"id":"agent:example","name":"研究","description":"示例","systemPrompt":"检查","skillIds":["skill:1"],"mcpIds":["mcp:2"],"updatedAt":"rev1"}}"#
            }
            #expect(request.httpMethod == "POST")
            let body = try #require(try JSONSerialization.jsonObject(with: request.httpBody!) as? [String: Any])
            #expect(body["expectedUpdatedAt"] as? String == "rev1")
            #expect(body["expectedSkillIds"] as? [String] == ["skill:1"])
            #expect(body["name"] as? String == "研究员")
            #expect(body["avatarReference"] == nil && body["workDir"] == nil && body["mcpIds"] == nil)
            return #"{"schemaVersion":1,"value":{"id":"agent:example"}}"#
        }
        let role = try await api.role("agent:example")
        var draft = ClientRoleDraft(role)
        draft.name = "研究员"
        let saved = try await api.saveRole(draft, id: role.id)
        #expect(saved == role.id)
    }

    @Test func protectedProxyValuesRemainAbsentOnSave() async throws {
        let api = try client { request in
            #expect(request.url?.path == "/client/v1/settings/proxy")
            if request.httpMethod == "GET" {
                return #"{"schemaVersion":1,"value":[{"id":"codex","enabled":false,"revision":"a","allProxy":""}]}"#
            }
            let body = try #require(try JSONSerialization.jsonObject(with: request.httpBody!) as? [String: Any])
            #expect(body["httpProxy"] == nil && body["httpsProxy"] == nil)
            #expect(body["revision"] as? String == "a")
            #expect(body["enabled"] as? Bool == true)
            return #"{"schemaVersion":1,"value":{"id":"codex","enabled":true,"revision":"b"}}"#
        }
        let profiles = try await api.proxies()
        var draft = try #require(profiles.first)
        draft.enabled = true
        let result = try await api.saveProxy(draft)
        #expect(result.revision == "b")
    }

    @Test func rejectsWrongScopeVersionAndNonAdvancingCursors() async throws {
        let api = try client { request in
            switch request.url?.path {
            case "/client/v1/settings/roles/id":
                return #"{"schemaVersion":1,"value":{"id":"other","name":"x","description":"","systemPrompt":"","skillIds":[],"mcpIds":[],"updatedAt":"v"}}"#
            case "/client/v1/settings/memory":
                let query = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems ?? []
                #expect(query.contains(.init(name: "roleId", value: "agent:r")))
                #expect(query.contains(.init(name: "query", value: "版本 & 路径")))
                return #"{"schemaVersion":1,"value":{"items":[{"id":"m","content":"x","kind":"fact","ownerType":"agent","version":1,"reviewable":false}],"nextCursor":"stale"}}"#
            default: return #"{"schemaVersion":2,"value":[]}"#
            }
        }
        await #expect(throws: ClientConnectionError.invalidResponse) { try await api.role("id") }
        await #expect(throws: ClientConnectionError.invalidResponse) { try await api.mcpServers() }
        await #expect(throws: ClientConnectionError.invalidResponse) {
            try await api.memories(roleID: "agent:r", query: "版本 & 路径", cursor: "stale")
        }
    }
}
