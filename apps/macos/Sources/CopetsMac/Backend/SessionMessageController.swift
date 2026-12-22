import CorptieClientSecurity
import CorptieClientCore
import Foundation

/// Submission feedback is immediate and memory-only; server echoes remain authoritative.
@MainActor
final class SessionMessageController {
    private let baseURL: URL
    private let messageSender: LoopbackMessageSender
    private let queueAPI: @MainActor () async throws -> ClientSessionAPI
    private let commands: SessionCommandController
    private let timelineLocalOverlay: SessionTimelineLocalOverlay
    private let currentSession: () -> TaskSession?
    private let currentDetail: () -> SessionTimelineSnapshot?
    private let activeSessions: () -> [TaskSession]
    private let cachedDetail: (String) -> SessionTimelineSnapshot?
    private let storeDetail: (SessionTimelineSnapshot, String) -> Void
    private let publishReplacement: (SessionReplacement) -> Void
    private let selectSession: (TaskSession) -> Void
    private let loadWorkspaceRecoveryStatus: (TaskSession) async -> Void
    private let currentError: () -> String?
    private let reportError: (String?) -> Void

    private var selectedSession: TaskSession? { currentSession() }
    private var selectedDetail: SessionTimelineSnapshot? { currentDetail() }
    private var sessions: [TaskSession] { activeSessions() }
    private var isSendingMessage: Bool {
        get { commands.isSendingMessage }
        set { commands.isSendingMessage = newValue }
    }
    private var sendStatusMessage: String? {
        get { commands.sendStatusMessage }
        set { commands.sendStatusMessage = newValue }
    }
    private var lastError: String? {
        get { currentError() }
        set { reportError(newValue) }
    }

    init(baseURL: URL, commands: SessionCommandController,
         timelineLocalOverlay: SessionTimelineLocalOverlay,
         currentSession: @escaping () -> TaskSession?,
         currentDetail: @escaping () -> SessionTimelineSnapshot?,
         activeSessions: @escaping () -> [TaskSession],
         cachedDetail: @escaping (String) -> SessionTimelineSnapshot?,
         storeDetail: @escaping (SessionTimelineSnapshot, String) -> Void,
         publishReplacement: @escaping (SessionReplacement) -> Void,
         selectSession: @escaping (TaskSession) -> Void,
         loadWorkspaceRecoveryStatus: @escaping (TaskSession) async -> Void,
         currentError: @escaping () -> String?,
         reportError: @escaping (String?) -> Void,
         messageSender: LoopbackMessageSender = MacCredentialServices.loopbackMessageSender,
         queueAPI: @escaping @MainActor () async throws -> ClientSessionAPI = {
             ClientSessionAPI(transport: try await DesktopSessionSync.authenticatedTransport())
         }) {
        self.baseURL = baseURL
        self.messageSender = messageSender
        self.queueAPI = queueAPI
        self.commands = commands
        self.timelineLocalOverlay = timelineLocalOverlay
        self.currentSession = currentSession
        self.currentDetail = currentDetail
        self.activeSessions = activeSessions
        self.cachedDetail = cachedDetail
        self.storeDetail = storeDetail
        self.publishReplacement = publishReplacement
        self.selectSession = selectSession
        self.loadWorkspaceRecoveryStatus = loadWorkspaceRecoveryStatus
        self.currentError = currentError
        self.reportError = reportError
    }

