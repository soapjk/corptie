import AppKit
import XCTest
import SwiftUI
import CorptieClientCore
import CorptieConversation
@testable import CorptieMac

private actor RemoteRequests {
    var paths: [String] = []
    var messageIDs: [String] = []

    func reply(_ request: URLRequest) throws -> (Data, HTTPURLResponse) {
        let url = try XCTUnwrap(request.url)
        paths.append(url.path)
        let input = try JSONSerialization.jsonObject(with: XCTUnwrap(request.httpBody)) as? [String: Any]
        let id = try XCTUnwrap(input?["requestId"] as? String)
        var result: [String: Any] = ["schemaVersion": 1, "requestId": id, "status": "completed",
                                     "updatedAt": "now", "sessionId": "source", "kind": "create_task"]
        switch url.path {
        case "/client/v1/projects/create":
            XCTAssertEqual(input?["directoryPath"] as? String, "/remote/demo")
            XCTAssertEqual(input?["description"] as? String, "detail")
            XCTAssertEqual(input?["contributorAgentIds"] as? [String], ["a", "b"])
            result["kind"] = "project_create"
            result["entityResult"] = ["projectId": "p", "name": "Demo"]
        case "/client/v1/projects/p/discussion":
            result["kind"] = "open_project_discussion"
            result["discussionResult"] = ["sessionId": "source", "projectId": "p"]
        case "/client/v1/sessions/source/tasks":
            XCTAssertEqual(input?["projectId"] as? String, "p")
            XCTAssertEqual(input?["mainAgentId"] as? String, "remote-agent")
            result["taskResult"] = ["taskId": "task", "sessionId": "thread", "logicalSessionId": "logical", "projectId": "p"]
        case "/client/v1/sessions/logical/messages":
            messageIDs.append(id)
            if messageIDs.count == 1 { throw URLError(.timedOut) }
            result["kind"] = "message"
            result["sessionId"] = "logical"
            result["status"] = "accepted"
        default: throw ClientConnectionError.invalidResponse
        }
        return (try JSONSerialization.data(withJSONObject: result),
                try XCTUnwrap(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)))
    }
}

