import Foundation
import Testing
import CorptieClientCore
@testable import CorptieConversation
@testable import CorptieMobileState

@MainActor
struct PadModelPickerTests {
    @Test(arguments: [false, true])
    func pairedPermissionEditDoesNotRequireActionMetadataAndNeverReplaysAfterRouteChange(conflict: Bool) async throws {
        let suite = "permission-picker-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let workspace = PadWorkspace(defaults: defaults)
        let decoder = JSONDecoder()
        func inventory(_ revision: Int, _ sandbox: String) throws -> ClientStateSnapshot {
            try decoder.decode(ClientStateSnapshot.self, from: Data("""
            {"schemaVersion":2,"revision":\(revision),"projects":[],"workerSessions":[],"sessions":[
             {"id":"session:one","logicalSessionId":"logical:one","sessionKind":"assistantChat","routingVersion":7,
              "title":"Test","updatedAt":"now","executionStatus":"running","sandbox":"\(sandbox)","approvalPolicy":"on-request"}]}
            """.utf8))
        }
        workspace.applyRealtimeState(try inventory(1, "read-only"))
        let id = "session:one"
        workspace.selection = id
        workspace.capabilities = try decoder.decode(ClientSessionCapabilities.self, from: Data("""
        {"schemaVersion":1,"sessionId":"session:one","logicalSessionId":"logical:one","routingVersion":7,
         "readMessages":true,"send":{"available":true},"stop":{"available":true},
         "sandbox":"read-only","approvalPolicy":"on-request"}
        """.utf8))
        let original = try #require(workspace.capabilities)
        #expect(workspace.permissionTarget(for: "session:other") == nil)
        let change = ComposerPermissionChoice(sandbox: "workspace-write", approval: "on-request")
        let endpoint = try BackendEndpoint(URL(string: "https://paired.invalid")!)
        actor Requests {
            var count = 0
            func record() { count += 1 }
        }
        let requests = Requests()
        let transport = BackendTransport(endpoint: endpoint, data: { request in
            await requests.record()
            let url = try #require(request.url)
            #expect(url.path == "/client/v1/sessions/logical:one/composer")
            #expect(request.httpMethod == "POST")
            let data = try #require(request.httpBody)
            let body = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
            #expect(body["expectedRoutingVersion"] as? Int == 7)
            #expect(body["expectedPermissions"] == nil)
            #expect(body["permissions"] as? [String: String] == ["sandbox": "workspace-write", "approvalPolicy": "on-request"])
            let reply = conflict ? #"{"code":"STALE_SESSION_ROUTE"}"# :
                #"{"schemaVersion":1,"sessionId":"session:one","logicalSessionId":"logical:one","routingVersion":7,"sandbox":"workspace-write","approvalPolicy":"on-request"}"#
            return (Data(reply.utf8), try #require(HTTPURLResponse(url: url, statusCode: conflict ? 409 : 200, httpVersion: nil, headerFields: nil)))
        }, bytes: { _ in throw URLError(.unsupportedURL) })
        let connection = PadConnection(transportOverride: transport)
        await workspace.changePermissions(change, sessionID: id, connection: connection)
        #expect(await requests.count == 0)
        connection.connected = true
        let refresh = workspace.capabilityRefreshRevision
        await workspace.changePermissions(change, sessionID: id, connection: connection)
        #expect(await requests.count == 1)
        #expect(!workspace.savingPermissions)
        #expect(workspace.capabilities?.permissionChoice == (conflict ? original.permissionChoice : change))
        #expect(workspace.capabilityRefreshRevision == refresh + (conflict ? 1 : 0))
        #expect(workspace.conversationNotice.isEmpty != conflict)
        if !conflict {
            workspace.applyRealtimeState(try inventory(2, "workspace-write"))
            #expect(workspace.capabilityRefreshRevision == refresh)
            workspace.applyRealtimeState(try inventory(3, "read-only"))
            workspace.applyRealtimeState(try inventory(4, "read-only"))
            #expect(workspace.capabilityRefreshRevision == refresh + 1)
        }
    }

    @Test func inventoryRouteAloneCanSubmitPermissionsBeforeCapabilitiesArrive() async throws {
        let suite = "inventory-permissions-\(UUID())"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let workspace = PadWorkspace(defaults: defaults)
        workspace.applyRealtimeState(try JSONDecoder().decode(ClientStateSnapshot.self, from: Data("""
        {"schemaVersion":2,"revision":1,"projects":[],"workerSessions":[],"sessions":[
         {"id":"session:one","logicalSessionId":"logical:one","sessionKind":"assistantChat","routingVersion":7,
          "title":"Test","updatedAt":"now","executionStatus":"running"}]}
        """.utf8)))
        workspace.selection = "session:one"
        #expect(workspace.capabilities == nil)
        let endpoint = try BackendEndpoint(URL(string: "https://paired.invalid")!)
        let transport = BackendTransport(endpoint: endpoint, data: { request in
            #expect(request.httpMethod == "POST")
            #expect(request.url?.path == "/client/v1/sessions/logical:one/composer")
            let data = try #require(request.httpBody)
            let body = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
            #expect(body["expectedRoutingVersion"] as? Int == 7)
            #expect(body["permissions"] as? [String: String] == ["sandbox": "read-only", "approvalPolicy": "on-request"])
            throw ClientServiceFailure(statusCode: 409, code: "STALE_SESSION_ROUTE")
        }, bytes: { _ in throw URLError(.unsupportedURL) })
        let connection = PadConnection(transportOverride: transport)
        connection.connected = true
        await workspace.changePermissions(.init(sandbox: "read-only", approval: "on-request"),
                                          sessionID: "session:one", connection: connection)
        #expect(!workspace.conversationNotice.isEmpty)
    }

    @Test func returningToTheOriginalChoiceRestoresImplicitValues() {
        let initial = SessionModelSelection(providerId: "codex", model: "a")
        var draft = ModelPickerDraft(initial)
        draft.reason("high", preset: "medium")
        draft.changeTier("priority")
        #expect(draft.value == .init(providerId: "codex", model: "a", reasoningLevel: "high", serviceTier: "priority"))
        draft.reason("medium", preset: "medium")
        draft.changeTier("default")
        #expect(draft.value == initial)
        draft.choose(provider: "openclacky", model: "a")
        draft.reason("max", preset: "low")
        draft.choose(provider: "codex", model: "a")
        #expect(draft.value == initial)
        draft.reset()
        #expect(draft.value == .init())
        #expect(draft.canApply(in: nil, provider: nil))
    }

    @Test func draftAcceptsEntireAdvertisedRangeAndRejectsRemovedOptions() {
        let provider = ClientCatalogProvider(workspaceProvider: "openclacky", name: "OpenClacky", available: true,
            models: true, reasoning: true, serviceTier: false)
        let levels = ["off", "low", "medium", "high", "xhigh", "max", "ultra"]
        func catalog(_ values: [String]) -> ClientProviderModels {
            .init(currentModel: "a", currentReasoningLevel: "low", catalog: [
                .init(id: "a", name: "A", description: nil, defaultReasoningLevel: "low",
                      reasoningLevels: values, serviceTiers: nil)
            ])
        }
        var draft = ModelPickerDraft(.init(providerId: "codex", model: "a", reasoningLevel: "medium", serviceTier: "fast"))
        draft.choose(provider: provider.id, model: "a")
        #expect(draft.value.reasoningLevel == nil)
        #expect(draft.value.serviceTier == nil)
        for level in levels {
            draft.reason(level, preset: "low")
            #expect(draft.canApply(in: catalog(levels), provider: provider))
        }
        #expect(!draft.canApply(in: catalog(["medium"]), provider: provider))
        draft.changeTier("fast")
        #expect(!draft.canApply(in: catalog(levels), provider: provider))
        #expect(!draft.canApply(in: nil, provider: nil))
    }

    @Test func switchingLiveModelsUsesOnlyDefaultsShownForTheNewModel() {
        let provider = ClientCatalogProvider(workspaceProvider: "codex", name: "Codex", available: true,
            models: true, serviceTier: true)
        let models = ClientProviderModels(currentModel: "a", currentReasoningLevel: "high", catalog: [
            .init(id: "b", name: "B", description: nil, defaultReasoningLevel: "low",
                  reasoningLevels: ["low", "high"], serviceTiers: [.init(id: "priority", name: "Fast")])
        ])
        var draft = ModelPickerDraft(.init(providerId: "codex", model: "a", reasoningLevel: "high", serviceTier: "priority"))
        draft.choose(provider: provider.id, model: "b")
        #expect(draft.liveSelection(in: models, provider: provider) ==
                .init(providerId: "codex", model: "b", reasoningLevel: "low", serviceTier: "default"))
        #expect(draft.value == .init(providerId: "codex", model: "b"))
    }