    @discardableResult
    func sendText(
        _ text: String,
        images: [ChatImageReference],
        localImages: [ComposerDraftImage] = [],
        localFiles: [ComposerDraftFile] = [],
        voices: [ClientVoiceClip] = [],
        onPersisted: @escaping @MainActor () -> Void = {},
        mentions: [ConversationMention] = [],
        to session: TaskSession,
        reloadDetail: Bool,
        isChoiceSelection: Bool,
        onSuccess: @escaping () -> Void,
        onFailure: @escaping () -> Void = {}
    ) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty || !images.isEmpty || !localImages.isEmpty || !localFiles.isEmpty || !voices.isEmpty else {
            return false
        }
        let latencyTrace = SessionMessageLatencyTrace(sessionId: session.id)
        let messageID = "message:\(UUID().uuidString)"
        let deliveryID = "delivery:\(UUID().uuidString)"
        latencyTrace.log(stage: "send_clicked")
        let isClearCommand = trimmed.lowercased() == "/clear"
        let resolvesCollaborationConfirmation = cachedDetail(session.id)?.items.contains(where: {
            $0.type == "collaborationConfirmation" && $0.collaborationConfirmationStatus == "pending"
        }) == true && voices.isEmpty && localFiles.isEmpty && Self.isCollaborationConfirmationReply(trimmed)
        let ordinaryMessage = !isClearCommand
            && !resolvesCollaborationConfirmation
        let queue = SessionTimelineRepository.shared.state(for: session.id).messageQueue
        let resumeGeneration = ordinaryMessage && !isChoiceSelection && !trimmed.hasPrefix("/")
            && !DesktopSessionSync.stopPending(in: session.id) ? queue.pausedGeneration : nil

        isSendingMessage = true
        commands.setSendFailure(nil, sessionID: session.id)
        sendStatusMessage = L10n("Sending...")

        // Capture viewport intent before the composer shrinks or the server
        // acknowledgement changes the row set. A later user scroll wins.
        if ordinaryMessage {
            NotificationCenter.default.post(name: .sessionTimelineSubmissionAccepted, object: session.id)
        }

