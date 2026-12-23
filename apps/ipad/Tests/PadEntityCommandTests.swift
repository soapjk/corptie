import Foundation
import Testing
import CorptieClientCore
import CorptieConversation
@testable import CorptieMobileState

/// Project / Task management commands: one persisted request id, no replay, receipt-driven outcome.
@MainActor @Suite(.serialized)
struct PadEntityCommandTests {
    @Test func botPresetUsesTheSelectedIDOnlyOnItsOriginalConnection() throws {
        let (state, connection, defaults, name) = try fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        let preset = PadChatPreset(roleID: "b", connection: connection)
        #expect(preset.matches(connection))
        let options = try JSONDecoder().decode(ClientChatCreationOptions.self, from: Data("""
        {"schemaVersion":1,"agents":[{"id":"a","name":"Same"},{"id":"b","name":"Same"}],
         "providers":[{"id":"p","name":"Provider","available":true}],"defaultProviderId":"p"}
        """.utf8))
        #expect(options.initialRoleID(requested: nil) == "a")
        #expect(options.initialRoleID(requested: preset.roleID) == "b")
        #expect(options.initialRoleID(requested: "removed") == nil)
        #expect(options.preferredProvider == "p")
        #expect(!state.isBusy)
        let other = PadConnection(additionalHost: true)
        other.serverID = "different-host"
        #expect(!preset.matches(other))
    }

    private func modeWorkspace(_ defaults: UserDefaults) throws -> PadWorkspace {
        let workspace = PadWorkspace(defaults: defaults)
        let data = #"{"id":"session:a","logicalSessionId":"logical:a","workerSessionId":"logical:a","sessionKind":"worker","title":"T","executionStatus":"idle","superAgentEnabled":false,"superAgentRevision":2,"updatedAt":"now"}"#
        workspace.sessions = [try JSONDecoder().decode(ClientSession.self, from: Data(data.utf8))]
        workspace.rebuildGroups()
        workspace.selection = "session:a"
        return workspace
    }

