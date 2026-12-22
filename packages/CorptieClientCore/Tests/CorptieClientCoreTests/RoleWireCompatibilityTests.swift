import Foundation
import Testing
@testable import CorptieClientCore

struct RoleWireCompatibilityTests {
    @Test func roleSelectionEncodesOnlyLegacyWireKeys() throws {
        let chat = ClientChatCreation(requestId: "request:chat", title: "Chat", roleId: "agent:stable", providerId: "codex-app-server", model: "selected-model")
        let chatWire = try JSONSerialization.jsonObject(with: JSONEncoder().encode(chat)) as! [String: Any]
        #expect(chatWire["agentId"] as? String == "agent:stable")
        #expect(chatWire["roleId"] == nil)
        #expect(chatWire["model"] as? String == "selected-model")
        let project = ClientProjectCreation(requestId: "request:project", name: "Project", description: "", contributorRoleIds: ["agent:stable"])
        let projectWire = try JSONSerialization.jsonObject(with: JSONEncoder().encode(project)) as! [String: Any]
        #expect(projectWire["contributorAgentIds"] as? [String] == ["agent:stable"])
        #expect(projectWire["contributorRoleIds"] == nil)
        let task = ClientWorkerSessionCreation(requestId: "request:task", projectId: "project:one", title: "Task", mainRoleId: "agent:stable", providerId: "codex-app-server")
        let taskWire = try JSONSerialization.jsonObject(with: JSONEncoder().encode(task)) as! [String: Any]
        #expect(taskWire["mainAgentId"] as? String == "agent:stable")
        #expect(taskWire["mainRoleId"] == nil)
    }

    @Test func roleInventoryIgnoresRetiredTypesAndPreservesOtherResourceMetadata() throws {
        let wire = Data(#"[{"id":"agent:a","name":"Writer","kind":"platformAssistant"},{"id":"agent:a","name":"Writer"},{"id":"skill:a","name":"Read","sourceType":"local"}]"#.utf8)
        let items = try JSONDecoder().decode([ClientControlItem].self, from: wire)
        #expect(items[0] == items[1])
        #expect(items[2].sourceType == "local")
    }

    @Test func roleCollectionsDecodeOldOptionsAndKeepControlRouteStable() throws {
        let data = Data(#"{"agents":[{"id":"agent:stable","name":"Writer"}]}"#.utf8)
        let options = try JSONDecoder().decode(ClientProjectCreationOptions.self, from: data)
        #expect(options.roles.first?.id == "agent:stable")
        #expect(ClientControlKind.roles.rawValue == "agents")
    }
}
