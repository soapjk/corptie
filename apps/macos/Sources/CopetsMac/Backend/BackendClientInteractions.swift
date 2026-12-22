import CorptieConversation
import CorptieClientCore
import Foundation

extension BackendClient {
    private func sessionAPI(_ id: String) async throws -> (api: ClientSessionAPI, owner: String) {
        if ClientWorkspaceScope.isScoped(id) {
            let route = try DesktopSessionSync.workspace(id)
            return (ClientSessionAPI(transport: route.transport), route.owner)
        }
        return (ClientSessionAPI(transport: try await DesktopSessionSync.authenticatedTransport()), id)
    }

    static let quickMessageCache = ClientQuickMessageCache(defaults: CorptieAppEnvironment.userDefaults)

    func cancelQueuedMessage(sessionID: String, taskID: String) async throws {
        let route = try await sessionAPI(sessionID)
        try await route.api.cancelQueuedMessage(sessionId: route.owner, operationId: taskID)
    }

    func endReceiptWait(sessionID: String, taskID: String) async throws {
        let route = try await sessionAPI(sessionID)
        try await route.api.cancelQueuedMessage(sessionId: route.owner, operationId: taskID, endReceiptWait: true)
    }

    func withdrawMessage(sessionID: String, messageID: String) async throws {
        guard !ClientWorkspaceScope.isScoped(sessionID) else {
            throw ClientServiceFailure(statusCode: 409, code: "CAPABILITY_UNSUPPORTED")
        }
        var request = URLRequest(url: baseURL.appendingPathComponent("sessions")
            .appendingPathComponent(sessionID).appendingPathComponent("messages")
            .appendingPathComponent(messageID).appendingPathComponent("withdraw"))
        request.httpMethod = "POST"
        let (data, response) = try await URLSession.shared.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else {
            throw BackendError.message(Self.errorMessage(from: data) ?? "撤回失败，消息可能已经开始处理。")
        }
    }
    func deleteUnreceivedMessage(sessionID: String, messageID: String) async throws {
        let route = try await sessionAPI(sessionID)
        try await route.api.deleteUnreceivedMessage(sessionId: route.owner, messageId: messageID)
    }

    func quickMessages(for sessionID: String) async throws -> ClientQuickMessageRecommendations {
        let route = try await sessionAPI(sessionID)
        return try await route.api.quickMessages(sessionId: route.owner)
    }
    func sendMessage(
        _ text: String,
        images: [ChatImageReference] = [],
        onSuccess: @escaping () -> Void = {},
        onFailure: @escaping () -> Void = {}
    ) -> Bool {
        if !selectedCanSendNow {
            sendStatusMessage = selectedNotReadyReason?.message
                ?? selectedSession?.actions?.send.reason
                ?? "This Session is not ready to accept messages."
            if let session = selectedSession {
                messageController.recordFailure(sendStatusMessage ?? "SESSION_NOT_READY", session: session)
            }
            return false
        }

        guard let selectedSession, selectedSession.external?.threadId != nil
                || ClientWorkspaceScope.isScoped(selectedSession.id) else {
            lastError = L10n("This task does not expose a Codex thread id.")
            sendStatusMessage = lastError
            if let session = selectedSession, let lastError { messageController.recordFailure(lastError, session: session) }
            return false
        }

        return sendText(
            text,
            images: images,
            to: selectedSession,
            reloadDetail: true,
            isChoiceSelection: false,
            onSuccess: onSuccess,
            onFailure: onFailure
        )
    }

    func importChatImage(
        at fileURL: URL,
        to session: TaskSession,
        preserveOriginal: Bool
    ) async throws -> ChatImageReference {
        do {
            return try await ClientLocalImageAPI(baseURL: baseURL).importFile(
                fileURL, sessionID: ClientSessionOwnershipContract.requireLogicalID(session.logicalSessionId ?? session.external?.logicalSessionId), preserveOriginal: preserveOriginal)
        } catch let failure as ClientServiceFailure {
            throw ChatImageImportFailure(statusCode: failure.statusCode, code: failure.code)
        } catch ClientConnectionError.httpStatus(let status) {
            throw ChatImageImportFailure(statusCode: status, code: nil)
        }
    }

    func reportConversationFailure(_ reason: String, sessionID: String) {
        guard let session = appState.session(sessionID) ?? archivedSessions.first(where: { $0.id == sessionID }) else { return }
        messageController.recordFailure(reason, session: session)
    }

    func removeUnsentChatImage(_ image: ChatImageReference, from session: TaskSession) async {
        try? await ClientLocalImageAPI(baseURL: baseURL).removeUnsent(sessionID: ClientSessionOwnershipContract.requireLogicalID(session.logicalSessionId ?? session.external?.logicalSessionId), managedPath: image.managedPath)
    }

    func chatImageURL(sessionID: String, managedPath: String) -> URL? {
        return try? ClientLocalImageAPI(baseURL: baseURL).resourceURL(sessionID: sessionID, managedPath: managedPath)
    }

    func respondToCollaborationConfirmation(confirmationId: String, approve: Bool, in session: TaskSession? = nil) {
        if let target = session ?? selectedSession, ClientWorkspaceScope.isScoped(target.id) {
            Task {
                do {
                    let route = try DesktopSessionSync.workspace(target.id)
                    _ = try await ClientSessionAPI(transport: route.transport).respondToCollaborationConfirmation(
                        sessionId: route.owner, itemId: confirmationId, approve: approve)
                } catch { reportConversationFailure(error.localizedDescription, sessionID: target.id) }
            }
            return
        }
        collaborationConfirmationController.respondToCollaborationConfirmation(
            confirmationId: confirmationId, approve: approve, in: session
        )
    }