    @Test func composerAndDetailUseTheSameConfirmedSessionMode() async throws {
        let (state, connection, defaults, name) = try fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        let workspace = try modeWorkspace(defaults)
        func setting() throws -> ConversationSuperModeSetting {
            try #require(PadSuperMode.setting(connection: connection, workspace: workspace, commands: state, sessionID: "session:a"))
        }
        connection.connected = true
        let composer = try setting()
        #expect(composer.available && !composer.enabled)
        EntityProtocol.mode = "mode-on"
        let error = await composer.setMode(true, composer.ownerID)
        #expect(error == nil)
        #expect(EntityProtocol.posts == 1 && EntityProtocol.reads == 0)
        #expect(EntityProtocol.lastPath == "/client/v1/sessions/logical:a/update")
        workspace.acceptSuperMode(try #require(state.outcome), connection: connection)
        workspace.rebuildGroups() // an older inventory page must not undo the receipt
        let detail = try setting()
        #expect(detail.enabled)
        EntityProtocol.mode = "mode-off"
        let second = await detail.setMode(false, detail.ownerID)
        #expect(second == nil)
        workspace.acceptSuperMode(try #require(state.outcome), connection: connection)
        let updated = try setting()
        #expect(!updated.enabled)
        #expect(EntityProtocol.posts == 2)
    }

    @Test func superModeIgnoresStaleSelectionAndMismatchedConfirmation() async throws {
        let (state, connection, defaults, name) = try fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        let workspace = try modeWorkspace(defaults)
        connection.connected = false
        let offline = try #require(PadSuperMode.setting(connection: connection, workspace: workspace, commands: state, sessionID: "session:a"))
        #expect(!offline.available)
        connection.connected = true
        let setting = try #require(PadSuperMode.setting(connection: connection, workspace: workspace, commands: state, sessionID: "session:a"))
        workspace.selection = "session:b"
        let stale = await setting.setMode(true, setting.ownerID)
        #expect(stale != nil && EntityProtocol.posts == 0)
        workspace.selection = "session:a"
        EntityProtocol.mode = "mode-wrong-owner"
        let mismatch = await setting.setMode(true, setting.ownerID)
        #expect(mismatch != nil && state.outcome == nil && !state.isBusy)
        #expect(EntityProtocol.posts == 1)
        #expect(PadSuperMode.setting(connection: connection, workspace: workspace, commands: state, sessionID: "session:a")?.enabled == false)
    }

    @Test func lostSuperModeReplyOnlyReconcilesTheOriginalRequest() async throws {
        let (state, connection, defaults, name) = try fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        let workspace = try modeWorkspace(defaults)
        connection.connected = true
        let setting = try #require(PadSuperMode.setting(connection: connection, workspace: workspace, commands: state, sessionID: "session:a"))
        EntityProtocol.mode = "drop"
        _ = await setting.setMode(true, setting.ownerID)
        #expect(state.isBusy)
        #expect(state.pending?.target == .task(setting.ownerID))
        _ = await setting.setMode(true, setting.ownerID)
        #expect(PadSuperMode.setting(connection: connection, workspace: workspace, commands: state, sessionID: "session:a")?.enabled == false)
        EntityProtocol.mode = "mode-on"
        await state.reconcile(connection)
        workspace.acceptSuperMode(try #require(state.outcome), connection: connection)
        #expect(PadSuperMode.setting(connection: connection, workspace: workspace, commands: state, sessionID: "session:a")?.enabled == true)
        #expect(EntityProtocol.posts == 1 && EntityProtocol.reads == 1)
    }

    @Test func chatCreationUsesSharedCommandJournalAndRecoversWithoutReposting() async throws {
        let (state, connection, defaults, name) = try fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        EntityProtocol.mode = "drop"
        _ = await state.run(connection, target: .chats, kind: "chat_create", label: "新建 Chat") { api, requestID in
            try await api.createChat(ClientChatCreation(requestId: requestID, title: "Chat", roleId: "agent:a", providerId: "provider:a"))
        }
        #expect(EntityProtocol.lastPath == "/client/v1/chats/create")
        #expect(state.pending?.kind == "chat_create")
        let restored = PadEntityCommandState(connection: connection, defaults: defaults)
        #expect(restored.pending?.target == .chats)
        EntityProtocol.mode = "chat-completed"
        await restored.reconcile(connection)
        #expect(EntityProtocol.posts == 1)
        #expect(restored.pending == nil)
        #expect(restored.outcome?.result?.sessionId == "session:new")
    }
    @Test func chatCreationFailureReportsHostCodeAndRetainsSingleAttempt() async throws {
        let (state, connection, defaults, name) = try fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        EntityProtocol.mode = "chat-uncertain"
        await state.run(connection, target: .chats, kind: "chat_create", label: "新建 Chat") { api, requestID in
            try await api.createChat(.init(requestId: requestID, title: "新对话", roleId: "agent:a", providerId: "provider:a"))
        }
        #expect(state.pending == nil && state.outcome?.result == nil)
        #expect(state.notice.contains("CHAT_CREATION_UNCERTAIN"))
        #expect(EntityProtocol.posts == 1)
    }

    @Test func pendingProjectCommandPreservesRequestAndEntityID() throws {
        let data = Data(#"{"requestID":"r","kind":"project_delete","target":{"project":{"_0":"work:original"}},"label":"删除项目"}"#.utf8)
        let record = try JSONDecoder().decode(PadEntityCommandState.Pending.self, from: data)
        #expect(record.requestID == "r")
        #expect(record.target == .project("work:original"))
        let canonical = try JSONEncoder().encode(record.target)
        let target = try #require(JSONSerialization.jsonObject(with: canonical) as? [String: [String: String]])
        #expect(target == ["project": ["_0": "work:original"]])
    }

    private func fixture() throws -> (PadEntityCommandState, PadConnection, UserDefaults, String) {
        EntityProtocol.reset()
        let name = "pad-entity-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [EntityProtocol.self]
        let transport = try BackendTransport(endpoint: BackendEndpoint(URL(string: "https://entity.invalid")!),
            bearerToken: "fixture", configuration: config)
        let connection = PadConnection(transportOverride: transport)
        connection.serverID = "server:a"; connection.address = "https://entity.invalid"
        return (PadEntityCommandState(connection: connection, defaults: defaults), connection, defaults, name)
    }

    private func archive(_ state: PadEntityCommandState, _ connection: PadConnection) async -> ClientCommandReceipt? {
        await state.run(connection, target: .task("logical:a"), kind: "task_archive", label: "归档 Task") { api, requestID in
            try await api.workerSessionCommand(logicalSessionID: "logical:a", command: .archive, body: ClientWorkerSessionArchive(requestId: requestID, archived: true))
        }
    }

    @Test func offlineTaskKeyCannotRetargetAnOperationToTheSelectedSession() async throws {
        let (state, connection, defaults, name) = try fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        EntityProtocol.mode = "drop"
        _ = await archive(state, connection)
        let key = try #require(defaults.dictionaryRepresentation().keys.first { $0.hasPrefix("entityCommand:") })
        let original = Data(#"{"requestID":"saved","kind":"task_archive","target":{"task":{"_0":"task:old"}},"label":"归档会话"}"#.utf8)
        defaults.set(original, forKey: key)
        EntityProtocol.reset()
        let restored = PadEntityCommandState(connection: connection, defaults: defaults)
        #expect(restored.recoveryBlocked && restored.pending?.target == .task("task:old"))
        await restored.reconcile(connection)
        _ = await archive(restored, connection)
        restored.acceptPushed(try JSONDecoder().decode(ClientCommandReceipt.self, from: Data(#"""
        {"schemaVersion":1,"requestId":"saved","kind":"task_archive","sessionId":"logical:a",
         "status":"completed","updatedAt":"now"}
        """#.utf8)))
        #expect(EntityProtocol.posts == 0 && EntityProtocol.reads == 0)
        #expect(restored.outcome == nil && restored.pending?.requestID == "saved")
        #expect(defaults.data(forKey: key) == original)
    }

    @Test func restoredWorkerCommandRequiresTheRecordedLogicalOwner() async throws {
        let (state, connection, defaults, name) = try fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        EntityProtocol.mode = "drop"
        _ = await archive(state, connection)
        let pending = try #require(state.pending)
        let restored = PadEntityCommandState(connection: connection, defaults: defaults)
        func completion(_ owner: String) throws -> ClientCommandReceipt {
            let data = try JSONSerialization.data(withJSONObject: [
                "schemaVersion": 1, "requestId": pending.requestID, "kind": "worker_session_archive",
                "sessionId": "", "status": "completed", "updatedAt": "now",
                "entityResult": ["logicalSessionId": owner, "workerSessionId": owner, "sessionId": "session:runtime", "archived": true]
            ])
            return try JSONDecoder().decode(ClientCommandReceipt.self, from: data)
        }
        restored.acceptPushed(try completion("logical:other"))
        #expect(restored.pending == pending && restored.outcome == nil)
        #expect(PadEntityCommandState(connection: connection, defaults: defaults).pending == pending)
        restored.acceptPushed(try completion("logical:a"))
        #expect(restored.pending == nil && restored.outcome?.result?.archived == true)
        #expect(EntityProtocol.posts == 1 && EntityProtocol.reads == 0)
    }

    @Test func completedReceiptClearsPendingAndReportsTheEntityResult() async throws {
        let (state, connection, defaults, name) = try fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        async let first = archive(state, connection)
        async let second = archive(state, connection)
        let receipts = await (first, second)
        #expect(EntityProtocol.posts == 1, "a busy state never dispatches a second command")
        #expect([receipts.0, receipts.1].compactMap { $0 }.count == 1)
        #expect(state.pending == nil && !state.isBusy)
        #expect(state.outcome?.status == "completed")
        #expect(state.outcome?.result?.archived == true)
        #expect(state.notice == "归档 Task已完成。")
        #expect(EntityProtocol.lastPath == "/client/v1/sessions/logical:a/archive")
        #expect(PadEntityCommandState(connection: connection, defaults: defaults).pending == nil)
    }

    @Test func cleanupWinsRaceWithManualDeletionWithoutLeavingAPendingCommand() async throws {
        let (state, connection, defaults, name) = try fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        let receipt = await state.run(connection, target: .task("logical:a"), kind: "task_delete", label: "删除会话") { _, _ in
            throw ClientServiceFailure(statusCode: 404, code: "SESSION_NOT_FOUND")
        }
        #expect(receipt == nil && !state.isBusy)
        #expect(state.notice.contains("回收"))
        #expect(PadEntityCommandState(connection: connection, defaults: defaults).pending == nil)
    }

    @Test func conflictDeletionSeparatesPastCleanupFailureFromCurrentBlockingState() throws {
        let plan = try JSONDecoder().decode(ClientWorkerSessionDeletionPlan.self, from: Data("""
        {"schemaVersion":1,"workerSessionId":"logical:a","status":"safe","associatedSessionCount":1,
         "conflictCleanup":{"state":"blocked","reason":"后台进程仍在使用工作区。"},
         "artifacts":[],"risks":[],"blockers":[]}
        """.utf8))
        #expect(plan.conflictCleanup?.statusTitle == "已合入，等待回收。后台进程仍在使用工作区。")
        #expect(plan.blockers.isEmpty)
        var options = ClientWorkerSessionDeletionOptions()
        options.stopRunning = true
        options.cancelIntegration = true
        #expect(!options.resolves("CONFLICT_PROCESSING_ACTIVE"))
        #expect(TaskDeletionConfirmationPolicy.isTaskLevelBlocker("CONFLICT_PROCESSING_ACTIVE"))
    }

    @Test func preDispatchRejectionReleasesTheStateWithoutARecord() async throws {
        let (state, connection, defaults, name) = try fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        EntityProtocol.mode = "forbidden"
        let receipt = await archive(state, connection)
        #expect(receipt == nil && state.pending == nil && !state.isBusy)
        #expect(state.notice.contains("凭据"))
        #expect(PadEntityCommandState(connection: connection, defaults: defaults).pending == nil)
        EntityProtocol.mode = "completed"
        _ = await archive(state, connection)
        #expect(EntityProtocol.posts == 2, "a definite pre-dispatch rejection allows a fresh request")
    }

    @Test func projectRootRejectionLetsTheUserChooseAnotherDirectory() async throws {
        let (state, connection, defaults, name) = try fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        await state.run(connection, target: .project("new"), kind: "project_create", label: "新增项目") { _, _ in
            throw ClientServiceFailure(statusCode: 409, code: "PROJECT_REPOSITORY_ROOT_REQUIRED")
        }
        #expect(state.pending == nil && !state.isBusy)
        #expect(state.notice == ClientProjectDirectory.rootRequiredMessage)
    }

    @Test func rejectedReceiptIsFinalAndExplained() async throws {
        let (state, connection, defaults, name) = try fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        EntityProtocol.mode = "busy"
        let receipt = await archive(state, connection)
        #expect(receipt?.status == "rejected")
        #expect(state.pending == nil)
        #expect(state.outcome?.errorCode == "TASK_ARCHIVE_BUSY")
        #expect(state.notice == "请等待会话执行和排队消息处理完毕，再归档。")
    }

    @Test func transportFailureKeepsThePendingRequestAndReconcileNeverReposts() async throws {
        let (state, connection, defaults, name) = try fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        EntityProtocol.mode = "drop"
        let receipt = await archive(state, connection)
        #expect(receipt == nil)
        let pending = try #require(state.pending)
        #expect(state.isBusy && state.notice.contains("不会重复执行"))
        #expect(EntityProtocol.posts == 1)

        // A second attempt while unresolved is refused locally.
        _ = await archive(state, connection)
        #expect(EntityProtocol.posts == 1)

        // Restart the app: the record survives and reconciliation only reads the receipt.
        let restored = PadEntityCommandState(connection: connection, defaults: defaults)
        #expect(restored.pending == pending)
        EntityProtocol.mode = "dispatching"
        await restored.reconcile(connection)
        #expect(restored.pending == pending, "dispatching keeps the request open")
        #expect(EntityProtocol.reads == 1 && EntityProtocol.posts == 1)
        #expect(EntityProtocol.lastPath == "/client/v1/commands/\(pending.requestID)")
        EntityProtocol.mode = "completed"
        await restored.reconcile(connection)
        #expect(restored.pending == nil && restored.outcome?.status == "completed")
        #expect(EntityProtocol.posts == 1, "reconciliation never re-sends the command")
    }

    @Test func unknownReceiptIsFinalAndDeniedReconciliationIsFlagged() async throws {
        let (state, connection, defaults, name) = try fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        EntityProtocol.mode = "drop"
        _ = await archive(state, connection)
        #expect(state.pending != nil)
        EntityProtocol.mode = "forbidden"
        await state.reconcile(connection)
        #expect(state.reconciliationDenied && state.pending != nil)
        EntityProtocol.mode = "unknown"
        await state.reconcile(connection)
        #expect(!state.reconciliationDenied)
        #expect(state.pending == nil && state.outcome?.status == "unknown")
        #expect(state.notice.contains("未重复执行"))
        #expect(EntityProtocol.posts == 1)
    }

    @Test func otherConnectionsAreIgnored() async throws {
        let (state, connection, defaults, name) = try fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        let other = PadConnection(transportOverride: try await connection.transport())
        other.serverID = "server:b"; other.address = connection.address
        #expect(!state.matches(other))
        _ = await state.run(other, target: .project("project:a"), kind: "project_delete", label: "删除项目") { api, requestID in
            try await api.projectCommand(projectId: "project:a", command: .delete, body: ClientEntityRequest(requestId: requestID))
        }
        #expect(EntityProtocol.posts == 0 && state.pending == nil)
    }
}

private final class EntityProtocol: URLProtocol, @unchecked Sendable {
    private static let lock = NSLock()
    nonisolated(unsafe) private static var modeValue = "completed"
    nonisolated(unsafe) private static var postCount = 0
    nonisolated(unsafe) private static var readCount = 0
    nonisolated(unsafe) private static var requestID = ""
    nonisolated(unsafe) private static var path = ""
    static var mode: String { get { lock.withLock { modeValue } } set { lock.withLock { modeValue = newValue } } }
    static var posts: Int { lock.withLock { postCount } }
    static var reads: Int { lock.withLock { readCount } }
    static var lastPath: String { lock.withLock { path } }
    static func reset() { lock.withLock { modeValue = "completed"; postCount = 0; readCount = 0; requestID = ""; path = "" } }
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let path = request.url!.path
        Self.lock.withLock { Self.path = path }
        if request.httpMethod == "POST" {
            var data = request.httpBody ?? Data()
            if let stream = request.httpBodyStream {
                stream.open(); defer { stream.close() }
                var buffer = [UInt8](repeating: 0, count: 4096)
                while stream.hasBytesAvailable { let count = stream.read(&buffer, maxLength: buffer.count); if count <= 0 { break }; data.append(contentsOf: buffer.prefix(count)) }
            }
            let body = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            Self.lock.withLock { Self.postCount += 1; Self.requestID = body?["requestId"] as? String ?? "" }
        } else { Self.lock.withLock { Self.readCount += 1 } }
        let mode = Self.mode
        switch mode {
        case "forbidden": respond(401, ["code": "INVALID_CREDENTIAL"])
        case "drop":
            client?.urlProtocol(self, didFailWithError: URLError(.networkConnectionLost))
        default:
            let id = Self.lock.withLock { Self.requestID }
            let status = mode == "busy" ? "rejected" : mode == "chat-completed" ? "completed" : mode
            var value: [String: Any] = ["schemaVersion": 1, "requestId": id, "sessionId": "", "kind": mode == "chat-completed" ? "chat_create" : "task_archive",
                "status": status, "updatedAt": "now"]
            if mode == "chat-uncertain" {
                value["kind"] = "chat_create"
                value["status"] = "unknown"
                value["errorCode"] = "CHAT_CREATION_UNCERTAIN"
            }
            if mode == "busy" { value["errorCode"] = "TASK_ARCHIVE_BUSY" }
            if mode == "completed" { value["entityResult"] = ["workerSessionId": "logical:a", "archived": true] }
            if mode == "chat-completed" { value["entityResult"] = ["sessionId": "session:new", "title": "Chat"] }
            if mode.hasPrefix("mode-") {
                value["kind"] = "task_update"
                value["status"] = "completed"
                let owner = mode == "mode-wrong-owner" ? "logical:b" : "logical:a"
                value["entityResult"] = ["sessionId": "session:a", "workerSessionId": owner,
                    "logicalSessionId": owner,
                    "coordinationEnabled": mode != "mode-off", "resourceVersion": mode == "mode-off" ? 4 : 3] as [String: Any]
            }
            respond(200, value)
        }
    }
    private func respond(_ status: Int, _ value: [String: Any]) {
        let data = try! JSONSerialization.data(withJSONObject: value)
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

@Test func directorySuggestionFollowsSelectionWithoutOverwritingCustomTitle() {
    var draft = PadProjectNameDraft()
    draft.selectDirectory("/home/dev/one")
    #expect(draft.value.isEmpty && draft.suggestion == "one")
    draft.selectDirectory("/home/dev/two")
    #expect(draft.value.isEmpty && draft.suggestion == "two")
    draft.selectDirectory(nil)
    #expect(draft.value.isEmpty)
    draft.value = "手填项目"
    draft.selectDirectory("/work/three")
    draft.selectDirectory(nil)
    #expect(draft.value == "手填项目")
}

@Test func projectNameAllowsBlankAndUsesTheHostSuggestion() {
    var draft = PadProjectNameDraft()
    #expect(draft.canSubmit)
    draft.selectDirectory("/dev/local-copy")
    draft.selectDirectory("/dev/local-copy", defaultName: "Repository")
    #expect(draft.submittedName == "Repository")
    draft.value = ""
    #expect(draft.canSubmit)
    #expect(draft.submittedName == "Repository")
    draft.value = "   "
    draft.selectDirectory("/dev/worktree", defaultName: "123.app")
    #expect(draft.canSubmit && draft.submittedName == "123.app")
    #expect(draft.creationName(legacy: false) == "")
    #expect(draft.creationName(legacy: true) == "_123_app")
    draft.value = "not valid"
    #expect(!draft.canSubmit)
    draft.value = "Custom"
    draft.selectDirectory("/dev/another", defaultName: "Another")
    #expect(draft.submittedName == "Custom")
}

@MainActor @Test func projectMaintenanceUpdatesOnlyTheReviewedInventoryRow() throws {
    func project(_ id: String, _ branch: String, _ updated: String) throws -> ClientProject {
        let json = """
        {"id":"\(id)","name":"Repo","status":"active","updatedAt":"\(updated)","maintenanceBranch":"\(branch)","maintenanceBranchIsMain":\(branch == "main")}
        """
        return try JSONDecoder().decode(ClientProject.self, from: Data(json.utf8))
    }
    let workspace = PadWorkspace(defaults: try #require(UserDefaults(suiteName: UUID().uuidString)))
    let p = try project("a", "main", "one"), other = try project("b", "next", "one")
    #expect(p.projectTitle.badge == nil)
    #expect(p.maintenanceBranch == "main")
    workspace.projects = [p, other]
    workspace.projectCursor = "more"
    workspace.acceptMaintenanceBranch(.init(name: "release/2", isMain: false), for: p)
    #expect(workspace.projectCursor == "more")
    #expect(workspace.projects.map(\.displayName) == ["Repo (release/2)", "Repo (next)"])
    #expect(workspace.projects[0].projectTitle.badge == "release/2")
    workspace.acceptMaintenanceBranch(.init(name: "trunk", isMain: true), for: workspace.projects[0])
    #expect(workspace.projects[0].projectTitle.badge == nil)
    #expect(workspace.projects[0].maintenanceBranch == "trunk")
    let newer = try project("a", "release/3", "two")
    workspace.projects[0] = newer
    workspace.acceptMaintenanceBranch(.init(name: "release/2", isMain: false), for: p)
    #expect(workspace.projects == [newer, other])
}