        Task {
            defer { isSendingMessage = false }
            var stage = "读取本机附件"
            do {
                let outgoingImages = try await ComposerDraftImageStore.shared.outgoingImages(localImages)
                let outgoingFiles = try await ComposerDraftImageStore.shared.outgoingFiles(localFiles)
                stage = "提交消息"
                let requestStartedAtMs = SessionMessageLatencyTrace.nowMs
                latencyTrace.log(stage: "request_sent", requestStartedAtMs: requestStartedAtMs)
                let (data, response) = try await messageSender.submitMessage(baseURL: baseURL, sessionID: session.id,
                    logicalSessionID: try DesktopSessionSync.owner(of: session),
                    messageID: messageID, deliveryID: deliveryID, text: trimmed,
                    managedImages: images.map { ($0.managedPath, $0.originalPath) }, images: outgoingImages,
                    voices: voices, files: outgoingFiles, managedReferences: images,
                    mentions: try mentions.map { mention in
                        let target: String
                        if let scope = ClientWorkspaceScope.parse(session.id)?.scope {
                            target = try scope.resourceID(mention.targetId)
                        } else {
                            guard !ClientWorkspaceScope.isScoped(mention.targetId) else { throw ClientConnectionError.outsideEndpoint }
                            target = mention.targetId
                        }
                        return ClientDraftMention(targetType: mention.targetType.rawValue,
                            targetId: target, displayName: mention.displayName)
                    },
                    choice: isChoiceSelection, ordinary: ordinaryMessage,
                    freshlyAllocated: !DesktopSessionSync.stopPending(in: session.id),
                    trace: (latencyTrace.traceId, latencyTrace.clickedAtMs, requestStartedAtMs),
                    onPersisted: { await onPersisted() })
                latencyTrace.log(stage: "response_received", requestStartedAtMs: requestStartedAtMs)
                stage = "验证发送响应"
                guard let httpResponse = response as? HTTPURLResponse else {
                    throw URLError(.badServerResponse)
                }
                let decoded = try? JSONDecoder().decode(SendMessageResponse.self, from: data)
                guard (200..<300).contains(httpResponse.statusCode) else {
                    let message = [decoded?.message ?? decoded?.error, decoded?.hint].compactMap { $0 }.joined(separator: "\n")
                    let code = decoded?.code ?? ""
                    guard !code.isEmpty || !message.isEmpty else { throw ClientConnectionError.httpStatus(httpResponse.statusCode) }
                    throw ClientServiceFailure(statusCode: httpResponse.statusCode, code: code, message: message)
                }

                // Admission can leave the message queued. Only the Session
                // projection may insert it after dispatch has started.
                onSuccess()
                // A local outbox save is not admission. Only a real user message
                // receipt can resume the pause observed before submission.
                if let resumeGeneration, decoded?.messageId?.hasPrefix("client:") == true,
                   !DesktopSessionSync.stopPending(in: session.id) {
                    if ClientWorkspaceScope.isScoped(session.id) {
                        try? await queue.resume(generation: resumeGeneration) {
                            ClientSessionAPI(transport: try DesktopSessionSync.workspace(session.id).transport)
                        }
                    } else { try? await queue.resume(generation: resumeGeneration, api: queueAPI) }
                }
                if decoded?.mode == "session-command" {
                    sendStatusMessage = decoded?.warning
                } else if decoded?.cleared == true {
                    sendStatusMessage = L10n("Conversation cleared")
                    if let replacement = decoded?.session,
                       replacement.id != session.id {
                        publishReplacement(SessionReplacement(
                            previousSessionId: session.id,
                            session: replacement
                        ))
                    }
                    if let replacement = decoded?.session,
                       replacement.id != session.id {
                        selectSession(sessions.first(where: { $0.id == replacement.id }) ?? replacement)
                    }
                    return
                } else if decoded?.mode == "collaboration-confirmation" {
                    sendStatusMessage = L10n("Collaboration confirmation resolved")
                } else if decoded?.queued == true {
                    let position = decoded?.queuePosition.map { " #\($0)" } ?? ""
                    sendStatusMessage = L10nFormat("Queued%@", position)
                } else if decoded?.visibleInCodexDesktop == false {
                    sendStatusMessage = decoded?.warning ?? "Sent to background Codex; Desktop may not refresh."
                } else {
                    sendStatusMessage = L10n("Sent to Codex")
                }
            } catch {
                ClientFailureDiagnostics.log(error, operation: "SessionMessageController.sendText", sessionID: session.id)
                if ordinaryMessage,
                   let failure = try? await messageSender.failedSubmission(baseURL: baseURL, sessionID: session.id, messageID: messageID) {
                    storeDetail(timelineLocalOverlay.acknowledge(failure.text, images: images, localImages: localImages,
                        messageID: messageID, deliveryID: deliveryID, to: session, residentDetail: cachedDetail(session.id),
                        now: failure.createdAt, failed: true, outcomeUnknown: failure.outcomeUnknown,
                        failureReason: failure.failureReason), session.id)
                    recordFailure(failure.failureReason, session: session, messageID: messageID,
                                  createdAt: failure.createdAt, outcomeUnknown: failure.outcomeUnknown)
                    sendStatusMessage = nil
                    onFailure()
                    return
                }
                let diagnostic = MessageDeliveryFailure(error, stage: stage, requestID: latencyTrace.traceId).detail
                lastError = diagnostic
                sendStatusMessage = L10nFormat("Send failed: %@", diagnostic)
                latencyTrace.log(stage: "send_failed")
                recordFailure(diagnostic, session: session, messageID: messageID)
                commands.reconcileSendFailure(sessionID: session.id, items: cachedDetail(session.id)?.items ?? [])
                onFailure()
                if !ClientWorkspaceScope.isScoped(session.id), selectedSession?.id == session.id {
                    await loadWorkspaceRecoveryStatus(session)
                }
            }
        }
        return true
    }

    func recordFailure(_ reason: String, session: TaskSession, messageID: String? = nil,
                       createdAt: String? = nil, outcomeUnknown: Bool = false) {
        commands.setSendFailure(reason, sessionID: session.id, messageID: messageID)
        storeDetail(timelineLocalOverlay.recordFailure(reason, for: session, detail: cachedDetail(session.id),
            messageID: messageID, createdAt: createdAt, outcomeUnknown: outcomeUnknown), session.id)
    }

    func restoreFailedMessages(for session: TaskSession) async {
        do {
            let failed = try await messageSender.failedSubmissions(baseURL: baseURL, sessionID: session.id)
            guard !Task.isCancelled else { return }
            for message in failed {
                guard !Task.isCancelled else { return }
                var reason = message.failureReason
                var unconfirmed = message.outcomeUnknown
                if unconfirmed {
                    do {
                        if try await messageSender.confirmedAfterRestart(baseURL: baseURL, sessionID: session.id,
                                                                        messageID: message.messageID) {
                            commands.clearSendFailure(sessionID: session.id, messageID: message.messageID)
                            if let detail = timelineLocalOverlay.removeSubmission(messageID: message.messageID,
                                sessionID: session.id, from: cachedDetail(session.id)) {
                                storeDetail(detail, session.id)
                            }
                            continue
                        }
                    } catch LoopbackSubmissionError.rejected(let code) {
                        unconfirmed = false
                        reason = "后端回执显示发送被拒绝（\(code)）。\nID \(message.messageID)"
                    } catch {
                        ClientFailureDiagnostics.log(error, operation: "restoreFailedMessages.receipt", sessionID: session.id)
                        if let failure = error as? ClientServiceFailure, failure.code == "COMMAND_NOT_FOUND" {
                            reason += "\n未查到这条请求的回执，无法确认是否送达（COMMAND_NOT_FOUND）。"
                        } else {
                            reason += "\n" + MessageDeliveryFailure(error, stage: "核对发送回执").detail
                        }
                    }
                }
                guard !Task.isCancelled else { return }
                let detail = timelineLocalOverlay.acknowledge(message.text, messageID: message.messageID,
                    deliveryID: message.messageID, to: session, residentDetail: cachedDetail(session.id),
                    now: message.createdAt, failed: true, outcomeUnknown: unconfirmed, failureReason: reason)
                storeDetail(timelineLocalOverlay.recordFailure(reason, for: session, detail: detail,
                    messageID: message.messageID, createdAt: message.createdAt, outcomeUnknown: unconfirmed), session.id)
            }
        } catch { ClientFailureDiagnostics.log(error, operation: "restoreFailedMessages", sessionID: session.id) }
    }

    func resend(sessionID: String, messageID: String) async {
        do {
            _ = try await messageSender.resend(baseURL: baseURL, sessionID: sessionID, messageID: messageID)
            commands.clearSendFailure(sessionID: sessionID, messageID: messageID)
            if let detail = timelineLocalOverlay.removeSubmission(messageID: messageID, sessionID: sessionID,
                from: cachedDetail(sessionID)) { storeDetail(detail, sessionID) }
        } catch {
            ClientFailureDiagnostics.log(error, operation: "resend", sessionID: sessionID)
            if let session = activeSessions().first(where: { $0.id == sessionID }) {
                let failure = try? await messageSender.failedSubmission(baseURL: baseURL, sessionID: sessionID, messageID: messageID)
                let reason = failure?.failureReason ?? MessageDeliveryFailure(error, stage: "重试发送", requestID: messageID).detail
                recordFailure(reason, session: session, messageID: messageID,
                              outcomeUnknown: failure?.outcomeUnknown ?? false)
            }
            lastError = error.localizedDescription
        }
    }

    private static func isCollaborationConfirmationReply(_ text: String) -> Bool {
        let normalized = text.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return ["确认", "确认发送", "发送", "同意", "yes", "y", "confirm", "approve",
                "取消", "拒绝", "不发送", "否", "no", "n", "reject", "cancel"].contains(normalized)
    }
}
