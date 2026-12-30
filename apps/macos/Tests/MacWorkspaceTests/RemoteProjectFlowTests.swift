import AppKit
import Observation
import XCTest
import SwiftUI
import CorptieClientCore
import CorptieConversation
@testable import CorptieMac

private actor RemoteRequests {
    var paths: [String] = []
    var principals: [String?] = []
    private var denied = false
    private var switched = false
    private var editable = false
    func enableCreationPermissions() { editable = true }

    func setDenied(_ value: Bool) { denied = value }

    func reply(_ request: URLRequest) throws -> (Data, HTTPURLResponse) {
        let url = try XCTUnwrap(request.url)
        let path = url.path.components(separatedBy: "/api/").last.map { $0.hasPrefix("/") ? $0 : "/" + $0 } ?? url.path
        paths.append(url.path)
        principals.append(request.value(forHTTPHeaderField: "X-Corptie-Host-Principal"))
        func json(_ value: String, status: Int = 200) throws -> (Data, HTTPURLResponse) {
            (Data(value.utf8), try XCTUnwrap(HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil)))
        }
        if denied { return try json(#"{"code":"HOST_ACCESS_DENIED"}"#, status: 403) }
        if path == "/client/v1/sessions/logical:child/child-delivery" {
            return try json(#"{"logicalSessionId":"logical:child","workerSessionId":"logical:child","parentWorkerSessionId":"logical:saved","title":"Child"}"#)
        }
        if path == "/client/v1/sessions/logical:child/startup-recovery" {
            return try json(#"{"logicalSessionId":"logical:child","workerSessionId":"logical:child","projectId":"p","status":"preparing","canRetry":false}"#)
        }
        if path == "/client/v1/search" {
            XCTAssertTrue(url.query?.contains("projectId=p") == true)
            XCTAssertFalse(url.query?.contains("workspace") == true)
            return try json("""
            {"schemaVersion":1,"query":"Chat","indexState":"ready","items":[
              {"id":"session:b","kind":"session","resourceId":"b","sessionId":"b","projectId":"p","title":"Project Chat",
               "snippet":"","createdAt":"now","archived":false}
            ]}
            """)
        }
        if path == "/client/v1/sessions", url.query?.contains("archived=true") == true {
            if url.query?.contains("cursor=second") != true {
                return try json("""
                {"schemaVersion":1,"items":[
                  {"id":"archived","title":"Archived","sessionKind":"worker","workerSessionId":"session:1","projectId":"p",
                   "archived":true,"executionStatus":"complete","updatedAt":"now"}
                ],"hasMore":true,"nextCursor":"second"}
                """)
            }
            return try json("""
            {"schemaVersion":1,"items":[
              {"id":"active","title":"Active","sessionKind":"assistantChat","executionStatus":"complete","updatedAt":"now"},
              {"id":"shadow","logicalSessionId":"logical:shadow","title":"Shadow","sessionKind":"worker",
               "projectId":"p","workerSessionId":"session:1","shadowOwnerSessionId":"session:1","sessionPurpose":"coordinationShadow",
               "archived":true,"executionStatus":"complete","updatedAt":"now"}
            ],"hasMore":false}
            """)
        }
        if path == "/client/v1/projects/p/avatar" {
            let png = try XCTUnwrap(Data(base64Encoded:
                "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="))
            return (png, try XCTUnwrap(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil,
                                                       headerFields: ["Content-Type": "image/png"])))
        }
        if path == "/client/v1/projects/p/worker-sessions", request.httpMethod == "GET" {
            let selected = url.query == "providerId=engine"
            return try json("""
            {"schemaVersion":1,"sourceSessionId":"","project":{"id":"p","name":"Remote"},
             "defaultRoleId":"remote-agent","agents":[{"id":"other-agent","name":"Other"},{"id":"remote-agent","name":"Remote role"}],
             "providers":[{"id":"disabled","name":"Disabled","available":false,"supportsModels":false},
                          {"id":"engine","name":"Engine","available":true,"supportsModels":true,
                           "supportsReasoning":false,"supportsServiceTier":true,"supportsAccountUsage":true,"supportsPermissions":\(editable)}],
             "permissionDefaults":{"sandbox":"read-only","approvalPolicy":"on-request"},
             "defaultProviderId":"engine","providerId":\(selected ? "\"engine\"" : "null"),"currentModel":"remote-model",
             "models":\(selected ? #"[{"id":"remote-model","name":"Model","reasoningLevels":[],"serviceTiers":[{"id":"fast","name":"Fast"}]}]"# : "[]")}
            """)
        }
        if path == "/client/v1/provider-settings/quotas" {
            let hostID = try XCTUnwrap(url.path.split(separator: "/").dropFirst(3).first)
            return try json("""
            {"serverId":"\(hostID)","groups":[{"id":"engine","name":"Engine","state":"available","accounts":[
             {"id":"a","name":"Other","current":false,"state":"available","usage":{"provider":"engine","model":"other"}},
             {"id":"b","name":"Current","current":true,"state":"available","usage":{"provider":"engine","model":"remote-model",
              "available":true,"rateLimits":{"primary":{"usedPercent":35}}}}]}]}
            """)
        }
        if path.hasSuffix("/session-hierarchy") {
            let data = """
            {"schemaVersion":1,"scope":{"projectId":"p","mode":"roots","queryHash":"abc"},
             "workerSessions":[{"id":"logical:saved","projectId":"p","title":"Existing","logicalSessionId":"logical:saved","currentSessionId":"runtime:saved",
                       "executionStatus":"complete","lifecycleState":"active","updatedAt":"now","archived":false}],
             "ancestors":[],"hasMore":false}
            """
            return (Data(data.utf8), try XCTUnwrap(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)))
        }
        if path.hasSuffix("/capabilities") {
            XCTAssertEqual(request.value(forHTTPHeaderField: "Accept"), "application/json; profile=corptie-workspace-session")
            let data = """
            {"schemaVersion":1,"sessionId":"session:thread","logicalSessionId":"logical:thread","providerId":"\(switched ? "other" : "engine")",
             "currentModel":"remote-model","switchModel":{"available":true},"switchReasoning":{"available":true},
             "switchServiceTier":{"available":true},"routingVersion":\(switched ? 3 : 2),
             "sandbox":"read-only","approvalPolicy":"on-request","workspace":{
                "roleId":"remote-agent","roleName":"Remote role","workerSessionId":"logical:thread","superAgentEnabled":false,"superAgentRevision":4,
                "switchProvider":{"available":true},
                "providers":[{"id":"engine","name":"Engine","available":true,"capabilities":["session.create","configuration.model.list",
                  "configuration.model.switch","configuration.reasoning.switch","configuration.serviceTier.switch","usage.account.read","usage.session.read"]},
                  {"id":"other","name":"Other","available":true,"capabilities":["session.create","configuration.model.list","configuration.model.switch"]}]},
             "readMessages":true,"send":{"available":true},"stop":{"available":true},"readiness":"ready"}
            """
            return (Data(data.utf8), try XCTUnwrap(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)))
        }
        if path == "/client/v1/sessions/logical:thread/composer" {
            let body = try request.httpBody.flatMap { try JSONSerialization.jsonObject(with: $0) as? [String: Any] }
            if request.httpMethod == "POST" {
                XCTAssertEqual(body?["expectedRoutingVersion"] as? Int, switched ? 3 : 2)
            }
            if let settings = body?["permissions"] as? [String: String] {
                XCTAssertEqual(settings, ["sandbox": "workspace-write", "approvalPolicy": "on-request"])
                XCTAssertNil(body?["expectedPermissions"])
                return try json(#"{"schemaVersion":1,"sessionId":"session:thread","logicalSessionId":"logical:thread","routingVersion":2,"sandbox":"workspace-write","approvalPolicy":"on-request"}"#)
            }
            if let target = body?["switchProvider"] as? [String: Any] {
                XCTAssertEqual(target["providerId"] as? String, "other")
                XCTAssertEqual(target["confirmed"] as? Bool, true)
                switched = true
                return try json(#"{"schemaVersion":1,"sessionId":"session:thread","logicalSessionId":"logical:thread","routingVersion":2,"providerId":"other","status":"committed"}"#)
            }
            let provider = switched || url.query == "providerId=other" ? "other" : "engine"
            let model = body?["model"] as? String ?? "remote-model"
            let tier = body?["serviceTier"] as? String ?? "default"
            let level = body?["reasoningLevel"] as? String ?? "medium"
            return try json("""
            {"schemaVersion":1,"sessionId":"session:thread","providerId":"\(provider)","routingVersion":\(switched ? 3 : 2),
             "currentModel":"\(model)","currentServiceTier":"\(tier)","currentReasoningLevel":"\(level)",
             "models":[{"id":"remote-model","name":"\(provider) model","reasoningLevels":["medium","high"],
                        "serviceTiers":[{"id":"priority","name":"Fast"}]}],
             "switchModel":{"available":true},"switchReasoning":{"available":true},"switchServiceTier":{"available":true}}
            """)
        }
        let input = try JSONSerialization.jsonObject(with: XCTUnwrap(request.httpBody)) as? [String: Any]
        let id = try XCTUnwrap(input?["requestId"] as? String)
        var result: [String: Any] = ["schemaVersion": 1, "requestId": id, "status": "completed",
                                     "updatedAt": "now", "sessionId": "source", "kind": "create_task"]
        switch path {
        case "/client/v1/sessions/logical:saved/update":
            XCTAssertEqual(input?["titleSessionId"] as? String, "runtime:saved")
            XCTAssertEqual(input?["title"] as? String, "New title")
            result["kind"] = "worker_session_update"
            result["entityResult"] = ["workerSessionId": "logical:saved", "logicalSessionId": "logical:saved"]
        case "/client/v1/sessions/logical:saved/archive":
            XCTAssertEqual(input?["archived"] as? Bool, true)
            result["kind"] = "worker_session_archive"
            result["entityResult"] = ["logicalSessionId": "logical:saved", "archived": true] as [String: Any]
        case "/client/v1/sessions/logical:thread/update":
            XCTAssertEqual(input?["coordinationEnabled"] as? Bool, true)
            result["sessionId"] = ""
            result["kind"] = "task_update"
            result["entityResult"] = ["logicalSessionId": "logical:thread", "sessionId": "session:thread",
                "workerSessionId": "logical:thread", "coordinationEnabled": true, "resourceVersion": 5]
        case "/client/v1/chats/create":
            XCTAssertEqual(input?["agentId"] as? String, "remote-agent")
            XCTAssertEqual((input?["initialMessage"] as? [String: Any])?["text"] as? String, "hello")
            XCTAssertNil(input?["projectId"])
            result["kind"] = "chat_create"
            result["entityResult"] = ["logicalSessionId": "logical:chat", "sessionId": "session:bound", "title": "Chat"]
        case "/client/v1/projects/create":
            XCTAssertEqual(input?["directoryPath"] as? String, "/remote/demo")
            XCTAssertEqual(input?["description"] as? String, "detail")
            XCTAssertNil(input?["contributorAgentIds"])
            result["kind"] = "project_create"
            result["entityResult"] = ["projectId": "p", "name": "Demo"]
        case "/client/v1/projects/p/worker-sessions":
            XCTAssertEqual(input?["projectId"] as? String, "p")
            XCTAssertEqual(input?["mainAgentId"] as? String, "remote-agent")
            XCTAssertEqual((input?["initialMessage"] as? [String: Any])?["text"] as? String, "hello")
            XCTAssertNil(input?["sourceSessionId"])
            result["sessionId"] = ""
            result["taskResult"] = ["workerSessionId": "logical:thread", "sessionId": "session:thread",
                                    "logicalSessionId": "logical:thread", "projectId": "p"]
        default: throw ClientConnectionError.invalidResponse
        }
        return (try JSONSerialization.data(withJSONObject: result),
                try XCTUnwrap(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)))
    }
}

private let savedWorker = #"{"id":"logical:saved","projectId":"p","title":"Existing","currentSessionId":"runtime:saved","executionStatus":"complete","lifecycleState":"active","updatedAt":"now"}"#
private let savedRuntime = #"{"id":"runtime:saved","workerSessionId":"logical:saved","title":"Existing","sessionKind":"worker","projectId":"p","pinned":true,"lastAgentMessageSequence":6,"lastReadMessageSequence":3,"executionStatus":"complete","updatedAt":"now"}"#
private let chatRows = """
             {"id":"a","logicalSessionId":"logical:shared","title":"Chat","sessionKind":"assistantChat",
              "lastAgentMessageSequence":4,"lastReadMessageSequence":2,"executionStatus":"complete","updatedAt":"now"},
             {"id":"b","logicalSessionId":"logical:project","title":"Project Chat","sessionKind":"projectChat",
              "projectId":"p","executionStatus":"running","updatedAt":"now"},
             {"id":"c","logicalSessionId":"logical:wrong","title":"Unclassified","sessionKind":"assistantChat",
              "projectId":"p","executionStatus":"running","updatedAt":"now"},
             {"id":"d","title":"Missing owner","sessionKind":"assistantChat","executionStatus":"complete","updatedAt":"now"}
             """

private func inventoryFrame(_ revision: Int, after: Int? = nil, workers: String = "", sessions: String = "",
                            removedWorkers: String = "", removedSessions: String = "") -> String {
    let projects = after == nil ? #"{"id":"p","name":"Demo","status":"active","updatedAt":"now"}"# : ""
    return """
    {"revision":\(revision),"baseRevision":\(after.map(String.init) ?? "null"),"reset":\(after == nil),
     "upserts":{"projects":[\(projects)],"workerSessions":[\(workers)],"sessions":[\(sessions)]},
     "deletes":{"projects":[],"workerSessions":[\(removedWorkers)],"sessions":[\(removedSessions)]}}
    """.replacingOccurrences(of: "\n", with: "")
}
private func inventoryDelta(_ frame: String) throws -> ClientInventoryDelta {
    try JSONDecoder().decode(ClientInventoryDelta.self, from: Data(frame.utf8))
}

final class RemoteProjectFlowTests: XCTestCase {
    @MainActor func testWindowsRegistrationCanConnectInBothDirections() throws {
        let id = UUID()
        func entry(_ name: String, _ epoch: Int) throws -> CloudDevice {
            try JSONDecoder().decode(CloudDevice.self, from: Data("""
            {"id":"\(id)","kind":"windows","relay":{"host":"approval","client":["account","approval"]},"displayName":"\(name)","publicKeyAlgorithm":"X25519",
             "publicKey":"fixture","authEpoch":\(epoch),"createdAt":0,"updatedAt":0,"lastSeenAt":0}
            """.utf8))
        }
        let pc = try entry("PC", 1)
        let device = ProjectDevice.cloud(pc)
        XCTAssertEqual(device.deviceIcon, .windows)
        XCTAssertFalse(device.isConfiguredSSH)
        XCTAssertTrue(device.hasSameAccess(as: .cloud(try entry("renamed", 1))))
        XCTAssertFalse(device.hasSameAccess(as: .cloud(try entry("PC", 2))))
        XCTAssertEqual(CloudRemoteAccessController.accountClients([pc])[pc.id], pc)
    }

    @MainActor func testSavedSSHIconsFollowThePinAndPreferTheLiveStreamToLateDiscovery() throws {
        let cache = SSHDeviceIcons()
        let host = SSHConnectionResource(connectionId: "saved", label: "Build", hostIdentity: "pin", hostAlias: "build")
        let changed = SSHConnectionResource(connectionId: host.id, label: host.label, hostIdentity: "other", hostAlias: host.hostAlias)
        let grant = try JSONDecoder().decode(ClientSharedHost.self, from: Data("""
        {"hostId":"\(UUID())","name":"Build","scope":"workspace","principalId":"\(UUID())",
         "connectionId":"saved","hostIdentity":"pin","deviceIcon":"ubuntu"}
        """.utf8))
        cache.restore([grant])
        XCTAssertEqual(cache.icon(for: host), .ubuntu)
        XCTAssertEqual(cache.icon(for: changed), .computer)
        cache.update(.debian, for: host)
        cache.restore([grant])
        XCTAssertEqual(cache.icon(for: host), .debian)
        cache.restore([])
        XCTAssertEqual(cache.icon(for: host), .computer)
        cache.restore([grant])
        withObservationTracking { _ = cache.icon(for: host) } onChange: {
            XCTFail("Repeated reports should not invalidate the selector")
        }
        cache.update(.ubuntu, for: host)
        cache.update(nil, for: host)
        cache.update(.computer, for: host)
        cache.restore([grant])
    }

    @MainActor func testSSHIconUpdatesOnFirstStreamAndManualReconnectWithoutDeviceSettings() async throws {
        let temp = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: temp) }
        let host = SSHConnectionResource(connectionId: UUID().uuidString, label: "Build", hostIdentity: "pin", hostAlias: "build")
        let selected = ProjectDevice.configured(host)
        let grant = ClientSharedHost(hostId: UUID(), name: host.label, scope: "workspace", principalId: UUID())
        let endpoint = try BackendEndpoint(XCTUnwrap(URL(string: "http://127.0.0.1")))
        let base = BackendTransport(endpoint: endpoint, data: { _ in
            XCTFail("Resolving a stream icon should not require another request")
            throw ClientConnectionError.invalidResponse
        }, bytes: { request in
            let url = try XCTUnwrap(request.url)
            let resumed = url.query?.contains("stateRevision=1") == true
            let ready = #"{"schemaVersion":2,"pushPayloads":true,"eventRecovery":"server-snapshot"}"#
            let delta = resumed ? inventoryFrame(2, after: 1) : inventoryFrame(1)
            let stream = AsyncThrowingStream<Data, Error> { continuation in
                continuation.yield(Data("event: stream-ready\ndata: \(ready)\n\nevent: inventory-delta\ndata: \(delta)\n\n".utf8))
                if !resumed { continuation.finish(throwing: URLError(.networkConnectionLost)) }
            }
            return (BackendByteStream(chunks: stream), try XCTUnwrap(HTTPURLResponse(url: url, statusCode: 200,
                httpVersion: nil, headerFields: ["Content-Type": "text/event-stream",
                                                "X-Corptie-Device-Icon": resumed ? "debian" : "ubuntu"])))
        })
        let route = try base.workspaceTransport(to: grant)
        let directory = DesktopProjectDirectory(openHost: { target in
            XCTAssertEqual(target, selected)
            return route
        })
        let project = try directory.insert(.init(host: selected, transport: route, id: "p", name: "Demo"))
        XCTAssertEqual(selected.deviceIcon, .computer)
        let cache = ClientInventoryStore(directory: temp)
        for expected in [DeviceIcon.ubuntu, .debian] {
            if expected == .debian {
                XCTAssertNil(directory.connection(to: selected))
                XCTAssertNotNil(directory.pages[host.id]?.error)
                await directory.connect(host)
                XCTAssertTrue(directory.connection(to: selected) === route)
            }
            let stream = directory.observeInventory(host.id, route: route, cache: cache)
            defer { stream.cancel() }
            for _ in 0..<160 {
                if selected.deviceIcon == expected && (expected != .ubuntu || directory.connection(to: selected) == nil) { break }
                try await Task.sleep(for: .milliseconds(20))
            }
            XCTAssertEqual(selected.deviceIcon, expected)
            XCTAssertEqual(directory.titleDevice(for: project.id)?.icon, expected)
            XCTAssertEqual(directory.creationHosts.first { $0.id != DesktopProjectDirectory.localID }?.device.icon, expected)
        }
        XCTAssertTrue(directory.connection(to: selected) === route)
    }

    @MainActor func testEverySSHHostStartsOncePerLaunchAndFailureDoesNotRetry() async throws {
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let host = SSHConnectionResource(connectionId: "saved", label: "Studio", hostIdentity: "mac-a", hostAlias: "studio")
        let other = SSHConnectionResource(connectionId: "other", label: "Desk", hostIdentity: "mac-b", hostAlias: "desk")
        let saved: [ProjectDevice] = [.configured(host), .configured(other)]
        var attempts: [String:Int] = [:]
        func launch() -> DesktopProjectDirectory {
            DesktopProjectDirectory(defaults: defaults, openHost: {
                attempts[$0.id, default: 0] += 1
                throw URLError(.cannotConnectToHost)
            })
        }
        let directory = launch()
        await directory.discover(loadProjects: false) { saved }
        for _ in 0..<100 where attempts.count < 2 { await Task.yield() }
        XCTAssertEqual(attempts, [host.id:1, other.id:1])
        XCTAssertNotNil(directory.pages[host.id]?.error)
        directory.disconnect(host)
        await directory.discover { saved }
        await directory.load(other.id)
        await Task.yield()
        XCTAssertTrue(directory.manuallyDisconnected(host))
        XCTAssertEqual(attempts, [host.id:1, other.id:1])
        let reopened = launch()
        await reopened.discover { saved }
        for _ in 0..<100 where attempts.values.reduce(0,+) < 4 { await Task.yield() }
        XCTAssertEqual(attempts, [host.id:2, other.id:2])
        XCTAssertFalse(reopened.manuallyDisconnected(host))
        await reopened.connect(other)
        XCTAssertEqual(attempts[other.id], 3)
    }

    @MainActor func testDeviceFilterSupportsMultipleHostsAndNeverHidesEverything() {
        var filter = DeviceScopeSelection()
        let local = DesktopProjectDirectory.localID
        let available: Set<String> = [local, "a", "b"]
        XCTAssertTrue(filter.includes(local))
        filter.select(["a", "b"], available: available)
        XCTAssertFalse(filter.includes(local))
        XCTAssertTrue(filter.includes("a"))
        XCTAssertTrue(filter.includes("b"))
        filter.select(filter.ids, available: [local, "a"])
        XCTAssertEqual(filter.ids, ["a"])
        filter.select(filter.ids, available: [local, "b"])
        XCTAssertNil(filter.ids)
        filter.select(available, available: available)
        XCTAssertNil(filter.ids)
    }

    @MainActor func testDeviceScopePersistsAndRequiresAuthoritativeRemovalAfterSSHFailure() async throws {
        let suite = "RemoteProjectFlowTests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let host = ProjectDevice.configured(.init(connectionId: "ssh:one", label: "Build", hostIdentity: "A", hostAlias: "one"))
        let other = ProjectDevice.configured(.init(connectionId: "ssh:two", label: "Build", hostIdentity: "B", hostAlias: "two"))
        func offlineDirectory() -> DesktopProjectDirectory {
            DesktopProjectDirectory(defaults: defaults, openHost: { _ in throw URLError(.cannotConnectToHost) })
        }
        let first = offlineDirectory()
        await first.discover { [host, other] }
        first.selectDevices([host.id])
        for _ in 0..<100 where first.pages[host.id]?.error == nil { await Task.yield() }
        await first.load(host.id)
        XCTAssertNotNil(first.pages[host.id]?.error)
        XCTAssertNil(first.connection(to: host))
        XCTAssertFalse(first.allowsCreation(in: nil))
        XCTAssertEqual(first.coverage, .init(local: false, remote: true))

        let directory = offlineDirectory()
        XCTAssertEqual(directory.selection.ids, [host.id])
        await directory.discover { throw URLError(.notConnectedToInternet) }
        XCTAssertNotNil(directory.discoveryError)
        XCTAssertEqual(directory.selection.ids, [host.id])
        XCTAssertFalse(directory.includesLocal)
        directory.selectDevices([host.id, DesktopProjectDirectory.localID])
        XCTAssertEqual(DesktopProjectDirectory(defaults: defaults).selection.ids, [host.id, DesktopProjectDirectory.localID])
        directory.selectDevices([host.id])
        await directory.discover {
            XCTAssertEqual(directory.selection.ids, [host.id])
            return [host, other]
        }
        XCTAssertNil(directory.discoveryError)
        XCTAssertEqual(directory.visibleHosts.map(\.id), [host.id])
        XCTAssertTrue(directory.includesDevice(host))
        XCTAssertFalse(directory.includesDevice(other))
        for _ in 0..<100 where directory.pages[host.id]?.error == nil || directory.pages[other.id]?.error == nil {
            await Task.yield()
        }
        let previous = directory.revision
        await directory.discover(refresh: false) { XCTFail("Repeated tab discovery"); return [] }
        directory.selectDevices([host.id])
        XCTAssertEqual(directory.revision, previous)
        let original = try XCTUnwrap(directory.managementSources.first)
        XCTAssertFalse(original.route.local)
        XCTAssertFalse(directory.canUse(original))
        await directory.discover { [other] }
        XCTAssertEqual(directory.selection.ids, [host.id])
        XCTAssertFalse(directory.includesLocal)
        XCTAssertTrue(directory.managementSources.isEmpty)
        XCTAssertFalse(directory.allowsCreation(in: nil))
        XCTAssertEqual(DesktopProjectDirectory(defaults: defaults).selection.ids, [host.id])
        directory.selectDevices([DesktopProjectDirectory.localID])
        XCTAssertEqual(directory.coverage, .init(local: true, remote: false))
        XCTAssertTrue(directory.allowsCreation(in: nil))
        XCTAssertNil(AppStateStore().deviceProjects.selection.ids)
    }

    @MainActor func testRemoteSearchAndArchiveUseOnlyTheSelectedWorkspace() async throws {
        let log = RemoteRequests()
        let base = BackendTransport(endpoint: try BackendEndpoint(XCTUnwrap(URL(string: "http://127.0.0.1"))),
            data: { try await log.reply($0) }, bytes: { _ in throw ClientConnectionError.invalidResponse })
        let store = AppStateStore()
        let directory = store.deviceProjects
        let shared = ClientSharedHost(hostId: UUID(), name: "Server", scope: "workspace", principalId: UUID())
        let host = ProjectDevice.shared(shared)
        let route = try base.workspaceTransport(to: shared)
        let scope = try XCTUnwrap(route.workspaceScope)
        let project = try directory.insert(.init(host: host, transport: route, id: "p", name: "Demo"))
        directory.selectDevices([host.id], loadProjects: false)
        XCTAssertTrue(directory.allowsCreation(in: project.id))
        XCTAssertFalse(directory.allowsCreation(in: "p"))
        try directory.receive(inventoryDelta(inventoryFrame(1, sessions: chatRows)), on: host.id, route: route)
        let query = UnifiedSearchRequest(query: "Chat", scope: "titles", projectID: project.id)
        let source = try XCTUnwrap(DeviceSearchSource(host: host, route: route, request: query))
        XCTAssertNil(DeviceSearchSource(host: host, route: route,
            request: .init(query: "Chat", scope: "titles", projectID: "p")))
        let other = ClientSharedHost(hostId: shared.id, name: "Server", scope: "workspace", principalId: UUID())
        XCTAssertNil(DeviceSearchSource(host: .shared(other), route: try base.workspaceTransport(to: other), request: query))
        let page = try await source.fetch(source.request, nil)
        let hit = try XCTUnwrap(page.items.first)
        XCTAssertEqual(directory.searchTarget(hit, on: host), scope.scopedID("logical:project"))
        let before = store.activeSessions.map(\.id)
        await directory.load(DesktopProjectDirectory.archiveKey(host.id))
        let parentID = scope.scopedID("session:1")
        let shadowID = scope.scopedID("logical:shadow")
        XCTAssertEqual(directory.archives[host.id]?.map(\.id), [parentID, shadowID])
        XCTAssertEqual(directory.archivedSessions[shadowID]?.outlineParentID, parentID)
        XCTAssertNil(directory.archivedTask(shadowID))
        XCTAssertEqual(store.activeSessions.map(\.id), before)
        XCTAssertTrue(store.state.sessions.isEmpty)
        let principals = await log.principals
        XCTAssertEqual(principals, Array(repeating: shared.principalId?.uuidString.lowercased(), count: 3))
        directory.selectDevices([DesktopProjectDirectory.localID])
        XCTAssertNil(directory.searchTarget(hit, on: host))
        XCTAssertFalse(directory.allowsCreation(in: project.id))
        XCTAssertTrue(try directory.route(for: project.id) === route)
        directory.selectDevices([host.id], loadProjects: false)
        let renamed = ClientSharedHost(hostId: shared.id, name: "Renamed", scope: "workspace", principalId: shared.principalId)
        await directory.discover(loadProjects: false) { [.shared(renamed)] }
        XCTAssertTrue(directory.includesDevice(host))
        XCTAssertTrue(try directory.route(for: project.id) === route)
        await directory.discover(loadProjects: false) { [.shared(other)] }
        XCTAssertEqual(directory.selection.ids, [host.id])
        XCTAssertFalse(directory.includesDevice(host))
        XCTAssertTrue(directory.includesDevice(.shared(other)))
        XCTAssertNil(directory.connection(to: host))
        XCTAssertNil(directory.searchTarget(hit, on: host))
        XCTAssertThrowsError(try directory.route(for: project.id))
        XCTAssertNil(directory.archives[host.id])
    }

    @MainActor func testRemoteChatsKeepTheirDeviceAndSurviveProjectRefresh() async throws {
        let log = RemoteRequests()
        let base = BackendTransport(endpoint: try BackendEndpoint(XCTUnwrap(URL(string: "http://127.0.0.1"))),
            data: { try await log.reply($0) }, bytes: { _ in throw ClientConnectionError.invalidResponse })
        let store = AppStateStore()
        let directory = store.deviceProjects
        let hosts = ["A", "B"].map { ClientSharedHost(hostId: UUID(), name: $0, scope: "workspace", principalId: UUID()) }
        var ids = [String]()
        for host in hosts {
            let route = try base.workspaceTransport(to: host)
            let scope = try XCTUnwrap(route.workspaceScope)
            let project = try directory.insert(.init(host: .shared(host), transport: route, id: "p", name: "Demo"))
            try directory.receive(inventoryDelta(inventoryFrame(1, workers: savedWorker, sessions: chatRows)),
                                  on: host.id.uuidString, route: route)
            let id = scope.scopedID("logical:shared")
            ids.append(id)
            var chat = try XCTUnwrap(store.session(id))
            XCTAssertEqual(directory.titleDevice(for: id)?.name, host.name)
            XCTAssertEqual(directory.titleDevice(for: id)?.id, host.id.uuidString)
            XCTAssertEqual(directory.titleDevice(for: id), directory.titleDevice(for: project.id))
            XCTAssertTrue(try directory.route(for: id) === route)
            XCTAssertEqual(chat.lastAgentMessageSequence, 4)
            chat.lastReadMessageSequence = 4
            directory.accept(chat)
            try directory.receive(inventoryDelta(inventoryFrame(2, after: 1, sessions: chatRows)),
                                  on: host.id.uuidString, route: route)
            XCTAssertEqual(store.session(id)?.lastReadMessageSequence, 4)
            XCTAssertEqual(store.session(scope.scopedID("logical:project"))?.projectId, project.id)
            let attachedChat = try XCTUnwrap(store.session(scope.scopedID("logical:wrong")))
            XCTAssertEqual(attachedChat.projectId, project.id)
            XCTAssertFalse(attachedChat.isPersonalChat)
            XCTAssertNil(store.task(attachedChat.id))
            let unbound = try XCTUnwrap(store.session(scope.scopedID("d")))
            XCTAssertNil(unbound.logicalSessionId)
            XCTAssertNil(store.task(unbound.id))
            XCTAssertThrowsError(try directory.route(for: unbound.id))
            XCTAssertNotNil(store.session(scope.scopedID("logical:saved")))
        }
        XCTAssertNotEqual(ids[0], ids[1])
        XCTAssertEqual(store.activeSessions.count, 10)
        directory.selectDevices([DesktopProjectDirectory.localID, hosts[0].id.uuidString], loadProjects: false)
        XCTAssertTrue(directory.includes("session:local"))
        XCTAssertTrue(directory.includes(ids[0]))
        XCTAssertFalse(directory.includes(ids[1]))
        XCTAssertNil(directory.titleDevice(for: "session:local"))
        directory.selectDevices([DesktopProjectDirectory.localID])
        XCTAssertFalse(directory.includes(ids[0]))
        XCTAssertNotNil(try directory.route(for: ids[0]))
        XCTAssertThrowsError(try directory.route(for: "session:local"))
    }

    @MainActor func testRemoteComposerUsesTargetActionsRoleUsageAndVersionedSettings() async throws {
        let log = RemoteRequests()
        let baseURL = try XCTUnwrap(URL(string: "http://127.0.0.1"))
        let base = BackendTransport(endpoint: try BackendEndpoint(baseURL),
            data: { try await log.reply($0) }, bytes: { _ in throw ClientConnectionError.invalidResponse })
        let host = ClientSharedHost(hostId: UUID(), name: "Device", scope: "workspace", principalId: UUID())
        let route = try base.workspaceTransport(to: host)
        let scope = try XCTUnwrap(route.workspaceScope)
        let store = AppStateStore()
        let backend = BackendClient(appState: store)
        let target = RemoteProjectTarget(host: .shared(host), transport: route, id: "p", name: "Demo")
        _ = try store.deviceProjects.insert(target)
        let initial = TaskSession.workspace(scope, owner: "logical:thread", project: "p", title: "T",
            role: "remote-agent", updated: "now", status: "complete")
        store.deviceProjects.accept(initial)
        await backend.refreshWorkspaceCapabilities(for: initial)
        let session = try XCTUnwrap(store.session(initial.id))
        XCTAssertEqual(session.workspaceConfiguration?.roleName, "Remote role")
        XCTAssertTrue(session.canSwitchProviderNow)
        XCTAssertEqual(session.actions?.switchServiceTier?.available, true)
        XCTAssertEqual(session.superAgentEnabled, false)
        let catalog = ProviderCatalogStore(baseURL: baseURL, publishError: { _ in })
        catalog.bind(target, session: session)
        XCTAssertEqual(catalog.agentProviders.map(\.displayName), ["Engine", "Other"])
        XCTAssertTrue(catalog.agentProviders[0].supports("usage.account.read"))
        XCTAssertTrue(catalog.agentProviders[0].supports("usage.session.read"))
        XCTAssertFalse(catalog.agentProviders[1].supports("usage.account.read"))
        let models = try await catalog.fetchModels(for: "engine", forceRefresh: false)
        let other = try await catalog.fetchModels(for: "other", forceRefresh: false)
        XCTAssertEqual(models.models.first?.name, "engine model")
        XCTAssertEqual(other.models.first?.name, "other model")
        XCTAssertTrue(catalog.modelLoadError(ClientServiceFailure(statusCode: 500, code: "ENOENT"), provider: "engine").contains("Device"))
        let blocked = TaskSession.workspace(scope, owner: "logical:thread", project: "p", title: "T",
            role: "remote-agent", updated: "now", status: "blocked", existing: session)
        store.deviceProjects.accept(blocked)
        let permissions = try await backend.configureComposer(session: blocked,
            setting: .permissions(sandbox: "workspace-write", approvalPolicy: "on-request"))
        XCTAssertEqual(permissions.external?.sandbox, "workspace-write")
        XCTAssertEqual(permissions.executionTaskStatus, .blocked)
        let fast = try await backend.configureComposer(session: permissions, setting: .serviceTier("priority"))
        XCTAssertEqual(fast.external?.currentServiceTier, "priority")
        let reasoning = try await backend.configureComposer(session: fast, setting: .reasoning("high"))
        XCTAssertEqual(reasoning.external?.currentReasoningLevel, "high")
        try await backend.setWorkspaceSuperMode(true, session: reasoning)
        let active = try XCTUnwrap(store.session(session.id))
        XCTAssertEqual(active.superAgentEnabled, true)
        XCTAssertEqual(active.workspaceMode?.revision, 5)
        var refreshed = TaskSession.workspace(scope, owner: "logical:thread", project: "p",
            title: "T", role: "remote-agent", updated: "later", status: "complete", existing: active)
        XCTAssertEqual(refreshed.actions, active.actions)
        XCTAssertEqual(refreshed.workspaceConfiguration, active.workspaceConfiguration)
        XCTAssertEqual(refreshed.superAgentEnabled, true)
        func inventoryMode(_ revision: Int) throws -> ClientSession {
            try JSONDecoder().decode(ClientSession.self, from: Data("""
            {"id":"session:thread","logicalSessionId":"logical:thread","workerSessionId":"logical:thread",
             "title":"T","sessionKind":"worker","superAgentEnabled":false,"superAgentRevision":\(revision),
             "executionStatus":"complete","updatedAt":"later"}
            """.utf8))
        }
        refreshed.applyDirectoryRow(try inventoryMode(4), previous: active)
        XCTAssertEqual(refreshed.superAgentEnabled, true)
        refreshed.applyDirectoryRow(try inventoryMode(6), previous: active)
        XCTAssertEqual(refreshed.superAgentEnabled, false)
        XCTAssertEqual(refreshed.workspaceMode?.revision, 6)
        let status = await backend.switchComposerProvider(session: active, to: "other")
        XCTAssertEqual(status, .committed)
        let switched = try XCTUnwrap(store.session(session.id))
        XCTAssertEqual(switched.external?.provider, "other")
        XCTAssertEqual(switched.superAgentEnabled, true)
        let model = try await backend.configureComposer(session: switched, setting: .model("second"))
        XCTAssertEqual(model.external?.currentModel, "second")
        do {
            _ = try await backend.configureComposer(session: active, setting: .model("stale"))
            XCTFail("stale Session must never submit a model change")
        } catch let failure as ClientServiceFailure {
            XCTAssertEqual(failure.code, "STALE_SESSION_ROUTE")
        }
        let paths = await log.paths
        let principals = await log.principals
        XCTAssertEqual(paths.count, 10)
        XCTAssertTrue(paths.allSatisfy { $0.contains("/hosts/\(host.id.uuidString.lowercased())/api/client/v1/sessions/logical:thread/") })
        XCTAssertTrue(principals.allSatisfy { $0 == host.principalId?.uuidString.lowercased() })
        XCTAssertTrue(store.state.sessions.isEmpty)
    }

    @MainActor func testRemoteDraftUsesScopedCatalogAndClearsPreviousChoicesWithoutReloadingOnTyping() async throws {
        let log = RemoteRequests()
        let base = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: { try await log.reply($0) }, bytes: { _ in throw ClientConnectionError.invalidResponse })
        let host = ClientSharedHost(hostId: UUID(), name: "Remote", scope: "workspace", principalId: UUID())
        let route = try base.workspaceTransport(to: host)
        let directory = DesktopProjectDirectory()
        let project = try directory.insert(.init(host: .shared(host), transport: route, id: "p", name: "Remote"))
        let local = ProviderCatalogStore(baseURL: base.endpoint.baseURL, publishError: { _ in })
        let draft = UnifiedCreationDraft()
        draft.selectProject("p")
        draft.roleID = "local-agent"
        draft.selectModel(provider: "local", model: "local-model")
        draft.reasoningLevel = "high"
        draft.serviceTier = "fast"
        draft.prompt = "hello"
        draft.selectProject(project.id)
        XCTAssertNil(draft.catalog(local: local, directory: directory))
        XCTAssertNil(draft.roleID)
        XCTAssertTrue(draft.providerID.isEmpty)
        await draft.loadWorkspaceOptions(directory: directory, baseURL: base.endpoint.baseURL)
        let catalog = try XCTUnwrap(draft.catalog(local: local, directory: directory))
        XCTAssertTrue(catalog.workspace?.transport === route)
        draft.reconcile(roles: catalog.roles, catalog: catalog)
        XCTAssertEqual(draft.roleID, "remote-agent")
        draft.selectRole("other-agent", on: draft.hostID)
        draft.reconcile(roles: catalog.roles, catalog: catalog)
        XCTAssertEqual(draft.roleID, "other-agent")
        XCTAssertEqual(draft.providerID, "engine")
        XCTAssertEqual(draft.modelID, "remote-model")
        XCTAssertNil(draft.reasoningLevel)
        XCTAssertEqual(draft.serviceTier, "default")
        XCTAssertEqual(catalog.creationProviders.map(\.id), ["engine"])
        let provider = try XCTUnwrap(catalog.creationProviders.first)
        XCTAssertTrue(provider.supports("configuration.serviceTier.switch"))
        XCTAssertFalse(provider.supports("configuration.reasoning.switch"))
        XCTAssertFalse(provider.supports("configuration.permissions.update"))
        XCTAssertTrue(provider.supports("usage.account.read"))
        let revision = draft.optionsRevision
        for i in 0..<100 { draft.prompt = "hello \(i)" }
        draft.selectProject(project.id)
        await draft.loadWorkspaceOptions(directory: directory, baseURL: base.endpoint.baseURL)
        XCTAssertEqual(draft.optionsRevision, revision)
        let models = try await catalog.fetchModels(for: provider.id, forceRefresh: false)
        XCTAssertEqual(models.models.first?.serviceTiers?.first?.id, "fast")
        let source = DraftComposerUsageSource(catalog: catalog, baseURL: base.endpoint.baseURL)
        let usage = try await source.read(provider: provider.id, model: draft.modelID)
        XCTAssertEqual(usage?.account.rateLimits?.primary?.usedPercent, 35)
        let other = try await source.read(provider: provider.id, model: "other")
        XCTAssertNil(other)
        let prefix = "/client/v1/hosts/\(host.id.uuidString.lowercased())/api/client/v1"
        let paths = await log.paths, principals = await log.principals
        XCTAssertEqual(paths, ["projects/p/worker-sessions", "projects/p/worker-sessions", "provider-settings/quotas", "provider-settings/quotas"].map { prefix + "/" + $0 })
        XCTAssertEqual(principals, Array(repeating: host.principalId?.uuidString.lowercased(), count: paths.count))
        draft.selectProject("p")
        XCTAssertTrue(draft.catalog(local: local, directory: directory) === local)
        XCTAssertEqual(draft.prompt, "hello 99")
        XCTAssertNil(draft.roleID)
        XCTAssertTrue(draft.providerID.isEmpty)
        XCTAssertTrue(draft.modelID.isEmpty)
        XCTAssertNil(draft.reasoningLevel)
        XCTAssertEqual(draft.serviceTier, "default")
    }

    @MainActor func testCreationLoadsActualModelLabelAndKeepsPermissionsOnTheirOwnDevice() async throws {
        let log = RemoteRequests()
        await log.enableCreationPermissions()
        let base = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: { try await log.reply($0) }, bytes: { _ in throw ClientConnectionError.invalidResponse })
        let host = ClientSharedHost(hostId: UUID(), name: "Other", scope: "workspace", principalId: UUID())
        let route = try base.workspaceTransport(to: host)
        let directory = DesktopProjectDirectory()
        let project = try directory.insert(.init(host: .shared(host), transport: route, id: "p", name: "Remote"))
        let draft = UnifiedCreationDraft()
        draft.permissionInitialized = true
        draft.permission = .init(sandbox: "danger-full-access", approval: "never")
        draft.selectProject(project.id)
        await draft.loadWorkspaceOptions(directory: directory, baseURL: base.endpoint.baseURL)
        let catalog = try XCTUnwrap(draft.projectCatalog)
        draft.applyDefaults(.init(providerId: "engine"))
        draft.reconcile(roles: catalog.roles, catalog: catalog)
        XCTAssertTrue(catalog.creationProviders.first?.supports("configuration.permissions.update") == true)
        XCTAssertEqual(draft.permission.sandbox, "read-only")
        XCTAssertTrue(draft.permissionInitialized)
        await draft.loadDraftModels(from: catalog)
        XCTAssertEqual(draft.modelSelection.modelName(in: draft.draftModels), "Model")
        XCTAssertNil(draft.modelSelection.model, "Showing the default does not pin an override")
        draft.permission = .init(sandbox: "workspace-write", approval: "on-request")
        draft.reloadOptions()
        await draft.loadWorkspaceOptions(directory: directory, baseURL: base.endpoint.baseURL)
        XCTAssertEqual(draft.permission.sandbox, "workspace-write", "Refreshing the same target must preserve an explicit choice")
        draft.selectProject(nil)
        XCTAssertNil(draft.draftModels)
        XCTAssertEqual(draft.permission.sandbox, "workspace-write")
        XCTAssertTrue(draft.usesWorkspace)
    }

    @MainActor func testAccessDeniedDoesNotFallBackToLocalOrRetryUntilReload() async throws {
        let log = RemoteRequests()
        await log.setDenied(true)
        let base = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: { try await log.reply($0) }, bytes: { _ in throw ClientConnectionError.invalidResponse })
        let host = ClientSharedHost(hostId: UUID(), name: "Remote", scope: "workspace", principalId: UUID())
        let route = try base.workspaceTransport(to: host)
        let directory = DesktopProjectDirectory()
        let project = try directory.insert(.init(host: .shared(host), transport: route, id: "p", name: "Remote"))
        let local = ProviderCatalogStore(baseURL: base.endpoint.baseURL, publishError: { _ in })
        let draft = UnifiedCreationDraft()
        draft.prompt = "unsent"
        draft.selectProject(project.id)
        await draft.loadWorkspaceOptions(directory: directory, baseURL: base.endpoint.baseURL)
        XCTAssertNil(draft.catalog(local: local, directory: directory))
        XCTAssertNil(draft.error)
        let issue = try XCTUnwrap(draft.optionsError.flatMap(ProjectAccessIssue.init))
        XCTAssertEqual(issue, .denied)
        XCTAssertFalse(issue.message.contains("HOST_ACCESS_DENIED"))
        XCTAssertNil(ProjectAccessIssue(URLError(.timedOut)))
        XCTAssertEqual(ProjectAccessIssue(ClientServiceFailure(statusCode: 403, code: "HOST_OPERATION_UNAVAILABLE")), .unsupported)
        await draft.loadWorkspaceOptions(directory: directory, baseURL: base.endpoint.baseURL)
        let api = ClientWorkerSessionHierarchyAPI(transport: route, surface: .pairedDevice)
        do {
            _ = try await api.page(projectID: "p", parentLogicalSessionID: nil)
            XCTFail("Denied hierarchy was returned")
        } catch { XCTAssertEqual(ProjectAccessIssue(error), issue) }
        let paths = await log.paths
        XCTAssertEqual(paths.count, 2)
        XCTAssertFalse(draft.submissionStarted)
        await log.setDenied(false)
        draft.reloadOptions()
        await draft.loadWorkspaceOptions(directory: directory, baseURL: base.endpoint.baseURL)
        XCTAssertNil(draft.optionsError)
        XCTAssertTrue(draft.projectCatalog?.workspace?.transport === route)
        XCTAssertEqual(draft.prompt, "unsent")
        let page = try await api.page(projectID: "p", parentLogicalSessionID: nil)
        XCTAssertEqual(page.tasks.first?.currentSessionId, "runtime:saved")
    }

    @MainActor func testLateOptionsCannotReplaceNewSelectionOfSameProject() async throws {
        let log = RemoteRequests()
        let draft = UnifiedCreationDraft()
        let host = ClientSharedHost(hostId: UUID(), name: "Remote", scope: "workspace", principalId: UUID())
        let base = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!), data: { request in
            await MainActor.run {
                let id = draft.projectID
                draft.selectProject("local-project")
                draft.selectProject(id)
            }
            return try await log.reply(request)
        }, bytes: { _ in throw ClientConnectionError.invalidResponse })
        let route = try base.workspaceTransport(to: host)
        let directory = DesktopProjectDirectory()
        let project = try directory.insert(.init(host: .shared(host), transport: route, id: "p", name: "Remote"))
        draft.selectProject(project.id)
        await draft.loadWorkspaceOptions(directory: directory, baseURL: base.endpoint.baseURL)
        XCTAssertEqual(draft.projectID, project.id)
        XCTAssertNil(draft.projectCatalog)
        XCTAssertNil(draft.optionsError)
    }

    @MainActor func testProjectReselectionUsesRenewedGatewayWithoutReplacingLiveConnections() async throws {
        let old = RemoteRequests(), fresh = RemoteRequests()
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1")!)
        func gateway(_ log: RemoteRequests) -> BackendTransport {
            BackendTransport(endpoint: endpoint, data: { try await log.reply($0) },
                             bytes: { _ in throw ClientConnectionError.invalidResponse })
        }
        let host = ClientSharedHost(hostId: UUID(), name: "Remote", scope: "workspace", principalId: UUID())
        let first = gateway(old), second = gateway(fresh)
        let directory = DesktopProjectDirectory()
        let draft = UnifiedCreationDraft()
        let local = ProviderCatalogStore(baseURL: endpoint.baseURL, publishError: { _ in })
        func choose(_ gateway: BackendTransport) throws {
            let route = try gateway.workspaceTransport(to: host)
            let project = try directory.insert(.init(host: .shared(host), transport: route, id: "p", name: "Demo"))
            draft.selectProject(project.id, route: directory.target(project.id)?.transport)
        }
        try choose(first)
        await draft.loadWorkspaceOptions(directory: directory, baseURL: endpoint.baseURL)
        let catalog = try XCTUnwrap(draft.projectCatalog)
        try choose(first)
        XCTAssertTrue(draft.catalog(local: local, directory: directory) === catalog)
        await old.setDenied(true)
        try choose(second)
        XCTAssertNil(draft.catalog(local: local, directory: directory))
        await draft.loadWorkspaceOptions(directory: directory, baseURL: endpoint.baseURL)
        XCTAssertNil(draft.optionsError)
        XCTAssertNotNil(draft.projectCatalog)
        XCTAssertFalse(draft.projectCatalog === catalog)
        let id = try XCTUnwrap(draft.projectID)
        let active = try directory.route(for: id)
        _ = try await ClientWorkerSessionHierarchyAPI(transport: active, surface: .pairedDevice)
            .page(projectID: "p", parentLogicalSessionID: nil)
        let oldPaths = await old.paths, newPaths = await fresh.paths
        XCTAssertEqual(oldPaths.count, 1)
        XCTAssertEqual(newPaths.map { String($0.split(separator: "/").last!) }, ["worker-sessions", "session-hierarchy"])
    }

    @MainActor func testCreationLogoUsesOnlySelectedHostAndFallsBackOnDenial() async throws {
        let log = RemoteRequests()
        let base = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: { try await log.reply($0) }, bytes: { _ in throw ClientConnectionError.invalidResponse })
        let host = ClientSharedHost(hostId: UUID(), name: "Remote", scope: "workspace", principalId: UUID())
        let route = try base.workspaceTransport(to: host)
        let directory = DesktopProjectDirectory()
        let project = try directory.insert(.init(host: .shared(host), transport: route, id: "p",
                                                 name: "Demo", avatarVersion: "v1",
                                                 maintenanceBranch: "main", maintenanceBranchIsMain: true))
        XCTAssertEqual(project.name, "Demo")
        XCTAssertNil(project.projectTitle.badge)
        XCTAssertEqual(directory.target(project.id)?.maintenanceBranch, "main")
        let update = ProjectPickerItem(id: "p", name: "Demo", maintenanceBranch: "release/1", maintenanceBranchIsMain: false)
        let unrelated = ClientSharedHost(hostId: host.id, name: host.name, scope: "workspace", principalId: UUID())
        directory.acceptMaintenanceBranch(update, on: .shared(unrelated))
        XCTAssertNil(directory.target(project.id)?.projectTitle.badge)
        directory.acceptMaintenanceBranch(update, on: .shared(host))
        XCTAssertEqual(directory.target(project.id)?.projectTitle.badge, "release/1")
        XCTAssertEqual(directory.target(project.id)?.avatarVersion, "v1")
        let loader = ConsoleProjectIconLoader()
        let wrongScope = await loader.remoteImage(projectID: "p", transport: route)
        XCTAssertNil(wrongScope)
        let image = await loader.remoteImage(projectID: project.id, transport: route)
        XCTAssertNotNil(image)
        let paths = await log.paths
        XCTAssertEqual(paths.count, 1)
        XCTAssertTrue(paths.first?.hasSuffix("/client/v1/projects/p/avatar") == true)
        await log.setDenied(true)
        let denied = await loader.remoteImage(projectID: project.id, transport: route)
        XCTAssertNil(denied)
        _ = try directory.insert(.init(host: .shared(host), transport: route, id: "p", name: "Demo",
                                       maintenanceBranch: "release/2", maintenanceBranchIsMain: false))
        XCTAssertEqual(directory.target(project.id)?.projectTitle.badge, "release/2")
        XCTAssertEqual(directory.target(project.id)?.name, "Demo")
        XCTAssertNil(directory.target(project.id)?.avatarVersion)
    }

    @MainActor func testCreationHeadingShowsLogoOnlyForProjectsAtOriginalSize() {
        _ = NSApplication.shared
        let chat = "这次想聊什么？"
        let project = "Demo"
        func size(_ title: String?) -> CGSize {
            let view = ConversationCreationTitle(projectTitle: title.map { ClientProjectTitle($0) }, chatTitle: chat) { size in
                Color.clear.frame(width: size, height: size)
            }
            return NSHostingView(rootView: view.font(.system(size: 26, weight: .semibold))).fittingSize
        }
        func textSize(_ title: String) -> CGSize {
            NSHostingView(rootView: Text(verbatim: title).font(.system(size: 26, weight: .semibold))).fittingSize
        }
        XCTAssertEqual(size(nil), textSize(chat))
        let withLogo = size(project)
        let logoWidth = withLogo.width - textSize(project).width - 8
        XCTAssertEqual(ObjectiveAvatarGeometry.displaySize(for: logoWidth), 26, accuracy: 1)
        XCTAssertEqual(withLogo.height, textSize(chat).height, accuracy: 2)
    }

    @MainActor func testTitleFitsBesideTheDeviceBadgeAndPrimaryBranchTakesNoSpace() {
        _ = NSApplication.shared
        let device = ProjectTitleDevice(id: "mac", icon: .mac, name: String(repeating: "Remote Mac ", count: 12))
        let base = ClientProjectTitle("Corptie")
        let primary = ClientProjectTitle("Corptie", maintenanceBranch: "trunk", maintenanceBranchIsMain: true)
        let linked = ClientProjectTitle("Corptie", maintenanceBranch: "release/" + String(repeating: "stable-", count: 20) + "2.1")
        for scheme in [ColorScheme.light, .dark] {
            func size(_ title: ClientProjectTitle, width: CGFloat? = nil) -> CGSize {
                let row = HStack(spacing: 7) {
                    ProjectTitleLabel(title).font(.system(size: 14, weight: .semibold)).lineLimit(1)
                    ProjectTitleDeviceBadge(device)
                }.frame(width: width).environment(\.colorScheme, scheme)
                return NSHostingView(rootView: row).fittingSize
            }
            XCTAssertEqual(size(primary), size(base))
            XCTAssertGreaterThan(size(linked).width, size(base).width)
            XCTAssertEqual(size(linked, width: 180).height, size(primary, width: 180).height, accuracy: 1)
            XCTAssertEqual(size(linked, width: 180).width, 180, accuracy: 1)
        }
    }

    @MainActor func testCreationLayoutKeepsHeightWhileLoadingDeniedOrRetrying() {
        _ = NSApplication.shared
        let failures: [Error?] = [nil, ClientServiceFailure(statusCode: 403, code: "HOST_ACCESS_DENIED"), URLError(.timedOut)]
        for width in [CGFloat(340), CGFloat(740)] {
            for scheme in [ColorScheme.light, .dark] {
                var heights: [CGFloat] = []
                for failure in failures {
                    for validation in [nil, "Loading…"] as [String?] {
                        let title = validation == nil ? nil : ClientProjectTitle(
                            String(repeating: "Long Project ", count: 20), maintenanceBranch: "release/2026.12")
                        let view = ConversationCreationSurface {
                            ConversationCreationTitle(projectTitle: title, chatTitle: "这次想聊什么？") { size in
                                CorptieConversation.ObjectiveAvatarView(objectiveID: "p", name: "Demo", size: size)
                            }
                        } composer: {
                            ConversationComposerChrome {
                                ComposerPermissionMenu(selection: nil, disabled: true) { _ in }
                            } content: { Color.clear.frame(height: 112) }
                        } destination: { Text("Project") } notice: {
                            CreationOptionsNotice(error: nil, optionsError: failure, validation: validation, reload: {})
                        }
                        let size = NSHostingView(rootView: view.frame(width: width).environment(\.colorScheme, scheme)).fittingSize
                        XCTAssertEqual(size.width, width, accuracy: 1)
                        XCTAssertGreaterThan(size.height, 112)
                        heights.append(size.height)
                    }
                }
                XCTAssertEqual(heights.max()!, heights.min()!, accuracy: 1)
            }
        }
    }

    func testBranchIdentitySeparatesLocalAndPairedProjectRetries() throws {
        let body = """
        {"schemaVersion":1,"git":true,"defaultName":"Demo","currentBranch":"stable",
         "branches":[{"name":"stable","headOid":"one"},{"name":"next","headOid":"two"}],
         "remoteBranches":[],"remotes":[]}
        """
        var draft = ClientProjectMaintenanceDraft(options: try JSONDecoder().decode(ClientProjectGitOptions.self, from: Data(body.utf8)))
        func local() -> DesktopProjectCreation {
            DesktopProjectCreation(id: "project:test", name: "", description: nil, avatarPath: nil, tags: nil,
                workspaceId: "workspace:local", maintenance: draft.maintenance)
        }
        func paired(_ previous: ClientProjectCreation?) -> ClientProjectCreation {
            .retrying(previous, name: "", detail: "", path: "/repo", maintenance: draft.maintenance)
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
        XCTAssertNil(value["contributorAgentIds"])
        XCTAssertEqual(value["maintenance"] as? [String: String], ["mode":"local","branch":"next","expectedHead":"two"])
    }

    func testDesktopProjectDisplayDoesNotRenameTheRecord() throws {
        let json = """
        {"id":"p","workspaceId":"w","name":"Demo","description":"","status":"active","profile":"general","tags":[],
         "createdAt":"a","updatedAt":"b","maintenanceBranch":"release/2"}
        """
        var project = try JSONDecoder().decode(Project.self, from: Data(json.utf8))
        XCTAssertEqual(project.displayName, "Demo (release/2)")
        XCTAssertEqual(project.projectTitle.badge, "release/2")
        XCTAssertEqual(project.name, "Demo")
        project.maintenanceBranch = nil
        let old = try JSONDecoder().decode(Project.self, from: JSONEncoder().encode(project))
        XCTAssertEqual(old.displayName, "Demo")
    }

    func testRetryPreservesFieldsAndRotatesForNewDirectory() {
        let first = ClientProjectCreation.retrying(nil, name: "Demo", detail: "detail", path: "/one")
        XCTAssertEqual(first.description, "detail")
        XCTAssertEqual(first.requestId, ClientProjectCreation.retrying(first, name: "Demo", detail: "detail",
            path: "/one").requestId)
        XCTAssertNotEqual(first.requestId, ClientProjectCreation.retrying(first, name: "Demo", detail: "detail",
            path: "/two").requestId)
    }

    @MainActor func testProjectCreationUsesReceiptWithoutListingProjectsOrTasks() async throws {
        let log = RemoteRequests()
        let route = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: { try await log.reply($0) }, bytes: { _ in throw ClientConnectionError.invalidResponse })
        let target = try await RemoteProjectTarget.create(host: .shared(.init(hostId: UUID(), name: "remote")),
            route: route, input: .retrying(nil, name: "Demo", detail: "detail", path: "/remote/demo"))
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
        let input = ClientProjectCreation.retrying(nil, name: "Demo", detail: "", path: "/linked")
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

    @MainActor func testShadowBeforeOwnerKeepsItsScopedIdentityWithoutBecomingTheWorker() throws {
        let log = RemoteRequests()
        let base = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: { try await log.reply($0) }, bytes: { _ in throw ClientConnectionError.invalidResponse })
        let host = ClientSharedHost(hostId: UUID(), name: "Device", scope: "workspace", principalId: UUID())
        let route = try base.workspaceTransport(to: host)
        let scope = try XCTUnwrap(route.workspaceScope)
        let store = AppStateStore()
        let directory = store.deviceProjects
        _ = try directory.insert(.init(host: .shared(host), transport: route, id: "p", name: "Demo"))
        let key = host.id.uuidString
        let owner = scope.scopedID("logical:saved")
        let id = scope.scopedID("logical:shadow")
        let shadow = """
        {"id":"runtime:shadow","logicalSessionId":"logical:shadow","title":"Summary","sessionKind":"worker",
         "projectId":"p","workerSessionId":"logical:saved","shadowOwnerSessionId":"logical:saved",
         "sessionPurpose":"coordinationShadow","executionStatus":"complete","updatedAt":"now"}
        """
        try directory.receive(inventoryDelta(inventoryFrame(1, sessions: shadow)), on: key, route: route)
        XCTAssertEqual(store.activeSessions.map(\.id), [id])
        XCTAssertEqual(store.session(id)?.outlineParentID, owner)
        XCTAssertEqual(store.session(id)?.logicalSessionId, id)
        XCTAssertNil(store.task(owner))
        try directory.receive(inventoryDelta(inventoryFrame(2, after: 1, workers: savedWorker, sessions: savedRuntime)),
                              on: key, route: route)
        XCTAssertEqual(Set(store.activeSessions.map(\.id)), [owner, id])
        XCTAssertEqual(store.task(owner)?.currentSessionId, owner)
        XCTAssertEqual(store.session(id)?.workspaceSessionID, "runtime:shadow")
        XCTAssertNil(store.task(id))
        XCTAssertTrue(try directory.route(for: id) === route)
        let partial = """
        {"id":"session:row-only","title":"Partial shadow","sessionKind":"worker","sessionPurpose":"coordinationShadow",
         "workerSessionId":"logical:saved","projectId":"p","executionStatus":"complete","updatedAt":"now"}
        """
        try directory.receive(inventoryDelta(inventoryFrame(3, after: 2, sessions: partial)), on: key, route: route)
        let row = try XCTUnwrap(store.session(scope.scopedID("session:row-only")))
        XCTAssertEqual(row.outlineParentID, owner)
        XCTAssertNil(row.logicalSessionId)
        XCTAssertThrowsError(try directory.route(for: row.id))
        XCTAssertEqual(store.task(owner)?.currentSessionId, owner)
    }

    @MainActor func testInventoryReconcilesBindingsMovesAndRemovalWithoutOpeningProject() async throws {
        let log = RemoteRequests()
        let base = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: { try await log.reply($0) }, bytes: { _ in throw ClientConnectionError.invalidResponse })
        let host = ClientSharedHost(hostId: UUID(), name: "Device", scope: "workspace", principalId: UUID())
        let route = try base.workspaceTransport(to: host)
        let scope = try XCTUnwrap(route.workspaceScope)
        let store = AppStateStore()
        let directory = store.deviceProjects
        let project = try directory.insert(.init(host: .shared(host), transport: route, id: "p", name: "Demo"))
        let old = TaskSession.workspace(scope, owner: "logical:old", project: "p",
            title: "Old", role: "remote-agent", updated: "then", status: "complete")
        directory.accept(old)
        XCTAssertNil(UnifiedCreationContext.resolve(session: old, projectID: "local-project").roleID)
        XCTAssertNil(UnifiedCreationContext.resolve(session: old, projectID: project.id).roleID)
        let key = host.id.uuidString
        let id = scope.scopedID("logical:saved")
        try directory.receive(inventoryDelta(inventoryFrame(1, workers: savedWorker, sessions: savedRuntime)), on: key, route: route)
        XCTAssertNil(store.task(scope.scopedID("logical:old")))
        XCTAssertEqual(store.activeSessions.map(\.id), [scope.scopedID("logical:saved")])
        XCTAssertEqual(store.activeSessions.first?.title, "Existing")
        XCTAssertEqual(store.activeSessions.first?.workerSessionId, scope.scopedID("logical:saved"))
        XCTAssertEqual(store.activeSessions.first?.awaitingStartupBinding, false)
        XCTAssertEqual(store.task(id)?.currentSessionId, id)
        XCTAssertEqual(store.session(id)?.workspaceSessionID, "runtime:saved")
        XCTAssertEqual(store.session(id)?.lastReadMessageSequence, 3)
        XCTAssertEqual(store.session(id)?.pinned, true)
        XCTAssertEqual(store.outlineTasks.map(\.id), [id])
        XCTAssertTrue(store.tasks.isEmpty)
        let moved = savedWorker.replacingOccurrences(of: "Existing", with: "Moved")
            .replacingOccurrences(of: "}", with: #","parentLogicalSessionId":"logical:parent"}"#)
        try directory.receive(inventoryDelta(inventoryFrame(2, after: 1, workers: moved)), on: key, route: route)
        XCTAssertEqual(store.task(id)?.outlineParentID, scope.scopedID("logical:parent"))
        XCTAssertEqual(store.session(id)?.title, "Moved")
        XCTAssertEqual(store.session(id)?.lastAgentMessageSequence, 6)
        XCTAssertThrowsError(try directory.receive(inventoryDelta(inventoryFrame(4, after: 3)), on: key, route: route))
        let pending = savedWorker.replacingOccurrences(of: #""runtime:saved""#, with: "null")
        try directory.receive(inventoryDelta(inventoryFrame(3, after: 2, workers: pending)), on: key, route: route)
        XCTAssertEqual(store.session(id)?.awaitingStartupBinding, true)
        XCTAssertNil(store.task(id)?.currentSessionId)
        XCTAssertNil(store.session(id)?.workspaceSessionID)
        try directory.receive(inventoryDelta(inventoryFrame(4, after: 3, workers: savedWorker, sessions: savedRuntime)), on: key, route: route)
        XCTAssertEqual(store.session(id)?.awaitingStartupBinding, false)
        try directory.receive(inventoryDelta(inventoryFrame(5, after: 4, removedWorkers: #""logical:saved""#,
            removedSessions: #""runtime:saved""#)), on: key, route: route)
        XCTAssertTrue(store.activeSessions.isEmpty)
        XCTAssertTrue(store.outlineTasks.isEmpty)
        await directory.discover(loadProjects: false) { [] }
        XCTAssertThrowsError(try directory.receive(inventoryDelta(inventoryFrame(6, workers: savedWorker)), on: key, route: route))
        XCTAssertNil(store.session(id))
        let paths = await log.paths
        XCTAssertTrue(paths.isEmpty)
    }

    @MainActor func testWorkspaceCommandsUseOriginalPrincipalAndNeverRetargetAfterRemoval() async throws {
        let log = RemoteRequests()
        let base = BackendTransport(endpoint: try BackendEndpoint(XCTUnwrap(URL(string: "http://127.0.0.1"))),
            data: { try await log.reply($0) }, bytes: { _ in throw ClientConnectionError.invalidResponse })
        let device = ClientSharedHost(hostId: UUID(), name: "Test", scope: "workspace", principalId: UUID())
        let route = try base.workspaceTransport(to: device)
        let store = AppStateStore()
        let directory = store.deviceProjects
        let api = EntityAPIClient(appState: store)
        try directory.insert(.init(host: .shared(device), transport: route, id: "p", name: "Demo"))
        try directory.receive(inventoryDelta(inventoryFrame(1, workers: savedWorker, sessions: savedRuntime)),
                              on: device.id.uuidString, route: route)
        let id = try XCTUnwrap(store.activeSessions.first?.id)
        let edit = await api.updateWorkerSession(workerSessionId: id, title: "New title")
        XCTAssertEqual(edit?.title, "New title")
        let archive = await api.setTaskArchived(true, workerSessionId: id)
        XCTAssertEqual(archive?.archived, true)
        XCTAssertTrue(store.state.tasks.isEmpty)
        await directory.discover(loadProjects: false) { [] }
        let stale = await api.updateWorkerSession(workerSessionId: id, title: "Wrong")
        XCTAssertNil(stale)
        let principals = await log.principals
        XCTAssertEqual(principals, Array(repeating: device.principalId?.uuidString.lowercased(), count: 2))
    }

    @MainActor func testLinkedChildActionsStayOnTheirOriginalDevice() async throws {
        let log = RemoteRequests()
        let base = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: { try await log.reply($0) }, bytes: { _ in throw ClientConnectionError.invalidResponse })
        let device = ClientSharedHost(hostId: UUID(), name: "Test", scope: "workspace", principalId: UUID())
        let route = try base.workspaceTransport(to: device)
        let scope = try XCTUnwrap(route.workspaceScope)
        let directory = DesktopProjectDirectory()
        try directory.insert(.init(host: .shared(device), transport: route, id: "p", name: "Demo"))
        try directory.receive(inventoryDelta(inventoryFrame(1, workers: savedWorker, sessions: savedRuntime)),
                              on: device.id.uuidString, route: route)
        let parent = scope.scopedID("logical:saved")
        let child = try XCTUnwrap(directory.presentationID("logical:child", from: parent))
        XCTAssertEqual(directory.presentationID("runtime:saved", from: parent), parent)
        XCTAssertEqual(directory.presentationID("runtime:saved", from: "local"), "runtime:saved")
        XCTAssertThrowsError(try DesktopSessionSync.startup(for: "logical:child", via: parent, directory: directory))
        let api = try DesktopSessionSync.hierarchy(for: parent, directory: directory)
        let delivery = try await api.childDelivery(logicalSessionID: "logical:child")
        XCTAssertEqual(delivery.parentWorkerSessionId, "logical:saved")
        let recovery = try DesktopSessionSync.startup(for: child, via: parent, directory: directory)
        let state = try await recovery.status(workerSessionId: "logical:child")
        XCTAssertEqual(state.status, "preparing")
        await directory.discover(loadProjects: false) { [] }
        XCTAssertNil(directory.presentationID("runtime:saved", from: parent))
        XCTAssertThrowsError(try DesktopSessionSync.hierarchy(for: parent, directory: directory))
        XCTAssertThrowsError(try DesktopSessionSync.startup(for: child, via: parent, directory: directory))
        let principals = await log.principals
        XCTAssertEqual(principals, Array(repeating: device.principalId?.uuidString.lowercased(), count: 2))
    }

    @MainActor func testIncompatibleEventsPreserveTheHostAndStopItsStream() async throws {
        let temp = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: temp) }
        let device = ClientSharedHost(hostId: UUID(), name: "Test", scope: "workspace", principalId: UUID())
        let endpoint = try BackendEndpoint(XCTUnwrap(URL(string: "http://127.0.0.1")))
        let update = ClientUpdateRequired(target: .backend, feature: "sessions.events")
        let base = BackendTransport(endpoint: endpoint, data: { _ in throw ClientConnectionError.invalidResponse },
                                    bytes: { _ in throw update })
        let route = try base.workspaceTransport(to: device)
        let directory = DesktopProjectDirectory()
        try directory.insert(.init(host: .shared(device), transport: route, id: "p", name: "Demo"))
        let id = device.id.uuidString
        let stream = directory.observeInventory(id, route: route, cache: ClientInventoryStore(directory: temp))
        defer { stream.cancel() }
        for _ in 0..<80 {
            if directory.pages[id]?.eventsUpdate != nil { break }
            try await Task.sleep(for: .milliseconds(20))
        }
        XCTAssertEqual(directory.pages[id]?.eventsUpdate, update.message)
        XCTAssertNil(directory.pages[id]?.error)
        XCTAssertNotNil(directory.connection(to: .shared(device)))
    }

    @MainActor func testStreamResumesAndCreatesRowWithNoSidebarAction() async throws {
        let temp = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: temp) }
        let cache = ClientInventoryStore(directory: temp)
        let device = ClientSharedHost(hostId: UUID(), name: "Test", scope: "workspace", principalId: UUID())
        let endpoint = try BackendEndpoint(XCTUnwrap(URL(string: "http://127.0.0.1")))
        let base = BackendTransport(endpoint: endpoint, data: { _ in throw ClientConnectionError.invalidResponse },
            bytes: { request in
                let url = try XCTUnwrap(request.url)
                XCTAssertTrue(url.path.hasSuffix("/api/client/v2/events"))
                XCTAssertEqual(request.value(forHTTPHeaderField: "X-Corptie-Host-Principal"), device.principalId?.uuidString.lowercased())
                XCTAssertTrue(url.query?.contains("inventoryMode=complete") == true)
                XCTAssertTrue(url.query?.contains("backgroundTimelineLimit=0") == true)
                let resumed = url.query?.contains("stateRevision=1") == true
                let delta = resumed ? inventoryFrame(2, after: 1, workers: savedWorker, sessions: savedRuntime)
                                    : inventoryFrame(1, sessions: chatRows)
                let stream = AsyncThrowingStream<Data, Error> { continuation in
                    continuation.yield(Data("event: inventory-delta\ndata: \(delta)\n\n".utf8))
                    if !resumed { continuation.finish(throwing: URLError(.networkConnectionLost)) }
                }
                return (BackendByteStream(chunks: stream),
                    try XCTUnwrap(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil,
                                                headerFields: ["Content-Type": "text/event-stream"])))
            })
        let route = try base.workspaceTransport(to: device)
        let scope = try XCTUnwrap(route.workspaceScope)
        let store = AppStateStore()
        let directory = store.deviceProjects
        try directory.insert(.init(host: .shared(device), transport: route, id: "p", name: "Demo"))
        let stream = directory.observeInventory(device.id.uuidString, route: route, cache: cache)
        defer { stream.cancel() }
        let key = scope.scopedID("logical:saved")
        for _ in 0..<200 {
            if store.session(key) != nil { break }
            try await Task.sleep(for: .milliseconds(25))
        }
        XCTAssertEqual(store.session(key)?.workspaceSessionID, "runtime:saved")
        XCTAssertEqual(Set(store.activeSessions.map(\.id)),
                       Set(["logical:shared", "logical:project", "logical:wrong", "d", "logical:saved"].map(scope.scopedID)))
        let cached = try await cache.load(scope: scope.key)
        XCTAssertEqual(cached?.revision, 2)
    }

    @MainActor func testFirstRemotePersonalChatUsesItsOwnPrincipalAndBindingOnlyOnce() async throws {
        let log = RemoteRequests()
        let base = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: { try await log.reply($0) }, bytes: { _ in throw ClientConnectionError.invalidResponse })
        let device = ClientSharedHost(hostId: UUID(), name: "Remote", scope: "workspace", principalId: UUID())
        let route = try base.workspaceTransport(to: device)
        let scope = try XCTUnwrap(route.workspaceScope)
        let store = AppStateStore()
        try store.deviceProjects.insert(.init(host: .shared(device), transport: route, id: "p", name: "Demo"))
        let service = UnifiedCreationService(backend: BackendClient(appState: store))
        let input = UnifiedCreationSubmission(requestID: UUID().uuidString, text: "hello", images: [],
            projectID: nil, parentWorkerSessionID: nil, roleID: "remote-agent", providerID: "engine", modelID: "",
            permission: nil, serviceTier: "default", supportsServiceTier: false, targetScope: scope)
        let session = try await service.create(input) { _ in }
        XCTAssertEqual(session.id, scope.scopedID("logical:chat"))
        XCTAssertEqual(session.workspaceSessionID, "session:bound")
        XCTAssertTrue(session.isPersonalChat)
        XCTAssertTrue(store.state.sessions.isEmpty)
        XCTAssertEqual(store.activeSessions.map(\.id), [session.id])
        XCTAssertTrue(try store.deviceProjects.route(for: session.id) === route)
        let paths = await log.paths, principals = await log.principals
        XCTAssertEqual(paths, ["/client/v1/hosts/\(device.id.uuidString.lowercased())/api/client/v1/chats/create"])
        XCTAssertEqual(principals, [device.principalId?.uuidString.lowercased()])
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
        let project = try directory.insert(target)
        XCTAssertEqual(directory.projects(on: .shared(device)).map(\.id), [project.id])
        XCTAssertEqual(store.project(project.id)?.displayName, "Demo")
        XCTAssertTrue(directory.includes(project.id))
        XCTAssertTrue(store.activeSessions.isEmpty)
        XCTAssertTrue(directory.tasks.isEmpty)
        let draft = UnifiedCreationDraft()
        let image = URL(fileURLWithPath: "/tmp/draft.png")
        draft.localDraftImages = [.init(local: .init(id: UUID(), fileURL: image, thumbnailURL: image, byteLength: 1))]
        draft.selectProject("p")
        draft.prompt = "hello"
        draft.selectProject(project.id)
        XCTAssertNil(draft.parentWorkerSessionID)
        XCTAssertEqual(draft.prompt, "hello")
        XCTAssertEqual(draft.imageURLs, [image])
        let backend = BackendClient(appState: store)
        let service = UnifiedCreationService(backend: backend)
        let input = UnifiedCreationSubmission(requestID: UUID().uuidString,
            text: draft.prompt, images: [], projectID: draft.projectID,
            parentWorkerSessionID: nil, roleID: "remote-agent", providerID: "engine", modelID: "",
            permission: nil, serviceTier: "default", supportsServiceTier: false)
        let session = try await service.create(input) { _ in }
        XCTAssertEqual(session.id, scope.scopedID("logical:thread"))
        XCTAssertEqual(session.workspaceSessionID, "session:thread")
        XCTAssertEqual(store.activeSessions.map(\.id), [session.id])
        XCTAssertEqual(store.task(scope.scopedID("logical:thread"))?.currentSessionId, session.id)
        XCTAssertTrue(store.state.sessions.isEmpty)
        XCTAssertTrue(store.state.tasks.isEmpty)
        XCTAssertTrue(try directory.route(for: session.id) === route)
        let paths = await log.paths
        let principals = await log.principals
        let prefix = "/client/v1/hosts/\(device.id.uuidString.lowercased())/api/client/v1"
        XCTAssertEqual(paths, [prefix + "/projects/p/worker-sessions"])
        XCTAssertEqual(principals, [device.principalId?.uuidString.lowercased()])
        // Selection loads capabilities independently. A late create response cannot undo them.
        await backend.refreshWorkspaceCapabilities(for: session)
        XCTAssertTrue(store.acceptCreatedSession(session).isReady)
        let other = ClientSharedHost(hostId: UUID(), name: device.name, scope: "workspace", principalId: UUID())
        XCTAssertThrowsError(try directory.insert(.init(host: .shared(other), transport: route, id: "p", name: "Demo")))
        let second = try directory.insert(.init(host: .shared(other), transport: base.workspaceTransport(to: other),
            id: "p", name: "Demo"))
        XCTAssertNotEqual(second.id, project.id)
        let replacement = ClientSharedHost(hostId: device.id, name: device.name, scope: "workspace", principalId: UUID())
        let renewed = try directory.insert(.init(host: .shared(replacement), transport: base.workspaceTransport(to: replacement),
            id: "p", name: "Demo"))
        XCTAssertNotEqual(renewed.id, project.id)
        XCTAssertThrowsError(try directory.route(for: session.id))
        XCTAssertNil(store.session(session.id))
        XCTAssertTrue(store.activeSessions.isEmpty)
        XCTAssertNotNil(store.project(second.id))
    }
}
