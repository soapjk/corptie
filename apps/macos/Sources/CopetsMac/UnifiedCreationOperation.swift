import Foundation
import Combine
import CorptieClientCore

/// One immutable create request. Attachment bytes are read off the main actor.
struct UnifiedCreationSubmission: Sendable {
    let requestID: String
    let text: String
    let images: [ComposerDraftImage]
    var imageURLs: [URL] { images.compactMap { $0.local?.fileURL } }
    let projectID: String?
    let parentWorkerSessionID: String?
    let roleID: String
    let providerID: String
    let modelID: String
    let permission: ComposerPermissionChoice?
    let serviceTier: String
    let supportsServiceTier: Bool
    var reasoningLevel: String? = nil
    /// One worker identity for creation, progress and exact-target cleanup.
    var workerSessionID: String { "session:\(requestID)" }
    var files: [ComposerDraftFile] = []
    var targetScope: ClientWorkspaceScope? = nil
    var displayText: String { ([text] + files.map { "📎 " + $0.fileName }).filter { !$0.isEmpty }.joined(separator: "\n") }
    var initialTitle: String { projectID == nil ? "新对话" : "新任务_\(requestID.prefix(6))" }
}

enum UnifiedCreationStage: String {
    case idle, creatingTask, creatingChat, worktreePrepared, sessionBound, providerBound, completed

    var title: String {
        switch self {
        case .idle: "准备发送"
        case .creatingTask: "正在创建任务并准备工作区和执行引擎…"
        case .creatingChat: "正在创建会话并准备执行引擎…"
        case .worktreePrepared: "工作区已就绪，正在创建会话…"
        case .sessionBound: "会话已创建，正在绑定执行引擎…"
        case .providerBound: "正在启用执行引擎…"
        case .completed: "消息已接收"
        }
    }
}

@MainActor
protocol UnifiedCreationServing {
    func create(_ input: UnifiedCreationSubmission, progress: @escaping (UnifiedCreationStage) -> Void) async throws -> TaskSession
}

struct TaskCreationFailure: Error {
    let receipt: ClientDesktopCreation

    @MainActor static func detail(_ code: String?) -> String {
        let reason = code == "PROVIDER_CAPABILITY_UNAVAILABLE"
            ? L10n("请选择可用执行引擎。") : L10n(ClientSessionStartup.failureReasonKey(code))
        return [reason, L10n("会话创建失败，首条消息尚未发送。"), code].compactMap { $0 }.joined(separator: "\n")
    }
}

extension UnifiedCreationDraft {
    /// Publish the conversation presentation synchronously, before any I/O.
    /// The Task belongs to the retained draft, not to a view's appearance task.
    func start(_ input: UnifiedCreationSubmission, service: any UnifiedCreationServing) {
        guard !busy, !discardPending, submission == nil, stage != .completed else { return }
        self.submission = input
        let submission = input
        submissionStarted = true
        busy = true
        error = nil
        failedCreation = nil
        stage = submission.projectID == nil ? .creatingChat : .creatingTask
        operationTask = Task { @MainActor in
            defer { busy = false; operationTask = nil }
            // Give the committed presentation a chance to mount before starting
            // even the local request preparation. No synchronous file reads.
            await Task.yield()
            do {
                let session = try await service.create(submission) { self.stage = $0 }
                createdSession = session
                stage = .completed
                onDelivery?(session)
                onDelivery = nil
                for image in localDraftImages { try? await ComposerDraftImageStore.shared.remove(image) }
                for file in submission.files { try? await ComposerDraftImageStore.shared.remove(file) }
                editor.draft.files = []
                localDraftImages = []
            } catch {
                if let failure = error as? TaskCreationFailure, createdSession == nil,
                   failure.receipt.workerSessionId == submission.workerSessionID,
                   failure.receipt.projectId == submission.projectID, failure.receipt.status == "failed" {
                    if failure.receipt.failedBeforeStartup && onDelivery == nil {
                        restoreUnsentDraft(submission)
                    } else {
                        failedCreation = failure.receipt
                    }
                    let code = failure.receipt.error?.code ?? failure.receipt.errorCode
                    self.error = TaskCreationFailure.detail(code)
                } else if submission.targetScope != nil || ClientWorkspaceScope.isScoped(submission.projectID), let issue = ProjectAccessIssue(error) {
                    self.error = issue.message
                } else {
                    self.error = ClientCreationMessage.failureDescription(error)
                }
            }
        }
    }