    @Test(arguments: [false, true])
    func appliesOnlyChangedFieldsInOrderAndStopsOnFailure(rejectReasoning: Bool) async throws {
        let backend = ModelUpdateFixture(rejectReasoning: rejectReasoning)
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1:19302")!)
        let transport = BackendTransport(endpoint: endpoint, data: { request in try await backend.respond(request) },
                                         bytes: { _ in throw URLError(.cancelled) })
        let connection = PadConnection(transportOverride: transport)
        connection.connected = true
        let suite = "model-picker-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let workspace = PadWorkspace(defaults: defaults)
        workspace.selection = "session"
        workspace.syncExecutionStatus = "running"
        let decoder = JSONDecoder()
        workspace.capabilities = try decoder.decode(ClientSessionCapabilities.self, from: backend.configuration)
        workspace.composerConfiguration = try decoder.decode(ClientComposerConfiguration.self, from: backend.configuration)
        let store = workspace.inspectorStore(for: "session")
        store.connected = true
        store.apply(try decoder.decode(ClientInspectorSnapshot.self, from: Data("""
            {"schemaVersion":1,"sessionId":"session","resolvedSessionId":"session",
             "environment":{"provider":"codex","routingVersion":7},"sections":{},"errors":{}}
            """.utf8)), sessionID: "session")
        let adapter = PadDetailConfigurationAdapter(store: store, workspace: workspace, connection: connection, sessionID: "session")
        let desired = SessionModelSelection(providerId: "codex", model: "b", reasoningLevel: "max", serviceTier: "priority")
        do {
            try await adapter.applySettings(desired, switchedProvider: false)
            #expect(!rejectReasoning)
        } catch {
            #expect(rejectReasoning)
            #expect(error.localizedDescription.contains("已应用模型"))
            #expect(workspace.composerConfiguration?.currentReasoningLevel == "low")
            #expect(backend.requests == [["model": "b"], ["reasoningLevel": "max"]])
        }
        // An explicit retry after a partial result cannot submit the model twice.
        backend.rejectReasoning = false
        try await adapter.applySettings(desired, switchedProvider: false)
        var expected = [["model": "b"], ["reasoningLevel": "max"]]
        if rejectReasoning { expected.append(["reasoningLevel": "max"]) }
        expected.append(["serviceTier": "priority"])
        #expect(backend.requests == expected)
        #expect(workspace.capabilities?.currentServiceTier == "priority")
        #expect(workspace.capabilities?.currentReasoningLevel == "max")
        await #expect(throws: ClientDetailConfigurationFailure.self) {
            try await adapter.applySettings(.init(providerId: "different", model: "a"), switchedProvider: false)
        }
        #expect(backend.requests == expected)
        var standard = desired
        standard.serviceTier = "default"
        try await adapter.applySettings(standard, switchedProvider: false)
        #expect(backend.requests == expected + [["serviceTier": "default"]])
        #expect(workspace.capabilities?.currentServiceTier == "default")
        #expect(workspace.syncExecutionStatus == "running")
    }
}

