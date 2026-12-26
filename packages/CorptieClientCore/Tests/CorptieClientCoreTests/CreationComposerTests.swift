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
        let data = Data(#"{"schemaVersion":1,"defaultRoleId":null,"agents":[],"providers":[{"id":"p","name":"Engine","available":true}]}"#.utf8)
        let chat = try JSONDecoder().decode(ClientChatCreationOptions.self, from: data)
        let provider = ClientCatalogProvider(chat: try #require(chat.providers.first), settings: nil)
        let config = ClientCreationConfiguration(provider: provider, permission: .choices.last,
            selection: .init(providerId: "p", reasoningLevel: "high", serviceTier: "priority"))
        #expect(config.permission == nil && config.reasoning == nil && config.serviceTier == nil)
    }

    @Test func permissionsTravelWithCreationAndSurviveJournalRestorationWithoutAnotherRequest() async throws {
        let provider = ClientCatalogProvider(workspaceProvider: "engine", name: "Engine", available: true,
                                             models: true, permissions: true)
        let config = ClientCreationConfiguration(provider: provider, permission: .choices.first, selection: .init(providerId: "engine"))
        let chat = ClientChatCreation(requestId: "new-chat", title: "Chat", roleId: "a", providerId: "engine", permissions: config.permission)
        var task = ClientWorkerSessionCreation(requestId: "new-task", projectId: "work", title: "Task", mainRoleId: "a", providerId: "engine")
        task.permissions = config.permission
        let encoder = JSONEncoder()
        let restored = try JSONDecoder().decode(ClientWorkerSessionCreation.self, from: encoder.encode(task))
        for data in try [encoder.encode(chat), encoder.encode(restored.directUserRequest), encoder.encode(restored.pairedRequest)] {
            let fields = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
            #expect(fields["permissions"] as? [String: String] == ["sandbox": "read-only", "approvalPolicy": "on-request"])
        }
    }

    @Test func chatAndWorkerCreationShareOneWireMessageOutsideTheJournal() throws {
        let pin = try #require(ClientMessageImageResource.Pin(referenceId: "artifact_reference:one", artifactId: "artifact:one",
            version: 1, contentHash: String(repeating: "a", count: 64)))
        let first = ClientCreationMessage(text: " first ", images: [.reference(pin), .bytes("photo.png", Data([1, 2, 3]))],
            files: [.init(fileName: "计划.txt", data: Data([4]))],
            reasoningLevel: "high", serviceTier: "priority")
        var task = ClientWorkerSessionCreation(requestId: "create-id", projectId: "project", title: "Task",
            mainRoleId: "agent", providerId: "engine")
        task.permissions = .choices.first
        var direct = task.directUserRequest
        direct.initialMessage = first
        var paired = task.pairedRequest
        paired.initialMessage = first
        let chat = ClientChatCreation(requestId: "create-id", title: "Chat", roleId: "agent",
            providerId: "engine", model: nil, permissions: .choices.first, initialMessage: first)
        func body(_ value: some Encodable) throws -> [String: Any] {
            try #require(try JSONSerialization.jsonObject(with: JSONEncoder().encode(value)) as? [String: Any])
        }
        let journal = try body(task)
        #expect(journal["initialMessage"] == nil)
        for request in try [body(chat), body(direct), body(paired)] {
            let message = try #require(request["initialMessage"] as? [String: Any])
            #expect(message["text"] as? String == " first ")
            #expect(message["reasoningLevel"] as? String == "high")
            #expect(message["serviceTier"] as? String == "priority")
            #expect((request["permissions"] as? [String: String])?["approvalPolicy"] == "on-request")
            let images = try #require(message["images"] as? [[String: Any]])
            #expect(images.count == 2 && images.first?["referenceId"] as? String == "artifact_reference:one")
            #expect(images.last?["dataBase64"] as? String == "AQID")
            #expect((message["files"] as? [[String: String]])?.first == ["fileName": "计划.txt", "dataBase64": "BA=="])
        }
    }
}