    func discardFailedCreation(perform: @escaping (ClientDesktopCreation) async throws -> Void) {
        guard !busy, createdSession == nil, let failedCreation, failedCreation.allowsDiscard else { return }
        busy = true
        discardPending = true
        operationTask = Task { @MainActor in
            defer { busy = false; operationTask = nil }
            do {
                try await perform(failedCreation)
                restoreAfterDiscard(failedCreation)
            } catch let failure as ClientServiceFailure where ["TASK_DELETE_SCOPE_INVALID", "SESSION_NOT_READY"].contains(failure.code) {
                discardPending = false
                self.failedCreation = nil
                self.error = L10n("启动状态已变化，请重新检查会话。")
            } catch {
                // The delete may already have committed. Only repeat that
                // exact delete until the backend confirms its outcome.
                self.error = L10n("未能确认删除结果，请重试删除。")
            }
        }
    }

    func restoreAfterDiscard(_ receipt: ClientDesktopCreation) {
        guard let submission, let failedCreation, createdSession == nil, receipt.allowsDiscard,
              receipt.workerSessionId == submission.workerSessionID, receipt.projectId == submission.projectID,
              receipt.reservedSessionId == failedCreation.reservedSessionId,
              receipt.startupOperationId == failedCreation.startupOperationId else { return }
        restoreUnsentDraft(submission)
    }

    func editFailedSubmission() {
        guard !busy, !discardPending, error != nil, failedCreation == nil,
              createdSession == nil, let submission else { return }
        restoreUnsentDraft(submission)
    }

    private func restoreUnsentDraft(_ submission: UnifiedCreationSubmission) {
        // Editing again is a new user action with a fresh request identity.
        let followup = followupEditor.draft.text
        prompt = [submission.text, followup].filter { !$0.isEmpty }.joined(separator: "\n\n")
        followupEditor.draft.updateFromEditor("")
        self.submission = nil
        onDelivery = nil
        self.failedCreation = nil
        discardPending = false
        error = nil
        requestID = UUID().uuidString.lowercased()
        stage = .idle
        submissionStarted = false
    }

    func claimVisibleCompletion() -> TaskSession? {
        guard isPresented, stage == .completed, !completionClaimed, let createdSession else { return nil }
        completionClaimed = true
        return createdSession
    }

    func preserveFollowup(for session: TaskSession, in drafts: ComposerDraftRepository) {
        let text = followupEditor.draft.text
        guard !text.isEmpty else { return }
        let destination = drafts.draft(for: session.id)
        if destination.text != text {
            destination.updateFromEditor(destination.text.isEmpty ? text : destination.text + "\n" + text)
        }
    }

    /// Background presentation observes the original request only.
    func moveToBackground(center: BackgroundTaskCenter, drafts: ComposerDraftRepository,
                          preferences: OperationNotificationPreferences = OperationNotificationManager.shared.preferences) {
        isPresented = false
        if stage == .completed, let createdSession {
            preserveFollowup(for: createdSession, in: drafts)
            return
        }
        guard let submission else { return }
        let title = L10n(submission.projectID == nil ? "New Chat" : "New Task") + " · \(submission.requestID.prefix(6))"
        onDelivery = { [weak self] session in
            self?.preserveFollowup(for: session, in: drafts)
        }
        center.start(id: "creation:\(submission.requestID)", title: title, allowsRetry: false) { [self] in
            await operationTask?.value
            guard stage == .completed else {
                let fallback = L10n("创建会话失败，未自动重试。")
                return .failure(preferences.hideDetails ? fallback : (error ?? fallback))
            }
            guard preferences.enabled, preferences.success else { return .silentSuccess }
            return .success(L10n("消息已接收"))
        }
    }
}

@MainActor
final class UnifiedCreationService: UnifiedCreationServing {
    let backend: BackendClient
    let urlSession: URLSession
    private let attachments: ComposerDraftImageStore
    private var desktopCreations: ClientDesktopCreationAPI {
        get throws {
            try ClientDesktopCreationAPI(transport: BackendTransport(endpoint: BackendEndpoint(backend.baseURL),
                configuration: urlSession.configuration))
        }
    }

    init(backend: BackendClient, urlSession: URLSession = .shared, attachments: ComposerDraftImageStore = .shared) {
        self.backend = backend
        self.urlSession = urlSession
        self.attachments = attachments
    }