final class RemoteProjectFlowTests: XCTestCase {
    func testBranchIdentitySeparatesLocalAndPairedProjectRetries() throws {
        let body = """
        {"schemaVersion":1,"git":true,"defaultName":"Demo","currentBranch":"stable",
         "branches":[{"name":"stable","headOid":"one"},{"name":"next","headOid":"two"}],
         "remoteBranches":[],"remotes":[]}
        """
        var draft = ClientProjectMaintenanceDraft(options: try JSONDecoder().decode(ClientProjectGitOptions.self, from: Data(body.utf8)))
        func local() -> DesktopProjectCreation {
            DesktopProjectCreation(id: "project:test", name: "", description: nil, avatarPath: nil, tags: nil,
                workspaceId: "workspace:local", contributorAgentIds: ["role"], maintenance: draft.maintenance)
        }
        func paired(_ previous: ClientProjectCreation?) -> ClientProjectCreation {
            .retrying(previous, name: "", detail: "", roles: ["role"], path: "/repo", maintenance: draft.maintenance)
        }
        let desktop = local(), remote = paired(nil)
        XCTAssertEqual(local().retrying(desktop).requestId, desktop.requestId)
        XCTAssertEqual(paired(remote).requestId, remote.requestId)
        draft.local = "next"
        XCTAssertNotEqual(local().retrying(desktop).requestId, desktop.requestId)
        XCTAssertNotEqual(paired(remote).requestId, remote.requestId)
        let next = local()
        let value = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(next)) as? [String: Any])
        XCTAssertEqual(value["requestId"] as? String, next.requestId)
        XCTAssertNil(value["directoryPath"])
        XCTAssertEqual(value["workspaceId"] as? String, "workspace:local")
        XCTAssertEqual(value["name"] as? String, "")
        XCTAssertEqual(value["contributorAgentIds"] as? [String], ["role"])
        XCTAssertEqual(value["maintenance"] as? [String: String], ["mode":"local","branch":"next","expectedHead":"two"])
    }

    func testDesktopProjectDisplayDoesNotRenameTheRecord() throws {
        let json = """
        {"id":"p","workspaceId":"w","name":"Demo","description":"","status":"active","profile":"general","tags":[],
         "contributorAgentIds":[],"createdAt":"a","updatedAt":"b","maintenanceBranch":"release/2"}
        """
        var project = try JSONDecoder().decode(Project.self, from: Data(json.utf8))
        XCTAssertEqual(project.displayName, "Demo · release/2")
        XCTAssertEqual(project.name, "Demo")
        project.maintenanceBranch = nil
        let old = try JSONDecoder().decode(Project.self, from: JSONEncoder().encode(project))
        XCTAssertEqual(old.displayName, "Demo")
    }

    func testRetryPreservesFieldsAndRotatesForNewDirectory() {
        let first = ClientProjectCreation.retrying(nil, name: "Demo", detail: "detail", roles: ["b","a"], path: "/one")
        XCTAssertEqual(first.description, "detail")
        XCTAssertEqual(first.contributorRoleIds, ["a","b"])
        XCTAssertEqual(first.requestId, ClientProjectCreation.retrying(first, name: "Demo", detail: "detail",
            roles: ["a","b"], path: "/one").requestId)
        XCTAssertNotEqual(first.requestId, ClientProjectCreation.retrying(first, name: "Demo", detail: "detail",
            roles: ["a","b"], path: "/two").requestId)
    }

    @MainActor func testProjectCreationUsesReceiptWithoutListingProjectsOrTasks() async throws {
        let log = RemoteRequests()
        let route = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: { try await log.reply($0) }, bytes: { _ in throw ClientConnectionError.invalidResponse })
        let target = try await RemoteProjectTarget.create(host: .shared(.init(hostId: UUID(), name: "remote")),
            route: route, input: .retrying(nil, name: "Demo", detail: "detail", roles: ["b", "a"], path: "/remote/demo"))
        XCTAssertEqual(target.id, "p")
        XCTAssertTrue(target.transport === route)
        let paths = await log.paths
        XCTAssertEqual(paths, ["/client/v1/projects/create"])
    }

    @MainActor func testMainWorktreeHintFitsLongPathsWithoutGrowingWithPathLength() throws {
        _ = NSApplication.shared
        for width in [CGFloat(300), CGFloat(468)] {
            var heights: [CGFloat] = []
            for path in ["/root", "/root" + String(repeating: "/long-folder-name", count: 30)] {
                let data = try JSONSerialization.data(withJSONObject: ["kind": "linkedWorktree", "mainPath": path])
                let restriction = try JSONDecoder().decode(ClientProjectDirectory.GitRestriction.self, from: data)
                let host = NSHostingView(rootView: ProjectDirectoryRestrictionView(restriction, localize: L10n) { _ in
                    XCTFail("Presenting a suggestion must not navigate automatically")
                }.frame(width: width))
                let size = host.fittingSize
                XCTAssertEqual(size.width, width, accuracy: 1)
                XCTAssertGreaterThan(size.height, 0)
                heights.append(size.height)
            }
            XCTAssertEqual(heights[0], heights[1], accuracy: 1)
        }
    }

    @MainActor func testRootRejectionExplainsLegacyReceiptAndHTTPError() async throws {
        let input = ClientProjectCreation.retrying(nil, name: "Demo", detail: "", roles: ["a"], path: "/linked")
        for status in [202, 409] {
            let route = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
                data: { request in
                    let code = "PROJECT_REPOSITORY_ROOT_REQUIRED"
                    let body = status == 409 ? #"{"code":"\#(code)"}"# : """
                    {"schemaVersion":1,"requestId":"\(try XCTUnwrap(input.requestId))","kind":"project_create","sessionId":"source",
                     "status":"rejected","updatedAt":"now","errorCode":"\(code)"}
                    """
                    return (Data(body.utf8), try XCTUnwrap(HTTPURLResponse(url: request.url!,
                        statusCode: status, httpVersion: nil, headerFields: nil)))
                }, bytes: { _ in throw ClientConnectionError.invalidResponse })
            do {
                _ = try await RemoteProjectTarget.create(host: .shared(.init(hostId: UUID(), name: "remote")),
                    route: route, input: input)
                XCTFail("A rejected directory must never produce a project")
            } catch let error as BackendError {
                XCTAssertEqual(error.code, "PROJECT_REPOSITORY_ROOT_REQUIRED")
                XCTAssertEqual(error.localizedDescription, L10n(ClientProjectDirectory.rootRequiredMessage))
                XCTAssertTrue(error.localizedDescription.contains("git worktree list"))
            }
        }
    }

    @MainActor func testRemoteSelectionKeepsDraftAndRetriesOnlyMessage() async throws {
        let log = RemoteRequests()
        let route = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: { try await log.reply($0) }, bytes: { _ in throw ClientConnectionError.invalidResponse })
        let draft = UnifiedCreationDraft()
        let image = URL(fileURLWithPath: "/tmp/draft.png")
        draft.imageURLs = [image]
        draft.projectID = "p"
        draft.parentTaskID = "local-only"
        draft.prompt = "hello"
        draft.selectRemote(.init(host: .shared(.init(hostId: UUID(), name: "remote")), transport: route, id: "p", name: "Demo"))
        XCTAssertNil(draft.projectID)
        XCTAssertNil(draft.parentTaskID)
        XCTAssertEqual(draft.prompt, "hello")
        XCTAssertEqual(draft.imageURLs, [image])
        draft.selectProject("p")
        XCTAssertNil(draft.remote)
        XCTAssertEqual(draft.imageURLs, [image])
        draft.selectRemote(.init(host: .shared(.init(hostId: UUID(), name: "brotao")), transport: route, id: "p", name: "Demo"))
        let remote = try XCTUnwrap(draft.remote)
        XCTAssertEqual(remote.target.host.label, "brotao")
        XCTAssertEqual(draft.imageURLs, [image])
        draft.imageURLs = []
        do {
            _ = try await remote.send(text: draft.prompt, urls: [], agent: "remote-agent", provider: "engine")
            XCTFail("Expected the first delivery to time out")
        } catch { XCTAssertEqual(remote.sessionID, "logical") }
        let changed = ProjectPickerItem(id: "p", name: "Demo", maintenanceBranch: "release/2")
        draft.updateRemoteTitle(hostID: "other-device", project: changed)
        draft.updateRemoteTitle(hostID: remote.target.host.id, project: .init(id: "other", name: "Other"))
        XCTAssertEqual(remote.target.name, "Demo")
        draft.updateRemoteTitle(hostID: remote.target.host.id, project: changed)
        XCTAssertEqual(draft.remote?.target.name, "Demo · release/2")
        XCTAssertTrue(draft.remote === remote)
        XCTAssertTrue(remote.target.transport === route)
        let id = try await remote.send(text: draft.prompt, urls: [], agent: "remote-agent", provider: "engine")
        XCTAssertEqual(id, "logical")
        let paths = await log.paths
        let keys = await log.messageIDs
        XCTAssertEqual(paths.count, 4)
        XCTAssertEqual(Set(keys).count, 1)
        draft.remoteSessionID = id
        draft.prepare(.init(projectID: "other"))
        XCTAssertEqual(draft.prompt, "hello")
        XCTAssertNotNil(draft.remote)
        draft.prompt = ""
        draft.prepare(.init(projectID: "p"))
        XCTAssertNil(draft.remote)
        XCTAssertEqual(draft.projectID, "p")
    }
}
