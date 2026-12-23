import Foundation
import Combine
import CorptieClientCore
import CorptieClientSecurity

/// Frozen intent, independent of selection or subsequent editor changes. These
/// identities are reused by the existing backend creation and delivery journals.
struct UnifiedCreationSubmission {
    let requestID: String
    let messageID: String
    let deliveryID: String
    let text: String
    let imageURLs: [URL]
    let projectID: String?
    let parentWorkerSessionID: String?
    let roleID: String
    let providerID: String
    let modelID: String
    let permission: ComposerPermissionChoice?
    let serviceTier: String
    let supportsServiceTier: Bool
    var reasoningLevel: String? = nil
    /// Freeze one worker identity for create, progress, retry and discard.
    var workerSessionID: String { "session:\(requestID)" }
    var files: [ComposerDraftFile] = []
    var displayText: String { ([text] + files.map { "📎 " + $0.fileName }).filter { !$0.isEmpty }.joined(separator: "\n") }
    var initialTitle: String { projectID == nil ? "新对话" : "新任务_\(requestID.prefix(6))" }
}

enum UnifiedCreationStage: String {
    case idle, creatingTask, creatingChat, worktreePrepared, sessionBound, providerBound, reasoning, serviceTier, images, sending, completed

    var title: String {
        switch self {
        case .idle: "准备发送"
        case .creatingTask: "正在创建任务并准备工作区和执行引擎…"
        case .creatingChat: "正在创建会话并准备执行引擎…"
        case .worktreePrepared: "工作区已就绪，正在创建会话…"
        case .sessionBound: "会话已创建，正在绑定执行引擎…"
        case .providerBound: "正在启用执行引擎…"
        case .reasoning: "正在应用推理强度…"
        case .serviceTier: "正在应用运行模式…"
        case .images: "正在添加图片…"
        case .sending: "正在确认首条消息…"
        case .completed: "消息已接收"
        }
    }
}

@MainActor
protocol UnifiedCreationServing {
    var sendsLocalImages: Bool { get }
    func create(_ input: UnifiedCreationSubmission, progress: @escaping (UnifiedCreationStage) -> Void) async throws -> TaskSession
    func configure(_ session: TaskSession, setting: ClientHostSessionSetting) async throws -> TaskSession
    func importImage(_ url: URL, session: TaskSession) async throws -> ChatImageReference
    func send(_ input: UnifiedCreationSubmission, session: TaskSession, images: [ChatImageReference]) async throws
}