    func create(_ input: UnifiedCreationSubmission, progress: @escaping (UnifiedCreationStage) -> Void) async throws -> TaskSession {
        let message = try await attachments.creationMessage(input)
        let data: Data
        if let projectID = input.projectID {
            if ClientWorkspaceScope.isScoped(projectID) {
                return try await createWorkspaceTask(input, message: message, projectID: projectID)
            }
            let observation = UnifiedCreationProgressEvents.updates
                .filter { $0.workerSessionID == input.workerSessionID }
                .sink { progress($0.stage) }
            defer { observation.cancel() }
            guard input.targetScope == nil else { throw ClientConnectionError.invalidCredential }
            var inputBody = ClientWorkerSessionCreation(requestId: input.workerSessionID, projectId: projectID,
                title: input.initialTitle, mainRoleId: input.roleID, providerId: input.providerID)
            inputBody.permissions = input.permission
            inputBody.model = input.modelID.isEmpty ? nil : input.modelID
            if let parent = input.parentWorkerSessionID {
                guard let current = EntityAPIClient.shared.task(parent), current.projectId == projectID else {
                    throw ClientConnectionError.invalidResponse
                }
                inputBody.parentWorkerSessionId = try ClientSessionOwnershipContract.requireLogicalID(current.logicalSessionId)
            }
            var request = inputBody.directUserRequest
            request.initialMessage = message
            do {
                data = try await post("desktop/worker-sessions/create", fields: request,
                    headers: ["X-Corptie-Operation-Id": inputBody.requestId])
            } catch let failure as CreationError {
                guard failure.workerSessionId == inputBody.requestId, failure.creationState == "failed" else {
                    throw BackendError.message(ClientCreationMessage.failureDescription(code: failure.code))
                }
                if let receipt = try? await desktopCreations.status(operationId: inputBody.requestId, projectId: projectID),
                   receipt.status == "failed", receipt.workerSessionId == inputBody.requestId,
                   failure.startupOperationId == nil || receipt.startupOperationId == failure.startupOperationId {
                    throw TaskCreationFailure(receipt: receipt)
                }
                throw BackendError.message(TaskCreationFailure.detail(failure.code))
            }
            // The response already contains the committed Session. Waiting for
            // a full application snapshot here added a needless serial round trip.
            let result = try JSONDecoder().decode(CreatedWorkerSession.self, from: data)
            guard result.session.workerSessionId == input.workerSessionID,
                  result.session.projectId == projectID, !result.session.isCoordinationShadow else {
                throw ClientConnectionError.invalidResponse
            }
            return backend.appState.acceptCreatedSession(result.session)
        }
        let chat = ClientChatCreation(requestId: input.requestID, title: input.initialTitle, roleId: input.roleID,
                                      providerId: input.providerID, model: input.modelID.isEmpty ? nil : input.modelID, permissions: input.permission, initialMessage: message)
        if let scope = input.targetScope {
            let directory = backend.appState.deviceProjects
            guard let route = directory.creationRoute(scope.key), route.workspaceScope == scope,
                  directory.allowsCreation(on: scope.key) else { throw ClientConnectionError.invalidCredential }
            let receipt = try await ClientSessionAPI(transport: route).createChat(chat)
            guard receipt.kind == "chat_create", receipt.requestId == input.requestID, receipt.status == "completed",
                  let raw = receipt.entityResult?.sessionId, !raw.isEmpty else {
                throw BackendError.message(ClientCreationMessage.failureDescription(code: receipt.errorCode))
            }
            guard directory.creationRoute(scope.key) === route else { throw ClientConnectionError.invalidCredential }
            let owner = try ClientSessionOwnershipContract.requireLogicalID(receipt.entityResult?.logicalSessionId)
            var session = TaskSession.workspace(scope, owner: owner, project: nil,
                title: receipt.entityResult?.title ?? chat.title, role: chat.roleId, updated: receipt.updatedAt,
                status: "complete", kind: .assistantChat, provider: chat.providerId)
            session.workspaceSessionID = raw
            session.sortAt = receipt.updatedAt
            return backend.appState.acceptCreatedSession(session)
        }
        data = try await post("desktop/chats/create", fields: chat, headers: ["Accept": ClientCreationReceipt.accept])
        let result = try JSONDecoder().decode(CreatedChat.self, from: data)
        guard result.receipt.requestId == input.requestID, result.receipt.kind == "chat_create", result.receipt.status == "completed", let session = result.session,
              result.receipt.entityResult?.sessionId == session.id else {
            throw BackendError.message(ClientCreationMessage.failureDescription(code: result.receipt.errorCode))
        }
        return backend.appState.acceptCreatedSession(session)
    }