    @discardableResult
    nonisolated static func requestCollaborationConfirmationResolution(
        at baseURL: URL,
        confirmationId: String,
        approve: Bool,
        urlSession: URLSession = .shared
    ) async throws -> String {
        try await CollaborationConfirmationController.requestCollaborationConfirmationResolution(
            at: baseURL, confirmationId: confirmationId, approve: approve, urlSession: urlSession
        )
    }
    @discardableResult
    func sendMessage(
        _ text: String,
        to session: TaskSession,
        images: [ChatImageReference] = [],
        mentions: [ConversationMention] = [],
        isChoiceSelection: Bool = false,
        onSuccess: @escaping () -> Void = {},
        onFailure: @escaping () -> Void = {}
    ) -> Bool {
        sendText(
            text,
            images: images,
            mentions: mentions,
            to: session,
            reloadDetail: selectedSession?.id == session.id,
            isChoiceSelection: isChoiceSelection,
            onSuccess: onSuccess,
            onFailure: onFailure
        )
    }

    /// Local draft files become durable outbox bytes before the editor clears.
    @discardableResult
    func sendMessage(_ text: String, to session: TaskSession, draftImages: [ComposerDraftImage],
                     draftFiles: [ComposerDraftFile] = [],
                     voices: [ClientVoiceClip] = [], mentions: [ConversationMention] = [], onPersisted: @escaping @MainActor () -> Void = {},
                     onSuccess: @escaping () -> Void = {}, onFailure: @escaping () -> Void = {}) -> Bool {
        messageController.sendText(text, images: draftImages.compactMap(\.server),
            localImages: draftImages.filter { $0.local != nil }, localFiles: draftFiles, voices: voices, onPersisted: onPersisted,
            mentions: mentions, to: session, reloadDetail: selectedSession?.id == session.id,
            isChoiceSelection: false, onSuccess: onSuccess, onFailure: onFailure)
    }

    func reviewTurnChanges(sessionId: String, turnId: String) async -> Result<String, Error> {
        await performTurnChangesAction("review", sessionId: sessionId, turnId: turnId)
    }

    func undoTurnChanges(sessionId: String, turnId: String) async -> Result<String, Error> {
        await performTurnChangesAction("undo", sessionId: sessionId, turnId: turnId)
    }

    private func performTurnChangesAction(_ action: String, sessionId: String, turnId: String) async -> Result<String, Error> {
        do {
            guard !ClientWorkspaceScope.isScoped(sessionId) else {
                throw ClientServiceFailure(statusCode: 409, code: "CAPABILITY_UNSUPPORTED")
            }
            var request = URLRequest(url: baseURL.appending(path: "sessions/\(sessionId)/turns/\(turnId)/changes/\(action)"))
            request.httpMethod = "POST"
            let (data, response) = try await URLSession.shared.data(for: request)
            guard let httpResponse = response as? HTTPURLResponse else {
                throw URLError(.badServerResponse)
            }
            guard (200..<300).contains(httpResponse.statusCode) else {
                let payload = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
                throw BackendError.message(payload?["error"] as? String ?? "The code diff action failed.")
            }
            let payload = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
            return .success(payload?["tool"] as? String ?? action)
        } catch {
            return .failure(error)
        }
    }

    @discardableResult
    func sendText(
        _ text: String, images: [ChatImageReference],
        mentions: [ConversationMention] = [], to session: TaskSession,
        reloadDetail: Bool, isChoiceSelection: Bool,
        onSuccess: @escaping () -> Void, onFailure: @escaping () -> Void = {}
    ) -> Bool {
        messageController.sendText(
            text, images: images, mentions: mentions, to: session,
            reloadDetail: reloadDetail, isChoiceSelection: isChoiceSelection,
            onSuccess: onSuccess, onFailure: onFailure
        )
    }

    func publishSessionReplacement(_ replacement: SessionReplacement) {
        appState.acceptSessionReplacement(
            previousSessionID: replacement.previousSessionId,
            session: replacement.session
        )
        sessionReplacements.send(replacement)
    }
}

/// Do not echo server-supplied filesystem paths or collapse attachment failures into network errors.
private struct ChatImageImportFailure: LocalizedError {
    let statusCode: Int
    let code: String?
    private let message: String

    @MainActor init(statusCode: Int, code: String?) {
        self.statusCode = statusCode
        self.code = code
        message = Self.localizedMessage(statusCode: statusCode, code: code)
    }

    var errorDescription: String? { message }

    @MainActor private static func localizedMessage(statusCode: Int, code: String?) -> String {
        switch code {
        case "CHAT_IMAGE_ACCESS_DENIED":
            return L10n("图片导入失败：系统拒绝访问图片文件。请尝试复制图片内容后重新粘贴。")
        case "CHAT_IMAGE_SOURCE_MISSING", "CHAT_IMAGE_MISSING":
            return L10n("图片文件已不可用，请重新复制或选择图片。")
        case "CHAT_IMAGE_SIZE_INVALID":
            return L10n("图片超过附件大小限制，未添加。")
        case "CHAT_IMAGE_FORMAT_UNSUPPORTED":
            return L10n("图片格式不受支持，请使用 PNG、JPEG、GIF、WebP 或 HEIC 图片。")
        case "CHAT_IMAGE_PATH_INVALID", "CHAT_IMAGE_NOT_FILE":
            return L10n("无法读取这份图片，请重新复制图片内容后重试。")
        case "SESSION_NOT_FOUND":
            return L10n("当前会话已不可用，图片未添加。")
        default:
            return String(format: L10n("图片导入失败（HTTP %d），请稍后重试。"), statusCode)
        }
    }
}
