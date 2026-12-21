import Foundation
import Testing
import CorptieClientCore
@testable import CorptieConversation
@testable import CorptieMobileState

@MainActor
struct PadModelPickerTests {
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
