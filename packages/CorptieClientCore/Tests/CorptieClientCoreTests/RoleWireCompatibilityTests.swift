import Foundation
import Testing
@testable import CorptieClientCore

struct RoleWireCompatibilityTests {
    @Test func onlySessionCreationEncodesRoleSelection() throws {
        let chat = ClientChatCreation(requestId: "request:chat", title: "Chat", roleId: "agent:stable", providerId: "codex-app-server", model: "selected-model")
        let chatWire = try JSONSerialization.jsonObject(with: JSONEncoder().encode(chat)) as! [String: Any]
        #expect(chatWire["agentId"] as? String == "agent:stable")
        #expect(chatWire["roleId"] == nil)
        #expect(chatWire["model"] as? String == "selected-model")
        let project = ClientProjectCreation(requestId: "request:project", name: "Project", description: "")
        let projectWire = try JSONSerialization.jsonObject(with: JSONEncoder().encode(project)) as! [String: Any]
        #expect(projectWire["contributorAgentIds"] == nil)
        #expect(projectWire["primaryAgentId"] == nil)
        let update = ClientProjectUpdate(description: "Edited")
        let updateWire = try JSONSerialization.jsonObject(with: JSONEncoder().encode(update)) as! [String: Any]
        #expect(Set(updateWire.keys) == ["description"])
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

    @Test func projectOptionsOnlyNeedDirectoriesAndRoleControlRouteStaysStable() throws {
        let data = Data(#"{"directoryBrowsing":true,"directoryRoots":["/repo"]}"#.utf8)
        let options = try JSONDecoder().decode(ClientProjectCreationOptions.self, from: data)
        #expect(options.directoryRoots == ["/repo"])
        #expect(ClientControlKind.roles.rawValue == "agents")
    }
}
