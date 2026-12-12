import XCTest
import CorptieClientCore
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
