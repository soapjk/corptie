import Foundation
import Testing
@testable import CorptieClientCore

struct CreationTargetTests {
    @Test func projectRoleChangesOnlyWithTheDestinationOrAnExplicitChoice() throws {
        let json = #"""
        {"schemaVersion":1,"sourceSessionId":"","project":{"id":"p","name":"Work"},
         "agents":[{"id":"a","name":"Same"},{"id":"b","name":"Same"}],
         "defaultRoleId":"b","providers":[],"models":[]}
        """#
        let options = try JSONDecoder().decode(ClientWorkerSessionCreationOptions.self, from: Data(json.utf8))
        var target = CreationTarget(hostID: "host", mode: .task("p"))
        func selected(_ suggested: String?) -> String? {
            target.resolvedRole(in: options.roles, defaultRoleID: suggested)
        }
        #expect(selected(options.suggestedRoleID(forChild: false)) == "b")
        #expect(options.suggestedRoleID(forChild: true) == nil)
        target.selectRole("a", on: "host")
        #expect(selected("b") == "a")
        target.selectProject("p", on: "host")
        #expect(selected("b") == "a")
        target.selectProject(nil, on: "host")
        target.selectProject("other", on: "host")
        #expect(selected("b") == "b")
        target.selectProject("empty", on: "host")
        #expect(selected(nil) == nil)
        target.selectProject("p", on: "host")
        #expect(selected("b") == "b")
    }

    @Test func hostSwitchCannotTurnTaskIntoChatOrCarryInferredRoles() {
        var target = CreationTarget(hostID: "A", mode: .task("one"))
        target.selectRole("fitness", on: "A")
        target.selectProject("two", on: "A")
        #expect(target.requestedRoleID == nil)
        target.selectHost("B")
        #expect(target.mode == .awaitingProject)
        target.selectRole("writer", on: "C")
        #expect(target.hostID == "C" && target.mode == .awaitingProject)
        target.selectProject("two", on: "C")
        #expect(target.requestedRoleID == "writer")
        target.selectProject("two", on: "B")
        #expect(target.requestedRoleID == nil)
        target.selectProject(nil, on: "B")
        #expect(target.mode == .chat)
    }

    @Test func navigatingFromAChatDoesNotOverrideTheFirstProjectDefault() {
        var fromChat = CreationTarget(hostID: "A", mode: .chat, requestedRoleID: "fitness")
        var manuallyPicked = fromChat
        manuallyPicked.selectRole("author", on: "A")
        fromChat.selectProject("book", on: "A")
        manuallyPicked.selectProject("book", on: "A")
        #expect(fromChat.requestedRoleID == nil)
        #expect(manuallyPicked.requestedRoleID == "author")
    }

    @Test func childKeepsParentAndNeverCrossesHost() {
        let initial = CreationTarget(hostID: "A", mode: .child(project: "p", parent: "s"))
        var child = initial
        child.selectProject(nil, on: "B")
        child.selectRole("other", on: "B")
        #expect(child == initial)
    }

    @Test func unavailableExplicitRoleNeverSelectsTheDefault() throws {
        func options(_ role: String) throws -> ClientChatCreationOptions {
            let json = #"{"schemaVersion":1,"agents":[{"id":"b","name":"BOT"}],"providers":[],"defaultRoleId":\#(role)}"#
            return try JSONDecoder().decode(ClientChatCreationOptions.self, from: Data(json.utf8))
        }
        let catalog = try options(#""b""#)
        var target = CreationTarget(hostID: "A", mode: .chat)
        #expect(target.resolvedRole(in: catalog.roles, defaultRoleID: catalog.defaultRoleId) == "b")
        target.selectRole("gone", on: "A")
        #expect(target.resolvedRole(in: catalog.roles, defaultRoleID: catalog.defaultRoleId) == nil)
        #expect(throws: ClientConnectionError.self) { try options(#""gone""#) }
        #expect(try options("null").initialRoleID(requested: nil) == nil)
    }

    @Test func roleDirectoryKeepsTheFirstPageAndFinishesOnTheSameRoute() async throws {
        let host = ClientSharedHost(hostId: UUID(), name: "B", scope: "workspace", principalId: UUID())
        let gateway = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://localhost")!), data: { request in
            let url = try #require(request.url)
            #expect(url.path == "/client/v1/hosts/\(host.id.uuidString.lowercased())/api/client/v1/control/agents")
            #expect(url.query?.contains("cursor=page2") == true)
            #expect(request.value(forHTTPHeaderField: "X-Corptie-Host-Principal") == host.principalId?.uuidString.lowercased())
            let body = #"{"schemaVersion":1,"items":[{"id":"second","name":"Second","status":"available"}],"hasMore":false}"#
            return (Data(body.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }, bytes: { _ in throw CancellationError() })
        let first = try JSONDecoder().decode(ClientControlUpdate.self, from: Data(
            #"{"kind":"agents","items":[{"id":"first","name":"First","status":"available"}],"nextCursor":"page2"}"#.utf8))
        let route = try gateway.workspaceTransport(to: host)
        let page = try await ClientControlAPI(transport: route).completeRolePage(first)
        #expect(page.items.map(\.id) == ["first", "second"])
        #expect(page.nextCursor == nil)
    }

    @Test func remoteBotWithoutChatsHasItsOwnGroup() throws {
        let scope = try #require(ClientWorkspaceScope.parse("workspace:\(UUID()):\(UUID()):role")?.scope)
        let key = BotChatKey(roleID: "same", workspace: scope)
        let groups = BotChatGroup<Int>.ordered([0], availableRoleIDs: ["same", try #require(key.scopedRoleID)],
            key: { _ in BotChatKey(roleID: "same") }, row: { $0 })
        #expect(groups.count == 2)
        #expect(groups.last?.id == key && groups.last?.rows == [])
    }
}
