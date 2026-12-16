import Foundation
import Testing
import CorptieClientCore
@testable import CorptieMobileState

@MainActor @Suite(.serialized)
struct PadTaskCreationTests {
    @Test func conversationDeliveryOnlyAcceptsItsOwnCompletedChat() throws {
        let result = try JSONDecoder().decode(ClientEntityCommandResult.self, from: Data(#"{"sessionId":"session:chat"}"#.utf8))
        let pending = PadEntityCommandState.Pending(requestID: "own-request", kind: "chat_create", target: .chats, label: "Chat")
        let outcome = PadEntityCommandState.Outcome(pending: pending, status: "completed", errorCode: nil, result: result)
        #expect(PadConversationCreationReceipt(chat: outcome, matching: nil) == nil)
        #expect(PadConversationCreationReceipt(chat: outcome, matching: "other-request") == nil)
        let target = try #require(PadConversationCreationReceipt(chat: outcome, matching: pending.requestID))
        #expect(target.requestID == "own-request" && target.sessionID == "session:chat")
        let unconfirmed = PadEntityCommandState.Outcome(pending: pending, status: "unknown", errorCode: nil, result: result)
        #expect(PadConversationCreationReceipt(chat: unconfirmed, matching: pending.requestID) == nil)
    }

    @Test func conversationPreviewDoesNotCommitUntilSelectionAndSubmissionUsesTheChosenModel() async throws {
        let (_, connection, defaults, name) = try await fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        CreationProtocol.mode = "scenes"
        let state = PadTaskCreationState(projectID: "project:a", sourceSessionID: "", connection: connection,
                                         defaults: defaults, forConversation: true)
        state.draft.title = "new"
        await state.loadOptions(connection)
        await state.loadOptions(connection)
        let models = try await state.previewModels(connection, provider: "provider:a")
        #expect(models.models.count == 2)
        #expect(state.draft.model == "ordinary")
        #expect(!state.chooseConversationModel(.init(providerId: "other", model: "child")))
        #expect(!state.chooseConversationModel(.init(providerId: "provider:a", model: "child", reasoningLevel: "bogus")))
        #expect(state.chooseConversationModel(.init(providerId: "provider:a", model: "child", reasoningLevel: "high")))
        #expect(state.canSubmit)
        await state.submit(connection)
        let target = try #require(PadConversationCreationReceipt(task: state))
        #expect(target.requestID == state.pending?.input.requestId && target.owner == "logical:new")
        #expect(state.pending?.input.model == "child")
        #expect(state.pending?.input.reasoningLevel == "high")
        #expect(!state.chooseConversationModel(.init(providerId: "provider:a")))
        #expect(CreationProtocol.posts == 1)
    }

    @Test func changingParentAppliesTheChildModelEvenOnTheSameProvider() async throws {
        let (state, connection, defaults, name) = try await fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        CreationProtocol.mode = "scenes"
        state.draft.parentTaskId = "child-of"
        await state.loadOptions(connection, refresh: true)
        #expect(state.draft.model == "child")
        #expect(state.draft.reasoning == "high")
        state.selectParent(nil)
        await state.loadOptions(connection)
        #expect(state.draft.model == "ordinary")
        #expect(state.draft.reasoning == "low")
    }

    @Test func firstTaskDoesNotNeedAnExistingSession() async throws {
        let (_, connection, defaults, name) = try await fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        let state = PadTaskCreationState(projectID: "project:a", sourceSessionID: "", connection: connection,
            defaults: defaults, forConversation: true)
        state.draft.title = "新任务_ABC123"
        await state.loadOptions(connection)
        await state.loadOptions(connection)
        #expect(state.options?.sourceSessionId == "")
        #expect(state.canSubmit)
        await state.submit(connection)
        #expect(state.result?.deliverySessionID == "logical:new")
        #expect(CreationProtocol.posts == 1)
    }

    @Test func directTaskIgnoresUnboundCompletionAfterReconnecting() async throws {
        let (_, connection, defaults, name) = try await fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        let state = PadTaskCreationState(projectID: "project:a", sourceSessionID: "", connection: connection,
            defaults: defaults, forConversation: true)
        state.draft.title = "新任务_ABC123"
        await state.loadOptions(connection)
        CreationProtocol.mode = "unknown"
        await state.submit(connection)
        let requestID = try #require(state.pending?.input.requestId)
        let data = try JSONSerialization.data(withJSONObject: ["schemaVersion": 1, "requestId": requestID,
            "sessionId": "", "kind": "create_task", "status": "completed", "updatedAt": "now",
            "taskResult": ["taskId": "task:first", "sessionId": "session:first", "projectId": "project:a"]])
        state.acceptPushed(try JSONDecoder().decode(ClientCommandReceipt.self, from: data))
        #expect(state.result == nil)
        #expect(state.pending?.input.requestId == requestID)
        #expect(CreationProtocol.posts == 1)
    }

    @Test func conversationDoesNotReplaceAnExistingTaskDraft() async throws {
        let (task, connection, defaults, name) = try await fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        task.draft.title = "Parent's child"
        task.draft.parentTaskId = "parent"
        task.draft.parentLogicalSessionId = "logical:parent"
        task.flush()
        let conversation = PadTaskCreationState(projectID: "project:a", sourceSessionID: "session:a",
            connection: connection, defaults: defaults, forConversation: true)
        conversation.selectParent(nil)
        conversation.draft.title = "新任务_ABCDEF"
        await conversation.loadOptions(connection)
        CreationProtocol.mode = "unknown"
        await conversation.submit(connection)
        let restored = PadTaskCreationState(projectID: "project:a", sourceSessionID: "session:a",
            connection: connection, defaults: defaults)
        #expect(restored.draft.title == "Parent's child")
        #expect(restored.draft.parentLogicalSessionId == "logical:parent")
        #expect(restored.pending?.input.title == "新任务_ABCDEF")
        #expect(restored.pending?.input.parentLogicalSessionId == nil)
        #expect(CreationProtocol.posts == 1)
    }

    @Test func savedFailureStaysOnOriginalTaskAndRecoveryIsDurableWithoutAnotherCreate() async throws {
        let (state, connection, defaults, name) = try await fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        CreationProtocol.mode = "unknown"
        await state.submit(connection)
        let requestID = try #require(state.pending?.input.requestId)
        let data = try JSONSerialization.data(withJSONObject: ["schemaVersion": 1, "requestId": requestID,
            "sessionId": "session:a", "kind": "create_task", "status": "failed", "updatedAt": "now",
            "taskResult": ["taskId": "task:saved", "sessionId": "", "projectId": "project:a", "startupOperationId": "startup:failed"]])
        state.acceptPushed(try JSONDecoder().decode(ClientCommandReceipt.self, from: data))
        #expect(state.failedTaskID == "task:saved")
        #expect(!state.canSubmit && state.result == nil)
        state.acceptRecovered(taskId: "other", sessionId: "new")
        #expect(state.result == nil)
        state.acceptRecovered(taskId: "task:saved", sessionId: "session:recovered")
        let restored = PadTaskCreationState(projectID: "project:a", sourceSessionID: "session:a", connection: connection, defaults: defaults)
        #expect(restored.result?.taskId == "task:saved")
        #expect(restored.result?.sessionId == "session:recovered")
        #expect(CreationProtocol.posts == 1)
    }

    @Test func provenRejectionUnlocksDraftButUnknownOutcomeNeverDoes() async throws {
        let (state, connection, defaults, name) = try await fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        CreationProtocol.mode = "unknown"
        await state.submit(connection)
        let requestID = try #require(state.pending?.input.requestId)
        let data = try JSONSerialization.data(withJSONObject: ["schemaVersion": 1, "requestId": requestID,
            "sessionId": "session:a", "kind": "create_task", "status": "rejected", "updatedAt": "now", "errorCode": "PARENT_WORKTREE_DIRTY"])
        state.acceptPushed(try JSONDecoder().decode(ClientCommandReceipt.self, from: data))
        #expect(state.pending == nil && state.canSubmit)
        #expect(state.notice.contains("未提交改动"))
        #expect(CreationProtocol.posts == 1)
    }

    private func fixture() async throws -> (PadTaskCreationState, PadConnection, UserDefaults, String) {
        CreationProtocol.reset()
        let name = "pad-task-create-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [CreationProtocol.self]
        let transport = try BackendTransport(endpoint: BackendEndpoint(URL(string: "https://creation.invalid")!),
            bearerToken: "fixture", configuration: config)
        let connection = PadConnection(transportOverride: transport)
        connection.serverID = "server:a"; connection.address = "https://creation.invalid"
        let state = PadTaskCreationState(projectID: "project:a", sourceSessionID: "session:a", connection: connection, defaults: defaults)
        state.draft.title = "Task"
        await state.loadOptions(connection)
        #expect(state.canSubmit)
        await state.loadOptions(connection)
        #expect(state.canSubmit)
        return (state, connection, defaults, name)
    }

    @Test func modelCatalogFailureStillAllowsCreationWithProviderDefault() async throws {
        let (state, connection, defaults, name) = try await fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        CreationProtocol.mode = "modelsUnavailable"
        await state.loadOptions(connection)
        #expect(state.canSubmit)
        #expect(!state.notice.isEmpty)
        await state.submit(connection)
        #expect(state.result?.taskId == "task:new")
        #expect(CreationProtocol.posts == 1)
    }

    @Test func completedCreationIsDurableAndDoesNotSubmitTwice() async throws {
        let (state, connection, defaults, name) = try await fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        async let first: Void = state.submit(connection)
        async let second: Void = state.submit(connection)
        _ = await (first, second)
        #expect(CreationProtocol.posts == 1)
        #expect(state.result?.sessionId == "session:new")
        #expect(state.draft.title == "Task")
        let restored = PadTaskCreationState(projectID: "project:a", sourceSessionID: "session:other", connection: connection, defaults: defaults)
        #expect(restored.result?.taskId == "task:new")
        await restored.submit(connection)
        #expect(CreationProtocol.posts == 1)
        restored.startAnother()
        #expect(restored.pending == nil && restored.result == nil)
    }

    @Test func uncertainResultSurvivesRestartAndOnlyQueriesOriginalRequest() async throws {
        let (state, connection, defaults, name) = try await fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        CreationProtocol.mode = "unknown"
        await state.submit(connection)
        let requestID = try #require(state.pending?.input.requestId)
        let restored = PadTaskCreationState(projectID: "project:a", sourceSessionID: "session:other", connection: connection, defaults: defaults)
        #expect(restored.pending?.sourceSessionID == "session:a")
        #expect(restored.pending?.input.requestId == requestID)
        await restored.submit(connection)
        #expect(CreationProtocol.posts == 1)
        CreationProtocol.mode = "completed"
        await restored.reconcile(connection)
        #expect(restored.result?.taskId == "task:new")
        #expect(CreationProtocol.posts == 1)
        #expect(CreationProtocol.reads == 1)
    }

    @Test func mismatchedReceiptAndRevokedReadsNeverClearPendingOrReplay() async throws {
        let (state, connection, defaults, name) = try await fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        CreationProtocol.mode = "unknown"
        await state.submit(connection)
        let requestID = state.pending?.input.requestId
        CreationProtocol.mode = "mismatch"
        await state.reconcile(connection)
        #expect(state.result == nil)
        #expect(state.pending?.input.requestId == requestID)
        CreationProtocol.mode = "rejected"
        await state.reconcile(connection)
        #expect(state.reconciliationDenied)
        #expect(state.pending?.input.requestId == requestID)
        #expect(CreationProtocol.posts == 1)
    }

    @Test func formValidationAndDraftPersistenceDoNotNeedARequest() async throws {
        let (state, connection, defaults, name) = try await fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        state.draft.title = "invalid title"
        #expect(!state.canSubmit)
        state.draft.title = "修复任务"
        state.draft.model = "not-in-catalog"
        #expect(!state.canSubmit)
        state.draft.model = ""
        state.draft.priority = "high"
        state.flush()
        let restored = PadTaskCreationState(projectID: "project:a", sourceSessionID: "session:a", connection: connection, defaults: defaults)
        #expect(restored.draft.title == "修复任务")
        #expect(restored.draft.priority == "high")
        #expect(CreationProtocol.posts == 0)
    }

    @Test func explicitRejectionKeepsDraftAndDifferentBackendCannotSubmitOrRead() async throws {
        let (state, connection, defaults, name) = try await fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        CreationProtocol.mode = "rejected"
        await state.submit(connection)
        #expect(state.pending == nil)
        #expect(state.draft.title == "Task")
        connection.serverID = "server:b"
        await state.submit(connection)
        await state.reconcile(connection)
        #expect(CreationProtocol.posts == 1 && CreationProtocol.reads == 0)
        let other = PadTaskCreationState(projectID: "project:a", sourceSessionID: "session:a", connection: connection, defaults: defaults)
        #expect(other.draft.title.isEmpty)
    }

    @Test func lateCompletionOnOtherBackendDoesNotChangeUIAndCanBeReconciledLater() async throws {
        let (state, connection, defaults, name) = try await fixture()
        defer { defaults.removePersistentDomain(forName: name) }
        CreationProtocol.mode = "delayed"
        let submission = Task { await state.submit(connection) }
        while CreationProtocol.posts == 0 { await Task.yield() }
        connection.serverID = "server:b"
        await submission.value
        #expect(state.result == nil)
        #expect(state.pending != nil)
        connection.serverID = "server:a"
        CreationProtocol.mode = "completed"
        await state.reconcile(connection)
        #expect(state.result?.taskId == "task:new")
        #expect(CreationProtocol.posts == 1)
    }
}

private final class CreationProtocol: URLProtocol, @unchecked Sendable {
    private static let lock = NSLock()
    nonisolated(unsafe) private static var modeValue = "completed"
    nonisolated(unsafe) private static var postCount = 0
    nonisolated(unsafe) private static var readCount = 0
    nonisolated(unsafe) private static var requestID = ""
    static var mode: String { get { lock.withLock { modeValue } } set { lock.withLock { modeValue = newValue } } }
    static var posts: Int { lock.withLock { postCount } }
    static var reads: Int { lock.withLock { readCount } }
    static func reset() { lock.withLock { modeValue = "completed"; postCount = 0; readCount = 0; requestID = "" } }
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let path = request.url!.path
        let direct = path == "/client/v1/projects/project:a/tasks"
        if request.httpMethod == "GET", path.hasSuffix("/tasks") {
            let provider = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems?.first?.value
            if provider != nil && Self.mode == "modelsUnavailable" {
                respond(503, ["code": "MODEL_CATALOG_UNAVAILABLE"])
                return
            }
            if Self.mode == "scenes" {
                let models = ["ordinary", "child"].map { ["id": $0, "name": $0, "reasoningLevels": ["low", "high"]] as [String: Any] }
                respond(200, ["schemaVersion": 1, "sourceSessionId": direct ? "" : "session:a", "project": ["id": "project:a", "name": "Project"],
                    "agents": [["id": "agent:a", "name": "Agent"]], "providers": [["id": "provider:a", "name": "Provider", "available": true, "supportsModels": true]],
                    "taskDefaults": ["providerId": "provider:a", "model": "ordinary", "reasoningLevel": "low"],
                    "childTaskDefaults": ["providerId": "provider:a", "model": "child", "reasoningLevel": "high"],
                    "defaultProviderId": "provider:a", "providerId": provider as Any? ?? NSNull(), "models": models, "priorities": ["medium"]])
                return
            }
            respond(200, ["schemaVersion": 1, "sourceSessionId": direct ? "" : "session:a", "project": ["id": "project:a", "name": "Project"],
                "agents": [["id": "agent:a", "name": "Agent"]], "providers": [["id": "provider:a", "name": "Provider", "available": true, "supportsModels": true]],
                "defaultProviderId": "provider:a", "providerId": provider as Any? ?? NSNull(), "models": [], "priorities": ["medium"]])
            return
        }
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
        if mode == "rejected" { respond(401, ["code": "INVALID_CREDENTIAL"]); return }
        let reply: @Sendable () -> Void = { [self] in
            let id = mode == "mismatch" ? "other-request" : Self.lock.withLock { Self.requestID }
            respond(200, ["schemaVersion": 1, "requestId": id, "sessionId": direct ? "" : "session:a", "kind": "create_task",
                "status": mode == "unknown" ? "unknown" : "completed", "updatedAt": "now",
                "taskResult": ["taskId": "task:new", "sessionId": "session:new", "projectId": "project:a", "logicalSessionId": "logical:new"]])
        }
        if mode == "delayed" { DispatchQueue.global().asyncAfter(deadline: .now() + 0.15, execute: reply) }
        else { reply() }
    }
    private func respond(_ status: Int, _ value: [String: Any]) {
        let data = try! JSONSerialization.data(withJSONObject: value)
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}