extension UnifiedCreationServing { var sendsLocalImages: Bool { false } }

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
        guard !busy, !discardPending, stage != .completed else { return }
        if submission == nil { submission = input }
        if creationService == nil { creationService = service }
        guard let submission, let service = creationService else { return }
        submissionStarted = true
        busy = true
        error = nil
        failedCreation = nil
        stage = createdSession == nil ? (submission.projectID == nil ? .creatingChat : .creatingTask) : stage
        operationTask = Task { @MainActor in
            defer { busy = false; operationTask = nil }
            // Give the committed presentation a chance to mount before starting
            // even the local request preparation. No synchronous file reads.
            await Task.yield()
            do {
                var session: TaskSession
                if let createdSession { session = createdSession }
                else {
                    session = try await service.create(submission) { self.stage = $0 }
                    createdSession = session
                }
                if !reasoningApplied, let level = submission.reasoningLevel, session.external?.currentReasoningLevel != level {
                    stage = .reasoning
                    guard session.canSwitchReasoningNow else {
                        throw BackendError.message(L10n("Reasoning switching is not available for this session."))
                    }
                    session = try await service.configure(session, setting: .reasoning(level))
                    createdSession = session
                    guard session.external?.currentReasoningLevel == level else {
                        throw BackendError.message(L10n("The reasoning response did not match the current session."))
                    }
                    reasoningApplied = true
                }
                if !serviceTierApplied {
                    if submission.supportsServiceTier, session.external?.currentServiceTier != submission.serviceTier {
                        stage = .serviceTier
                        session = try await service.configure(session, setting: .serviceTier(submission.serviceTier))
                        createdSession = session
                        guard session.external?.currentServiceTier == submission.serviceTier else {
                            throw BackendError.message(L10n("Session configuration mismatch."))
                        }
                    }
                    serviceTierApplied = true
                }
                configurationApplied = true
                while !service.sendsLocalImages && importedImages.count < submission.imageURLs.count {
                    stage = .images
                    importedImages.append(try await service.importImage(submission.imageURLs[importedImages.count], session: session))
                }
                stage = .sending
                try await service.send(submission, session: session, images: importedImages)
                stage = .completed
                onDelivery?(session)
                onDelivery = nil
                for image in localDraftImages { try? await ComposerDraftImageStore.shared.remove(image) }
                for file in submission.files { try? await ComposerDraftImageStore.shared.remove(file) }
                editor.draft.files = []
                localDraftImages = []
            } catch {
                // Keep the real stage, frozen intent, completed preparation and
                // all identities. An uncertain receipt must never start a new operation.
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
                } else if ClientWorkspaceScope.isScoped(submission.projectID), let issue = ProjectAccessIssue(error) {
                    self.error = issue.message
                } else {
                    let context: String? = switch stage {
                    case .reasoning: L10n("会话已创建，未能设置推理强度。")
                    case .serviceTier: L10n("会话已创建，未能设置运行模式。")
                    case .images: L10n("会话已创建，未能添加图片。")
                    case .sending: L10n("会话已创建，首条消息尚未确认。")
                    default: nil
                    }
                    self.error = [error.localizedDescription, context].compactMap { $0 }.joined(separator: "\n")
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

    private func restoreUnsentDraft(_ submission: UnifiedCreationSubmission) {
        // The first message never left this editor. Keep its images and any
        // follow-up text, but never submit with the discarded operation's IDs.
        let followup = followupEditor.draft.text
        prompt = [submission.text, followup].filter { !$0.isEmpty }.joined(separator: "\n\n")
        followupEditor.draft.updateFromEditor("")
        self.submission = nil
        creationService = nil
        onDelivery = nil
        self.failedCreation = nil
        discardPending = false
        error = nil
        requestID = UUID().uuidString.lowercased()
        messageID = "message:\(UUID().uuidString.lowercased())"
        deliveryID = "delivery:\(UUID().uuidString.lowercased())"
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

    /// The window's task center owns recovery once the editor is reused for a different request.
    func moveToBackground(center: BackgroundTaskCenter, drafts: ComposerDraftRepository,
                          preferences: OperationNotificationPreferences = OperationNotificationManager.shared.preferences) {
        isPresented = false
        if stage == .completed, let createdSession {
            preserveFollowup(for: createdSession, in: drafts)
            return
        }
        guard let submission, let service = creationService else { return }
        let title = L10n(submission.projectID == nil ? "New Chat" : "New Task") + " · \(submission.requestID.prefix(6))"
        onDelivery = { [weak self] session in
            self?.preserveFollowup(for: session, in: drafts)
        }
        var isRetry = false
        center.start(id: "creation:\(submission.requestID)", title: title) { [self] in
            // First observe the original attempt, even if it already failed.
            // Only the notification's explicit retry may resume the frozen submission.
            if isRetry { start(submission, service: service) }
            isRetry = true
            await operationTask?.value
            if self.submission == nil { return .silentSuccess }
            guard stage == .completed else {
                let fallback = L10n("操作未确认，请重试原操作。")
                return .failure(preferences.hideDetails ? fallback : (error ?? fallback))
            }
            guard preferences.enabled, preferences.success else { return .silentSuccess }
            return .success(L10n("消息已接收"))
        }
    }
}

@MainActor
final class UnifiedCreationService: UnifiedCreationServing {
    let sendsLocalImages = true
    let backend: BackendClient
    let urlSession: URLSession
    private var desktopCreations: ClientDesktopCreationAPI {
        get throws {
            try ClientDesktopCreationAPI(transport: BackendTransport(endpoint: BackendEndpoint(backend.baseURL),
                configuration: urlSession.configuration))
        }
    }
    private var taskCreationAttempted = false
    private var recoveryOperationID: String?
    private var recoveryLogicalSessionID: String?

    init(backend: BackendClient, urlSession: URLSession = .shared) {
        self.backend = backend
        self.urlSession = urlSession
    }

    func create(_ input: UnifiedCreationSubmission, progress: @escaping (UnifiedCreationStage) -> Void) async throws -> TaskSession {
        let data: Data
        if let projectID = input.projectID {
            if ClientWorkspaceScope.isScoped(projectID) {
                return try await createWorkspaceTask(input, projectID: projectID)
            }
            let observation = UnifiedCreationProgressEvents.updates
                .filter { $0.workerSessionID == input.workerSessionID }
                .sink { progress($0.stage) }
            defer { observation.cancel() }
            if taskCreationAttempted { try await recoverTaskIfSafe(input) }
            taskCreationAttempted = true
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
            do {
                data = try await post("desktop/worker-sessions/create", fields: inputBody.directUserRequest,
                    headers: ["X-Corptie-Operation-Id": inputBody.requestId])
            } catch let failure as CreationError {
                guard failure.workerSessionId == inputBody.requestId, failure.creationState == "failed" else {
                    throw BackendError.message(L10n("创建结果未确认，重试将查询原操作，不会重新创建。"))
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
            backend.acceptCreatedSession(result.session, selectImmediately: false)
            return result.session
        }
        let chat = ClientChatCreation(requestId: input.requestID, title: input.initialTitle, roleId: input.roleID,
                                      providerId: input.providerID, model: input.modelID.isEmpty ? nil : input.modelID,
                                      permissions: input.permission)
        data = try await post("desktop/chats/create", fields: chat, headers: ["Accept": ClientCreationReceipt.accept])
        let result = try JSONDecoder().decode(CreatedChat.self, from: data)
        guard result.receipt.status == "completed", let session = result.session else {
            if let code = result.receipt.errorCode { throw BackendError.message(TaskCreationFailure.detail(code)) }
            throw BackendError.message(L10n("创建结果未确认，重试将查询原操作，不会重新创建。"))
        }
        backend.acceptCreatedSession(session, selectImmediately: false)
        return session
    }

    private func createWorkspaceTask(_ input: UnifiedCreationSubmission, projectID: String) async throws -> TaskSession {
        let directory = backend.appState.deviceProjects
        guard let target = directory.target(projectID), let scope = target.transport.workspaceScope else {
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
        let receipt = try await api.createProjectWorkerSession(body)
        guard let result = receipt.completedWorkerSession(in: target.id) else {
            throw BackendError.message(receipt.errorCode ?? L10n("创建结果未确认，重试将查询原操作，不会重新创建。"))
        }
        let owner = try ClientSessionOwnershipContract.requireLogicalID(result.logicalSessionId)
        var session = TaskSession.workspace(scope, owner: owner, project: result.projectId,
            title: body.title, role: body.mainRoleId, updated: receipt.updatedAt, status: "complete",
            parent: body.parentWorkerSessionId)
        session.sortAt = receipt.updatedAt
        guard directory.target(projectID)?.transport === target.transport else { throw ClientConnectionError.invalidCredential }
        directory.accept(session)
        let capabilities = try await api.capabilities(sessionId: owner, includeWorkspace: true)
        guard capabilities.logicalSessionId.map({ $0 == owner }) ?? (capabilities.sessionId == owner || capabilities.sessionId == result.sessionId),
              directory.target(projectID)?.transport === target.transport else { throw ClientConnectionError.invalidResponse }
        session.applyWorkspaceCapabilities(capabilities, provider: body.providerId)
        directory.accept(session)
        return session
    }

    func configure(_ session: TaskSession, setting: ClientHostSessionSetting) async throws -> TaskSession {
        try await backend.configureComposer(session: session, setting: setting)
    }

    func importImage(_ url: URL, session: TaskSession) async throws -> ChatImageReference {
        try await backend.importChatImage(at: url, to: session, preserveOriginal: false)
    }

    func send(_ input: UnifiedCreationSubmission, session: TaskSession, images: [ChatImageReference]) async throws {
        let urls = input.imageURLs
        let files = try await ComposerDraftImageStore.shared.outgoingFiles(input.files)
        let localImages = try await Task.detached {
            try urls.map { url -> ClientDraftImage in
                let data = try Data(contentsOf: url)
                guard !data.isEmpty, data.count <= ComposerImagePasteboard.maximumBytes else { throw CocoaError(.fileReadTooLarge) }
                return ClientDraftImage(fileName: url.lastPathComponent, data: data)
            }
        }.value
        do {
            let (data, response) = try await MacCredentialServices.loopbackMessageSender.sendInitialMessage(
                baseURL: backend.baseURL, sessionID: session.id,
                logicalSessionID: try DesktopSessionSync.owner(of: session), messageID: input.messageID,
                deliveryID: input.deliveryID, text: input.text, managedPaths: images.map(\.managedPath),
                images: localImages, files: files, managedReferences: images)
            guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
                throw BackendError.message(BackendClient.errorMessage(from: data) ?? L10n("发送失败，草稿已保留。"))
            }
        } catch LoopbackSubmissionError.awaitingConfirmation {
            // Session creation is complete; the durable outbox owns delivery.
        }
    }

    private func post<Body: Encodable>(_ path: String, fields: Body, headers: [String: String] = [:]) async throws -> Data {
        try await request(path, fields: JSONEncoder().encode(fields), headers: headers)
    }

    /// Only an explicit retry enters recovery. Reuse the existing compensation
    /// and exact-operation gate; a lost recovery response retains its identity.
    private func recoverTaskIfSafe(_ input: UnifiedCreationSubmission) async throws {
        guard let projectID = input.projectID else { throw ClientConnectionError.invalidResponse }
        let id = input.workerSessionID
        let api = try desktopCreations
        if recoveryOperationID == nil {
            // Before persistence there may be no receipt. Only the original
            // idempotent create is allowed to resolve an unknown result.
            if let state = try? await api.status(operationId: id, projectId: projectID) {
                // No reservation exists before startup. An explicit background
                // retry can submit the same creation ID again.
                if !state.canRetry && state.allowsDiscard {
                    throw TaskCreationFailure(receipt: state)
                }
                guard state.canRetry else { return }
                recoveryLogicalSessionID = try state.logicalSessionId.map { try ClientSessionOwnershipContract.requireLogicalID($0) }
                recoveryOperationID = state.startupOperationId
            }
        }
        guard let operationID = recoveryOperationID else { return }
        let state: ClientDesktopCreation
        if let owner = recoveryLogicalSessionID {
            let data = try await post("sessions/\(owner)/startup-recovery", fields: ["startupOperationId": operationID])
            state = try JSONDecoder().decode(ClientDesktopCreation.self, from: data)
            guard state.workerSessionId == id, state.projectId == projectID,
                  state.logicalSessionId == nil || state.logicalSessionId == id else {
                throw ClientConnectionError.invalidResponse
            }
        } else {
            state = try await api.status(operationId: id, projectId: projectID, retrying: operationID)
        }
        if state.status == "ready" {
            recoveryOperationID = nil
            return // Read the committed Session through the original creation receipt.
        }
        // A confirmed failure may be retried by a later click. Pending or lost
        // responses must continue to refer to this same recovery attempt.
        if state.status == "failed" {
            recoveryOperationID = nil
            if state.workerSessionId == id { throw TaskCreationFailure(receipt: state) }
        }
        throw BackendError.message(state.error?.code ?? L10n("创建结果未确认，重试将查询原操作，不会重新创建。"))
    }

    private func request(_ path: String, fields: Data?, headers: [String: String]) async throws -> Data {
        var request = URLRequest(url: backend.baseURL.appending(path: path))
        request.httpMethod = fields == nil ? "GET" : "POST"
        request.timeoutInterval = 300
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        for (key, value) in headers { request.setValue(value, forHTTPHeaderField: key) }
        request.httpBody = fields
        let (data, response) = try await urlSession.data(for: request)
        guard let status = (response as? HTTPURLResponse)?.statusCode, (200..<300).contains(status) else {
            if path == "desktop/worker-sessions/create", let failure = try? JSONDecoder().decode(CreationError.self, from: data) {
                throw failure
            }
            let failure = BackendClient.errorCodeAndMessage(from: data)
            let reason = failure.message ?? L10n("操作未确认，请重试原操作。")
            throw BackendError.message([reason, failure.code].compactMap { $0 }.joined(separator: "\n"))
        }
        return data
    }

    private struct CreatedWorkerSession: Decodable { let session: TaskSession }
    private struct CreatedChat: Decodable { let receipt: ClientCommandReceipt; let session: TaskSession? }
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
