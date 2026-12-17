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
                           ["id": "session-1", "name": "Other", "reasoningLevels": ["high"], "defaultReasoningLevel": "high",
                            "audioInput": true, "serviceTiers": [["id": "priority", "name": "Fast"]]]],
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
                        "switchModel": ["available": i.isMultiple(of: 2)], "switchReasoning": ["available": false],
                        "currentServiceTier": i == 1 ? "priority" : "default",
                        "switchServiceTier": ["available": i == 1]
                    ])
                    let caps = try JSONDecoder().decode(ClientSessionCapabilities.self, from: data)
                    let result = try await api.presentationComposer(caps)
                    #expect(result.sessionId == session && result.currentModel == session)
                    #expect(result.switchModel.available == i.isMultiple(of: 2))
                    #expect(result.models.map(\.id) == ["shared", "session-1"])
                    #expect(result.models.map(\.audioInput) == [nil, true])
                    #expect(result.currentReasoningLevel == (i == 1 ? "high" : nil))
                    #expect(result.currentServiceTier == (i == 1 ? "priority" : "default"))
                    #expect(result.fastMode?.isOn == (i == 1 ? true : nil))
                    #expect(result.switchServiceTier?.available == (i == 1))
                }
            }
            try await group.waitForAll()
        }
        #expect(await server.reads == 1)
    }
}

extension ClientComposerCatalogTests {
    @MainActor @Test func rapidReasoningEditsOnlySubmitLastChoiceAfterSupersededFailure() async throws {
        let changes = ComposerReasoningChanges()
        let target = ComposerReasoningChanges.Target(sessionID: "a", provider: "p", routingVersion: 1, modelID: "m")
        var writes: [String] = []
        var failures = 0
        func choose(_ level: String) {
            changes.select(level, for: target) {
                writes.append(level)
                if level == "high" {
                    choose("low")
                    choose("max")
                    #expect(changes[target] == "max")
                    #expect(writes == ["high"])
                    throw ClientConnectionError.invalidResponse
                }
            } onFailure: { _ in failures += 1 }
        }
        choose("high")
        #expect(changes[target] == "high")
        #expect(changes[.init(sessionID: "b", provider: "p", routingVersion: 1, modelID: "m")] == nil)
        #expect(changes[.init(sessionID: "a", provider: "other", routingVersion: 1, modelID: "m")] == nil)
        #expect(changes[.init(sessionID: "a", provider: "p", routingVersion: 2, modelID: "m")] == nil)
        #expect(changes[.init(sessionID: "a", provider: "p", routingVersion: 1, modelID: "other")] == nil)
        let deadline = ContinuousClock.now + .seconds(1)
        while !changes.isEmpty, ContinuousClock.now < deadline { await Task.yield() }
        #expect(changes.isEmpty)
        #expect(writes == ["high", "max"])
        #expect(failures == 0)
    }

    @MainActor @Test func returningToInFlightReasoningDoesNotReplayItOnFailure() async throws {
        let changes = ComposerReasoningChanges()
        let target = ComposerReasoningChanges.Target(sessionID: "a", provider: "p", routingVersion: nil, modelID: "m")
        var failures = 0
        changes.select("high", for: target) {
            changes.select("low", for: target) { Issue.record("Superseded") } onFailure: { _ in Issue.record("Unexpected") }
            changes.select("high", for: target) { Issue.record("Duplicate") } onFailure: { _ in failures += 1 }
            throw ClientConnectionError.invalidResponse
        } onFailure: { _ in Issue.record("Stale failure handler") }
        let deadline = ContinuousClock.now + .seconds(1)
        while !changes.isEmpty, ContinuousClock.now < deadline { await Task.yield() }
        #expect(changes.isEmpty)
        #expect(failures == 1)
    }

    @Test func fastModeOnlyRequestsSupportedTransitionsAndCanAlwaysReturnToDefaultWhenIdle() throws {
        let tiers = [ClientModelServiceTier(id: "priority", name: "Fast")]
        let available = try #require(ComposerServiceTier(tiers: tiers, current: nil, available: true))
        #expect(available.selection(enabled: true) == "priority")
        #expect(available.selection(enabled: false) == nil)
        #expect(ComposerServiceTier(tiers: [], current: "default", available: true) == nil)
        #expect(ComposerServiceTier(tiers: tiers, current: nil, available: false, reason: "CAPABILITY_UNSUPPORTED") == nil)
        let busy = try #require(ComposerServiceTier(tiers: tiers, current: "priority", available: false, reason: "SESSION_BUSY"))
        #expect(busy.isOn && busy.selection(enabled: false) == nil)
        let lostCapability = try #require(ComposerServiceTier(tiers: [], current: "fast", available: true))
        #expect(lostCapability.selection(enabled: false) == "default")
        #expect(lostCapability.selection(enabled: true) == nil)
    }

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
        func reply(_ id: String, _ scope: String, _ level: String, _ tier: String = "default") throws -> ClientComposerConfiguration {
            let body = try JSONSerialization.data(withJSONObject: [
                "sessionId": id, "schemaVersion": 1, "modelCatalogScope": scope,
                "currentModel": "model", "currentReasoningLevel": level, "currentServiceTier": tier, "models": [],
                "switchModel": ["available": true], "switchReasoning": ["available": true]
            ])
            return try JSONDecoder().decode(ClientComposerConfiguration.self, from: body)
        }
        caps.acceptComposerSelection(try reply("s", "scope", "high", "priority"))
        caps.acceptComposerSelection(try reply("other", "scope", "low"))
        caps.acceptComposerSelection(try reply("s", "other", "medium"))
        let result = try await api.presentationComposer(caps)
        #expect(result.currentReasoningLevel == "high")
        #expect(result.currentServiceTier == "priority")
        #expect(result.fastMode == nil, "Older hosts without a switch action stay read-only")
        #expect(result.sessionId == "s")
        #expect(await server.reads == 1)
    }
}