@MainActor private final class ModelUpdateFixture {
    var rejectReasoning: Bool
    var requests: [[String: String]] = []
    var model = "a"
    var level = "low"
    var tier = "default"

    init(rejectReasoning: Bool) { self.rejectReasoning = rejectReasoning }

    var configuration: Data {
        Data("""
        {"schemaVersion":1,"sessionId":"session","modelCatalogScope":"scope","currentModel":"\(model)",
         "readMessages":true,"send":{"available":true},"stop":{"available":false},"composer":true,
         "currentReasoningLevel":"\(level)","currentServiceTier":"\(tier)",
         "models":[{"id":"a","name":"A","reasoningLevels":["low"]},
                   {"id":"b","name":"B","reasoningLevels":["low","max"],"serviceTiers":[{"id":"priority","name":"Fast"}]}],
         "switchModel":{"available":true},"switchReasoning":{"available":true},"switchServiceTier":{"available":true}}
        """.utf8)
    }

    func respond(_ request: URLRequest) throws -> (Data, HTTPURLResponse) {
        let fields = try JSONDecoder().decode([String: String].self, from: #require(request.httpBody))
        requests.append(fields)
        var status = 200
        if let id = fields["model"] { model = id }
        if let effort = fields["reasoningLevel"] {
            if rejectReasoning { status = 503 } else { level = effort }
        }
        if let value = fields["serviceTier"] { tier = value }
        let url = try #require(request.url)
        return (configuration, try #require(HTTPURLResponse(url: url, statusCode: status,
                                                             httpVersion: nil, headerFields: nil)))
    }
}
