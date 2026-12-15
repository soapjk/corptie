import AppKit
import XCTest
import SwiftUI
import CorptieClientCore
import CorptieConversation
@testable import CorptieMac

private actor RemoteRequests {
    var paths: [String] = []
    var principals: [String?] = []

    func reply(_ request: URLRequest) throws -> (Data, HTTPURLResponse) {
        let url = try XCTUnwrap(request.url)
        let path = url.path.components(separatedBy: "/api/").last.map { $0.hasPrefix("/") ? $0 : "/" + $0 } ?? url.path
        paths.append(url.path)
        principals.append(request.value(forHTTPHeaderField: "X-Corptie-Host-Principal"))
        if path.hasSuffix("/session-hierarchy") {
            let data = """
            {"schemaVersion":1,"scope":{"projectId":"p","mode":"roots","queryHash":"abc"},
             "tasks":[{"id":"task:saved","projectId":"p","title":"Existing","logicalSessionId":"logical:saved",
                       "executionStatus":"complete","lifecycleState":"active","updatedAt":"now","archived":false}],
             "ancestors":[],"hasMore":false}
            """
            return (Data(data.utf8), try XCTUnwrap(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)))
        }
        if path.hasSuffix("/capabilities") {
            let data = """
            {"schemaVersion":1,"sessionId":"session:thread","logicalSessionId":"logical:thread","providerId":"engine",
             "readMessages":true,"send":{"available":true},"stop":{"available":true},"readiness":"ready"}
            """
            return (Data(data.utf8), try XCTUnwrap(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)))
        }
        let input = try JSONSerialization.jsonObject(with: XCTUnwrap(request.httpBody)) as? [String: Any]
        let id = try XCTUnwrap(input?["requestId"] as? String)
        var result: [String: Any] = ["schemaVersion": 1, "requestId": id, "status": "completed",
                                     "updatedAt": "now", "sessionId": "source", "kind": "create_task"]
        switch path {
        case "/client/v1/projects/create":
            XCTAssertEqual(input?["directoryPath"] as? String, "/remote/demo")
            XCTAssertEqual(input?["description"] as? String, "detail")
            XCTAssertEqual(input?["contributorAgentIds"] as? [String], ["a", "b"])
            result["kind"] = "project_create"
            result["entityResult"] = ["projectId": "p", "name": "Demo"]
        case "/client/v1/projects/p/tasks":
            XCTAssertEqual(input?["projectId"] as? String, "p")
            XCTAssertEqual(input?["mainAgentId"] as? String, "remote-agent")
            XCTAssertNil(input?["sourceSessionId"])
            result["sessionId"] = ""
            result["taskResult"] = ["taskId": "task:new", "sessionId": "session:thread",
                                    "logicalSessionId": "logical:thread", "projectId": "p"]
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

    @MainActor func testProjectRefreshUsesOneScopedHierarchyReadAndReconcilesRemovedRows() async throws {
        let log = RemoteRequests()
        let base = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: { try await log.reply($0) }, bytes: { _ in throw ClientConnectionError.invalidResponse })
        let host = ClientSharedHost(hostId: UUID(), name: "Device", scope: "workspace", principalId: UUID())
        let route = try base.workspaceTransport(to: host)
        let scope = try XCTUnwrap(route.workspaceScope)
        let store = AppStateStore()
        let directory = store.deviceProjects
        let project = try directory.insert(.init(host: .shared(host), transport: route, id: "p", name: "Demo"), created: true)
        let old = TaskSession.workspace(scope, owner: "logical:old", task: "task:old", project: "p",
            title: "Old", role: "remote-agent", updated: "then", status: "complete")
        directory.accept(old)
        XCTAssertNil(UnifiedCreationContext.resolve(session: old, projectID: "local-project").roleID)
        XCTAssertEqual(UnifiedCreationContext.resolve(session: old, projectID: project.id).roleID, "remote-agent")
        await directory.load(project.id)
        XCTAssertNil(directory.pages[project.id]?.error)
        XCTAssertNil(store.task(scope.scopedID("task:old")))
        XCTAssertEqual(store.activeSessions.map(\.id), [scope.scopedID("logical:saved")])
        XCTAssertEqual(store.activeSessions.first?.title, "Existing")
        let paths = await log.paths
        XCTAssertEqual(paths.count, 1)
        XCTAssertTrue(paths.first?.hasSuffix("/projects/p/session-hierarchy") == true)
    }

    @MainActor func testEmptyProjectAndFirstSessionUseNormalDesktopStateWithoutDiscussion() async throws {
        let log = RemoteRequests()
        let base = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: { try await log.reply($0) }, bytes: { _ in throw ClientConnectionError.invalidResponse })
        let device = ClientSharedHost(hostId: UUID(), name: "Remote", scope: "workspace", principalId: UUID())
        let route = try base.workspaceTransport(to: device)
        let scope = try XCTUnwrap(route.workspaceScope)
        let store = AppStateStore()
        let directory = store.deviceProjects
        let target = RemoteProjectTarget(host: .shared(device), transport: route, id: "p", name: "Demo")
        let project = try directory.insert(target, created: true)
        XCTAssertEqual(directory.projects(on: .shared(device)).map(\.id), [project.id])
        XCTAssertEqual(store.project(project.id)?.displayName, "Demo")
        XCTAssertTrue(directory.expanded.isSuperset(of: [device.id.uuidString, project.id]))
        XCTAssertTrue(store.activeSessions.isEmpty)
        XCTAssertTrue(directory.tasks.isEmpty)
        let draft = UnifiedCreationDraft()
        let image = URL(fileURLWithPath: "/tmp/draft.png")
        draft.imageURLs = [image]
        draft.projectID = "p"
        draft.parentTaskID = "local-only"
        draft.prompt = "hello"
        draft.selectProject(project.id)
        XCTAssertNil(draft.parentTaskID)
        XCTAssertEqual(draft.prompt, "hello")
        XCTAssertEqual(draft.imageURLs, [image])
        let service = UnifiedCreationService(backend: BackendClient(appState: store))
        let input = UnifiedCreationSubmission(requestID: UUID().uuidString, messageID: "message:1",
            deliveryID: "delivery:1", text: draft.prompt, imageURLs: [], projectID: draft.projectID,
            parentTaskID: nil, roleID: "remote-agent", providerID: "engine", modelID: "",
            permission: .init(sandbox: "read-only", approval: "on-request"), serviceTier: "default",
            supportsPermissions: false, supportsServiceTier: false)
        let session = try await service.create(input) { _ in }
        XCTAssertEqual(session.id, scope.scopedID("logical:thread"))
        XCTAssertTrue(session.isReady)
        XCTAssertEqual(store.activeSessions.map(\.id), [session.id])
        XCTAssertEqual(store.task(scope.scopedID("task:new"))?.currentSessionId, session.id)
        XCTAssertTrue(store.state.sessions.isEmpty)
        XCTAssertTrue(store.state.tasks.isEmpty)
        XCTAssertTrue(try directory.route(for: session.id) === route)
        let paths = await log.paths
        let principals = await log.principals
        let prefix = "/client/v1/hosts/\(device.id.uuidString.lowercased())/api/client/v1"
        XCTAssertEqual(paths, [prefix + "/projects/p/tasks", prefix + "/sessions/logical:thread/capabilities"])
        XCTAssertEqual(principals, Array(repeating: device.principalId?.uuidString.lowercased(), count: 2))
        let other = ClientSharedHost(hostId: UUID(), name: device.name, scope: "workspace", principalId: UUID())
        XCTAssertThrowsError(try directory.insert(.init(host: .shared(other), transport: route, id: "p", name: "Demo")))
        let second = try directory.insert(.init(host: .shared(other), transport: base.workspaceTransport(to: other),
            id: "p", name: "Demo"), created: true)
        XCTAssertNotEqual(second.id, project.id)
        let replacement = ClientSharedHost(hostId: device.id, name: device.name, scope: "workspace", principalId: UUID())
        let renewed = try directory.insert(.init(host: .shared(replacement), transport: base.workspaceTransport(to: replacement),
            id: "p", name: "Demo"), created: true)
        XCTAssertNotEqual(renewed.id, project.id)
        XCTAssertThrowsError(try directory.route(for: session.id))
        XCTAssertNil(store.session(session.id))
        XCTAssertTrue(store.activeSessions.isEmpty)
        XCTAssertNotNil(store.project(second.id))
    }
}
