import Foundation
import Testing
@testable import CorptieClientCore

struct ClientComposerCatalogTests {
    private actor Server {
        var reads = 0
        func respond(_ request: URLRequest) throws -> (Data, HTTPURLResponse) {
            let url = try #require(request.url)
            let session = url.deletingLastPathComponent().lastPathComponent
            reads += 1
            let data = try JSONSerialization.data(withJSONObject: [
                "schemaVersion": 1, "sessionId": session, "modelCatalogScope": "scope",
                "defaultModel": "shared", "defaultReasoningLevel": "medium",
                "models": [["id": "shared", "name": "Shared", "reasoningLevels": []],
                           ["id": "session-1", "name": "Other", "reasoningLevels": ["high"], "defaultReasoningLevel": "high"]],
                "switchModel": ["available": true], "switchReasoning": ["available": true]
            ])
            return (data, try #require(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)))
        }
    }

    @Test func tenSessionsShareOneDirectoryAndKeepTheirOwnSelectionAndPermissions() async throws {
        let server = Server()
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1:4000")!)
        let transport = BackendTransport(endpoint: endpoint, data: { try await server.respond($0) },
                                         bytes: { _ in throw URLError(.unsupportedURL) })
        let api = ClientSessionAPI(transport: transport)
        try await withThrowingTaskGroup(of: Void.self) { group in
            for i in 0..<10 {
                group.addTask {
                    let session = "session-\(i)"
                    let data = try JSONSerialization.data(withJSONObject: [
                        "sessionId": session, "schemaVersion": 1, "readMessages": true, "composer": true,
                        "send": ["available": true], "stop": ["available": false],
                        "modelCatalogScope": "scope", "currentModel": session,
                        "switchModel": ["available": i.isMultiple(of: 2)], "switchReasoning": ["available": false]
                    ])
                    let caps = try JSONDecoder().decode(ClientSessionCapabilities.self, from: data)
                    let result = try await api.presentationComposer(caps)
                    #expect(result.sessionId == session && result.currentModel == session)
                    #expect(result.switchModel.available == i.isMultiple(of: 2))
                    #expect(result.models.map(\.id) == ["shared", "session-1"])
                    #expect(result.currentReasoningLevel == (i == 1 ? "high" : nil))
                }
            }
            try await group.waitForAll()
        }
        #expect(await server.reads == 1)
    }
}

extension ClientComposerCatalogTests {
    @Test func confirmedReasoningSurvivesSharedCatalogReadAndRejectsForeignSelection() async throws {
        let server = Server()
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1:4000")!)
        let transport = BackendTransport(endpoint: endpoint, data: { try await server.respond($0) },
                                         bytes: { _ in throw URLError(.unsupportedURL) })
        let api = ClientSessionAPI(transport: transport)
        let data = try JSONSerialization.data(withJSONObject: [
            "sessionId": "s", "schemaVersion": 1, "readMessages": true, "composer": true,
            "send": ["available": true], "stop": ["available": false],
            "modelCatalogScope": "scope", "currentModel": "model", "currentReasoningLevel": "low",
            "switchModel": ["available": true], "switchReasoning": ["available": true]
        ])
        var caps = try JSONDecoder().decode(ClientSessionCapabilities.self, from: data)
        func reply(_ id: String, _ scope: String, _ level: String) throws -> ClientComposerConfiguration {
            let body = try JSONSerialization.data(withJSONObject: [
                "sessionId": id, "schemaVersion": 1, "modelCatalogScope": scope,
                "currentModel": "model", "currentReasoningLevel": level, "models": [],
                "switchModel": ["available": true], "switchReasoning": ["available": true]
            ])
            return try JSONDecoder().decode(ClientComposerConfiguration.self, from: body)
        }
        caps.acceptComposerSelection(try reply("s", "scope", "high"))
        caps.acceptComposerSelection(try reply("other", "scope", "low"))
        caps.acceptComposerSelection(try reply("s", "other", "medium"))
        let result = try await api.presentationComposer(caps)
        #expect(result.currentReasoningLevel == "high")
        #expect(result.sessionId == "s")
        #expect(await server.reads == 1)
    }
}