    private func createWorkspaceTask(_ input: UnifiedCreationSubmission, message: ClientCreationMessage, projectID: String) async throws -> TaskSession {
        let directory = backend.appState.deviceProjects
        guard let target = directory.target(projectID), let scope = target.transport.workspaceScope,
              input.targetScope == nil || input.targetScope == scope else {
            throw ClientConnectionError.invalidCredential
        }
        var body = ClientWorkerSessionCreation(requestId: input.requestID, projectId: target.id, title: input.initialTitle,
            mainRoleId: input.roleID, providerId: input.providerID)
        body.permissions = input.permission
        body.model = input.modelID.isEmpty ? nil : input.modelID
        if let parent = input.parentWorkerSessionID {
            guard let task = directory.tasks[parent], task.projectId == projectID, let owner = task.logicalSessionId else {
                throw ClientConnectionError.invalidResponse
            }
            body.parentWorkerSessionId = try scope.resourceID(owner)
        }
        let api = ClientSessionAPI(transport: target.transport)
        let receipt = try await api.createProjectWorkerSession(body, initialMessage: message)
        guard let result = receipt.completedWorkerSession(in: target.id) else {
            throw BackendError.message(ClientCreationMessage.failureDescription(code: receipt.errorCode))
        }
        let owner = try ClientSessionOwnershipContract.requireLogicalID(result.logicalSessionId)
        var session = TaskSession.workspace(scope, owner: owner, project: result.projectId,
            title: body.title, role: body.mainRoleId, updated: receipt.updatedAt, status: "complete",
            parent: body.parentWorkerSessionId, provider: input.providerID)
        session.workspaceSessionID = result.sessionId
        session.sortAt = receipt.updatedAt
        guard directory.target(projectID)?.transport === target.transport else { throw ClientConnectionError.invalidCredential }
        return backend.appState.acceptCreatedSession(session)
    }

    private func post<Body: Encodable & Sendable>(_ path: String, fields: Body, headers: [String: String] = [:]) async throws -> Data {
        let body = try await Task.detached {
            let encoder = JSONEncoder()
            encoder.outputFormatting = .withoutEscapingSlashes
            return try encoder.encode(fields)
        }.value
        var request = URLRequest(url: backend.baseURL.appending(path: path))
        request.httpMethod = "POST"
        request.timeoutInterval = 300
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        for (key, value) in headers { request.setValue(value, forHTTPHeaderField: key) }
        request.httpBody = body
        let (data, response) = try await urlSession.data(for: request)
        guard let status = (response as? HTTPURLResponse)?.statusCode, (200..<300).contains(status) else {
            if path == "desktop/worker-sessions/create", let failure = try? JSONDecoder().decode(CreationError.self, from: data) {
                throw failure
            }
            if let failure = try? JSONDecoder().decode(CreationRejection.self, from: data) {
                throw BackendError.message(ClientCreationMessage.failureDescription(code: failure.code))
            }
            throw BackendError.message(BackendClient.errorMessage(from: data) ?? L10n("创建会话失败，未自动重试。"))
        }
        return data
    }

    private struct CreatedWorkerSession: Decodable { let session: TaskSession }
    private struct CreatedChat: Decodable { let receipt: ClientCommandReceipt; let session: TaskSession? }
    private struct CreationRejection: Decodable { let code: String }
    private struct CreationError: Decodable, Error {
        let workerSessionId: String
        let creationState: String
        let startupOperationId: String?
        let code: String?
    }
}

/// Reuses the existing Backend event connection. Only a pending Task creation
/// subscribes, scoped to its exact Task ID, and cancels when the request settles.
@MainActor
enum UnifiedCreationProgressEvents {
    struct Update { let workerSessionID: String; let stage: UnifiedCreationStage }
    static let updates = PassthroughSubject<Update, Never>()
    static func publish(workerSessionID: String, action: String?) {
        let stage: UnifiedCreationStage
        switch action {
        case "startup-worktree_prepared": stage = .worktreePrepared
        case "startup-session_bound": stage = .sessionBound
        case "startup-provider_bound": stage = .providerBound
        default: return
        }
        updates.send(.init(workerSessionID: workerSessionID, stage: stage))
    }
}
