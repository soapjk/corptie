import Foundation
import CorptieClientCore
import CorptieClientSecurity
import CorptieConversation
import OSLog
#if canImport(UIKit)
import UIKit
#endif

/// One application-owned sender, independent of navigation and model execution.
/// All retries use the same immutable message identity/content. No ordinary
/// command, approval, stop or scheduled operation passes through this sender.
extension PadWorkspace {
    private struct StopDeferred: Error {}
    private static let deliveryLog = Logger(subsystem: "com.corptie.mobile", category: "MessageDelivery")

    func deliveryKey(_ connection: PadConnection) -> String {
        "\(connection.serverID)|\(connection.deviceID ?? "")|\(connection.connected)|\(connection.networkAvailable)|\(connection.recoveryBlockedMessage ?? "")|\(connection.recoveryRevision)|\(deliveryRevision)"
    }

    func scheduleMessageDelivery(_ connection: PadConnection) {
        messageDeliveryLifetime.schedule(key: deliveryKey(connection)) { [weak self, weak connection] in
            guard let self, let connection else { return }
            await self.runMessageDelivery(connection)
        }
    }

    func messageDeliverySceneChanged(active: Bool, connection: PadConnection) {
        messageDeliveryLifetime.setActive(active)
        if active { scheduleMessageDelivery(connection) }
    }

    @discardableResult
    func enqueueReliableMessage(_ connection: PadConnection, sessionID: String, displaySessionID: String,
                                text: String, images: [ClientDraftImage], mentions: [ClientDraftMention],
                                clearsDraft: Bool, voiceDraft: ComposerVoiceDraft? = nil, resumeQueueGeneration: Int? = nil,
                                backgroundCreation: Bool = false) async -> Bool {
        guard backgroundCreation || !outboxSaving, let deviceID = connection.deviceID, !connection.serverID.isEmpty else {
            if !backgroundCreation { status = "尚未建立可信连接，消息仍保留在草稿中。" }
            return false
        }
        // Protect persistence as well as the network attempt before the first
        // suspension point. The sender takes its own lease before this ends.
        let lease = messageDeliveryLifetime.acquire()
        defer { messageDeliveryLifetime.release(lease) }
        // The outbox actor serializes writes. Only the visible composer owns its submit lock.
        if !backgroundCreation { outboxSaving = true }
        defer { if !backgroundCreation { outboxSaving = false } }
        let submittedVoices = voiceDraft?.entries ?? []
        var message = ReliableOutgoingMessage(serverID: connection.serverID, deviceID: deviceID,
            sessionID: sessionID, displaySessionID: displaySessionID, text: text, images: images, voices: submittedVoices.map(\.clip), mentions: mentions,
            resumeQueueGeneration: resumeQueueGeneration)
        message.sessionSyncVersion = 1
        do {
            try await messageOutbox.save(message)
            #if canImport(UIKit)
            for (index, image) in images.enumerated() {
                if let preview = await PadOutgoingPreviews.draft(image) {
                    PadOutgoingPreviews.bind(preview, to: PadOutgoingPreviews.key(server: message.serverID,
                        device: deviceID, session: displaySessionID, message: message.messageID, index: index))
                }
            }
            #endif
            voiceDraft?.removeSubmitted(submittedVoices)
            // An image-only draft has no text entry until the first edit.
            if clearsDraft, (drafts[displaySessionID] ?? "") == text,
               (draftImages[displaySessionID] ?? []).map(\.id) == images.map(\.id),
               (draftMentions[displaySessionID] ?? []).map(\.id) == mentions.map(\.id) {
                drafts[displaySessionID] = ""; draftImages[displaySessionID] = []; draftMentions[displaySessionID] = []
            }
            projectReliableMessage(message, title: "已保存，等待发送")
            recordFormalMessageActivity(sessionID: displaySessionID, timestamp: message.createdAt)
            if !backgroundCreation { status = "" }
            deliveryRevision += 1
            scheduleMessageDelivery(connection)
            Self.deliveryLog.info("Message saved: request=\(message.id, privacy: .public)")
        } catch {
            // A creation row still owns the payload and offers retry there.
            if backgroundCreation { return false }
            message.state = .rejected
            message.failureDetail = MessageDeliveryFailure(error, stage: "保存本机发件箱", requestID: message.id).detail
            unsavedOutgoingMessages[message.messageID] = message
            projectReliableMessage(message, title: "发送失败")
            // Retain the draft as well: this card could not be saved on disk.
        }
        return true // The outbox or its retry card now owns the full payload.
    }

    private func projectReliableMessage(_ message: ReliableOutgoingMessage, title: String) {
        let id = message.authoritativeMessageID ?? message.messageID
        let sessionID = message.displaySessionID
        // Local persistence or an ACK establishes transport ownership only.
        // Display failures and ambiguous receipts, never a speculative row.
        if message.state == .waiting || (message.state == .accepted && message.authoritativeMessageID != nil) {
            if outgoingMessages[sessionID]?.contains(where: { $0.id == id }) == true {
                outgoingMessages[sessionID]?.removeAll { $0.id == id }
            }
            if message.state == .waiting { outgoingStates[id] = title }
            else { outgoingStates.removeValue(forKey: id) }
            return
        }
        // Do not reinsert authoritative messages on every retry/foreground resume.
        let authoritative = hasAuthoritativeMessage(id, sessionID: sessionID)
        if !authoritative {
            let state: ConversationProcessState = switch message.state {
            case .accepted: .confirmingDelivery
            case .rejected, .blocked: .failed
            case .cancelled: .cancelled
            case .waiting: .sending
            }
            let fallback = message.voices.isEmpty ? "图片消息" : message.voices.map(\.label).joined(separator: " ")
            let projected = ClientMessage(id: id, text: message.text.isEmpty ? fallback : message.text,
                submissionState: state, createdAt: message.enqueuedAt.formatted(Date.ISO8601FormatStyle(includingFractionalSeconds: true)),
                processingError: state == .failed ? message.deliveryFailureReason : nil)
            if let index = outgoingMessages[sessionID]?.firstIndex(where: { $0.id == id }) {
                if outgoingMessages[sessionID]?[index] != projected { outgoingMessages[sessionID]?[index] = projected }
            } else { outgoingMessages[sessionID, default: []].append(projected) }
        }
        if !authoritative, outgoingStates[id] != title { outgoingStates[id] = title }
    }

    func retryFailedMessage(_ connection: PadConnection, sessionID: String, messageID: String) async {
        guard let deviceID = connection.deviceID else { return }
        do {
            let message: ReliableOutgoingMessage
            if var unsaved = unsavedOutgoingMessages.removeValue(forKey: messageID) {
                guard unsaved.serverID == connection.serverID, unsaved.deviceID == deviceID,
                      unsaved.displaySessionID == sessionID else {
                    unsavedOutgoingMessages[messageID] = unsaved
                    return
                }
                unsaved.state = .waiting
                unsaved.failureDetail = nil
                do { try await messageOutbox.save(unsaved) } catch {
                    unsaved.state = .rejected
                    unsaved.failureDetail = MessageDeliveryFailure(error, stage: "保存本机发件箱", requestID: unsaved.id).detail
                    unsavedOutgoingMessages[messageID] = unsaved
                    projectReliableMessage(unsaved, title: "发送失败")
                    throw error
                }
                message = unsaved
            } else {
                guard let resumed = try await messageOutbox.resumeFailedMessage(serverID: connection.serverID,
                    deviceID: deviceID, sessionID: sessionID, messageID: messageID) else { return }
                message = resumed
            }
            guard connection.serverID == message.serverID, connection.deviceID == message.deviceID else { return }
            projectReliableMessage(message, title: "发送中")
            deliveryRevision += 1
            scheduleMessageDelivery(connection)
        } catch { Self.deliveryLog.error("Failed to resume outgoing message") }
    }

    static func deliveryFailureIsPermanent(_ error: Error) -> Bool {
        if let failure = error as? CloudRelayTransportError {
            return failure == .responseTooLarge || failure == .unsupportedRequest
        }
        guard let failure = error as? ClientServiceFailure else { return false }
        if ["SESSION_BUSY", "SESSION_NOT_READY", "COMMAND_JOURNAL_FULL", "LOCAL_BACKEND_UNAVAILABLE"].contains(failure.code) { return false }
        return [400, 404, 409, 410, 413, 422].contains(failure.statusCode)
    }

    // Do not stall a different conversation while this one awaits a stop
    // receipt. The encrypted outbox remains the only owner of unsent content.
    private func deferForStop(_ message: ReliableOutgoingMessage) -> Bool {
        guard stoppingSessions.contains(message.displaySessionID) else { return false }
        deferredStopDeliveries.insert(message.displaySessionID)
        return true
    }

    func finishStopDelivery(_ connection: PadConnection, sessionID: String, scope: String, paused: Bool) async {
        defer { stoppingSessions.remove(sessionID) }
        // An in-flight receipt may still be ahead of another local record.
        // Finish that pass before changing status so its snapshot cannot
        // overwrite the manual confirmation requirement.
        if !paused { await messageDeliveryLifetime.waitForCurrentWorker() }
        let deferred = deferredStopDeliveries.remove(sessionID) != nil
        guard (deferred || !paused), scope == connection.automationNotificationScope,
              let deviceID = connection.deviceID else { return }
        if !paused {
            do {
                try await messageOutbox.requireConfirmationForUnsent(serverID: connection.serverID,
                    deviceID: deviceID, displaySessionID: sessionID)
            } catch {
                if selection == sessionID { reportStatusError("停止后未能保存待发送状态，请核对本地消息。") }
                return
            }
        }
        // Let the current pass finish its other Sessions before waking a
        // fresh pass. Reuse delivery identity and the normal receipt check.
        Task {
            await messageDeliveryLifetime.waitForCurrentWorker()
            guard scope == connection.automationNotificationScope else { return }
            scheduleMessageDelivery(connection)
        }
    }

    func runMessageDelivery(_ connection: PadConnection) async {
        let serverID = connection.serverID, deviceID = connection.deviceID
        guard !serverID.isEmpty, let deviceID else { return }
        let generation = deliveryKey(connection)
        let acknowledgementScope = "\(serverID)|\(deviceID)"
        if restoredAcknowledgementScope != acknowledgementScope {
            do {
                for acknowledgement in try await messageOutbox.acceptedIdentities()
                    where acknowledgement.serverID == serverID && acknowledgement.deviceID == deviceID {
                    guard !Task.isCancelled, deliveryKey(connection) == generation else { return }
                    acknowledgeOutgoing(localID: acknowledgement.localMessageID, messageID: acknowledgement.messageID,
                        sessionID: acknowledgement.sessionID)
                }
                restoredAcknowledgementScope = acknowledgementScope
            } catch {
                reportStatusError("发送回执读取失败，本地消息已保留。请检查存储空间后重试。")
                return
            }
        }
        guard !Task.isCancelled, deliveryKey(connection) == generation else { return }
        let records: [ReliableOutgoingMessage]
        do { records = try await messageOutbox.pendingRecords(serverID: serverID, deviceID: deviceID) }
        catch {
            reportStatusError("待发送消息读取失败，已保留本地记录。请检查存储空间或重新打开 App。")
            return
        }
        var blockedSessions = Set<String>()
        for var message in records {
            guard !Task.isCancelled, deliveryKey(connection) == generation else { return }
            if message.state == .accepted {
                guard let messageID = message.authoritativeMessageID else {
                    projectReliableMessage(message, title: "旧请求需核对；不会自动重发")
                    blockedSessions.insert(message.sessionID)
                    continue
                }
                do { try await messageOutbox.acknowledge(message, messageID: messageID) } catch { return }
                acknowledgeOutgoing(localID: message.messageID, messageID: messageID, sessionID: message.displaySessionID)
                quickMessageCache.invalidate(host: connection.serverID,
                    workerSessionID: sessionsByID[message.displaySessionID]?.workerSessionId, sessionID: message.displaySessionID)
                projectReliableMessage(message, title: "后端已接收")
                // Durable backend ownership releases local attachment storage.
                do { try await messageOutbox.remove(message.id) } catch { return }
                continue
            }
            if message.state == .cancelled {
                projectReliableMessage(message, title: "已停止重试；不代表撤回")
                continue
            }
            guard message.hasSessionTarget else {
                projectReliableMessage(message, title: "无法确认目标会话，消息已留在本机")
                continue
            }
            if message.state == .rejected || message.state == .blocked {
                projectReliableMessage(message, title: "发送失败")
                continue
            }
            if deferForStop(message) { continue }
            if blockedSessions.contains(message.sessionID) {
                projectReliableMessage(message, title: "等待前一条消息处理")
                continue
            }
            blockedSessions.insert(message.sessionID)
            guard connection.connected, connection.networkAvailable, connection.recoveryBlockedMessage == nil else {
                projectReliableMessage(message, title: "已保存，等待发送")
                continue
            }
            projectReliableMessage(message, title: "发送中")
            var stage = "建立发送连接"
            do {
                let transport = try await connection.transport()
                let api = ClientSessionAPI(transport: transport)
                guard !Task.isCancelled, deliveryKey(connection) == generation else { return }
                let identityScope = "\(serverID)|\(deviceID)|\(connection.deliveryTransportGeneration)"
                if validatedDeliveryIdentityScope != identityScope {
                    stage = "核对发送设备"
                    let identity = try await ClientDeviceConnectionAPI(transport: transport).identity()
                    guard identity.deviceId == deviceID, identity.serverId == serverID else {
                        throw ClientServiceFailure(statusCode: 409, code: "MESSAGE_IDENTITY_UNAVAILABLE")
                    }
                    validatedDeliveryIdentityScope = identityScope
                }
                guard !Task.isCancelled, deliveryKey(connection) == generation else { return }
                var existingReceipt: ClientCommandReceipt?
                if message.submissionStartedAt != nil {
                    stage = "查询发送回执"
                    do {
                        let prior = try await api.synchronizedReceipt(commandID: message.id)
                        if !message.prepareBindingRetry(prior) { existingReceipt = prior }
                    }
                    catch let failure as ClientServiceFailure where failure.statusCode == 404 && failure.code == "COMMAND_NOT_FOUND" && message.sessionSyncVersion == 1 {
                        // This server has no command with our immutable identity. Submit that same command.
                    }
                    guard !Task.isCancelled, deliveryKey(connection) == generation else { return }
                }
                let receipt: ClientCommandReceipt
                if let existingReceipt { receipt = existingReceipt } else {
                    stage = "提交消息"
                    if deferForStop(message) { continue }
                    let client = await connection.sessionSyncClient()
                    receipt = try await api.sendSynchronized(using: client, sessionID: message.sessionID,
                        commandID: message.id, messageID: message.messageID, createdAt: message.createdAt,
                        text: message.text, images: message.images, mentions: message.mentions, voices: message.voices,
                        retryRejectedAt: message.retryRejectedAt) { @MainActor in
                        try Task.checkCancellation()
                        guard self.deliveryKey(connection) == generation else { throw CancellationError() }
                        if self.deferForStop(message) { throw StopDeferred() }
                        message.submissionStartedAt = Date()
                        try await self.messageOutbox.save(message)
                    }
                }
                guard !Task.isCancelled, deliveryKey(connection) == generation else { return }
                stage = "验证发送回执"
                if receipt.matchesSend(requestID: message.id, sessionID: message.sessionID), receipt.status == "rejected" {
                    throw ClientServiceFailure(statusCode: 409, code: receipt.errorCode ?? "COMMAND_REJECTED")
                }
                guard receipt.matchesSend(requestID: message.id, sessionID: message.sessionID),
                      receipt.status == "accepted" else {
                    throw ClientConnectionError.invalidResponse
                }
                guard let messageID = receipt.messageId, messageID.hasPrefix("client:"), messageID.count <= 200 else {
                    throw ClientServiceFailure(statusCode: 409, code: "MESSAGE_IDENTITY_UNAVAILABLE")
                }
                message.state = .accepted; message.errorCode = nil
                message.authoritativeMessageID = messageID
                try await messageOutbox.save(message)
                try await messageOutbox.acknowledge(message, messageID: messageID)
                acknowledgeOutgoing(localID: message.messageID, messageID: messageID, sessionID: message.displaySessionID)
                quickMessageCache.invalidate(host: connection.serverID,
                    workerSessionID: sessionsByID[message.displaySessionID]?.workerSessionId, sessionID: message.displaySessionID)
                projectReliableMessage(message, title: "后端已接收")
                blockedSessions.remove(message.sessionID)
                do { try await messageOutbox.remove(message.id) }
                catch { Self.deliveryLog.error("Accepted message cleanup deferred: request=\(message.id, privacy: .public)") }
                inventoryDirty = true
                if messageDeliveryLifetime.isActive { scheduleRefresh(connection) }
                // The message is already accepted. A queue error must never retry it.
                if let pause = message.resumeQueueGeneration, connection.serverID == serverID,
                   connection.deviceID == deviceID, !stoppingSessions.contains(message.displaySessionID) {
                    do {
                        if messageQueue.sessionID == message.displaySessionID, messageQueue.live {
                            try await messageQueue.resume(generation: pause) { api }
                        } else {
                            // Navigation releases the old page, not the original send intent.
                            _ = try await api.setMessageQueuePaused(sessionId: message.displaySessionID,
                                                                    paused: false, generation: pause)
                        }
                    } catch {
                        if selection == message.displaySessionID, connection.serverID == serverID,
                           connection.deviceID == deviceID {
                            status = "消息已接收，队列恢复未确认，请核对队列状态。"
                        }
                    }
                }
                Self.deliveryLog.info("Message accepted: request=\(message.id, privacy: .public)")
            } catch is StopDeferred { continue }
            catch is CancellationError { return }
            catch {
                guard !Task.isCancelled, deliveryKey(connection) == generation else { return }
                if (error as? ClientServiceFailure)?.code == "MESSAGE_DELETED" {
                    do { try await messageOutbox.remove(message.id) } catch { return }
                    let removedID = message.authoritativeMessageID ?? message.messageID
                    outgoingMessages[message.displaySessionID]?.removeAll { $0.id == removedID }
                    outgoingStates.removeValue(forKey: removedID)
                    continue
                }
                if message.state == .accepted {
                    status = "后端已接收，但本地回执保存未完成。原记录已保留，稍后继续核对。"
                    return
                }
                if connection.stopRecoveryIfUnauthorized(error) {
                    message.state = .blocked; message.errorCode = "等待恢复连接授权"
                } else if (error as? ClientServiceFailure)?.code == "QUEUE_PAUSE_UNCONFIRMED" {
                    // Session Sync only releases this failure for a frame
                    // that was held before the socket write.
                    message.state = .rejected
                    message.submissionStartedAt = nil
                    message.errorCode = "QUEUE_PAUSE_UNCONFIRMED"
                } else if ["MESSAGE_IDENTITY_UNAVAILABLE", "LEGACY_MESSAGE_REQUIRES_RECONCILIATION"].contains((error as? ClientServiceFailure)?.code ?? "") {
                    message.state = .blocked
                    message.errorCode = (error as? ClientServiceFailure)?.code == "MESSAGE_IDENTITY_UNAVAILABLE"
                        ? "发送身份未对齐，请更新 Mac 并重新连接" : "旧请求需核对；不会自动重发"
                } else if (error as? ClientServiceFailure)?.code == "ROUTE_NOT_AVAILABLE" {
                    message.state = .blocked; message.errorCode = "后端不支持可靠发送，请更新后端"
                } else if (error as? ClientServiceFailure)?.code == "IMAGE_UPLOAD_REQUIRES_HOST_UPDATE" {
                    message.state = .blocked; message.errorCode = "请更新 Mac 后端以启用图片上传"
                } else if Self.deliveryFailureIsPermanent(error) {
                    message.state = .rejected
                    let code = (error as? ClientServiceFailure)?.code ?? ""
                    message.errorCode = code == "IMAGE_UPLOAD_REQUIRES_HOST_UPDATE" ? "请更新 Mac 后端以启用图片上传"
                        : code == "IMAGE_CAPABILITY_UNSUPPORTED" ? "当前会话不支持图片"
                        : code == "IMAGE_SIZE_LIMIT" ? "图片超过大小限制，请缩小图片"
                        : code == "CHAT_IMAGE_FORMAT_UNSUPPORTED" ? "图片格式不支持，请使用 PNG 或 JPEG"
                        : code == "CHAT_IMAGE_SIZE_INVALID" ? "图片文件为空或超过大小限制"
                        : (error as? CloudRelayTransportError) == .responseTooLarge
                            || (error as? CloudRelayTransportError) == .unsupportedRequest
                        ? "远程请求不受支持或附件超过大小限制"
                        : (error as? ClientServiceFailure)?.message ?? (error as? ClientServiceFailure)?.code ?? "请求被拒绝"
                } else {
                    message.state = .rejected
                    message.errorCode = (error as? ClientServiceFailure)?.code
                }
                if message.state != .waiting { blockedSessions.remove(message.sessionID) }
                message.failureDetail = MessageDeliveryFailure(error, stage: stage, requestID: message.id).detail
                do { try await messageOutbox.save(message) } catch {
                    reportStatusError("发送状态保存失败，原消息仍保留，稍后继续核对。")
                    return
                }
                projectReliableMessage(message, title: message.state == .waiting ? "发送中" : "发送失败")
                Self.deliveryLog.info("Message attempt deferred: request=\(message.id, privacy: .public), state=\(message.state.rawValue, privacy: .public) reason=\(ConnectionDiagnostic.failure(error), privacy: .public)")
            }
        }
    }
}

/// Finite iOS execution assertion, with a serialized worker handoff. A SwiftUI
/// task must not own message submission: scene changes cancel those tasks.
/// Injected assertions keep lifecycle tests host-runnable without UIKit.
@MainActor
final class PadMessageDeliveryLifetime {
    typealias Begin = (@escaping @MainActor @Sendable () -> Void) -> Int?
    private let begin: Begin
    private let end: (Int) -> Void
    private var assertion: Int?
    private var leases = Set<UUID>()
    private var active = true
    private var expired = false
    private var worker: Task<Void, Never>?
    private var key: String?
    private var generation = UUID()
    var isActive: Bool { active }

    func waitForCurrentWorker() async { await worker?.value }
    private static let log = Logger(subsystem: "com.corptie.mobile", category: "MessageDeliveryLifetime")

    init(begin: Begin? = nil, end: ((Int) -> Void)? = nil) {
        self.begin = begin ?? { expiration in
            #if canImport(UIKit)
            let id = UIApplication.shared.beginBackgroundTask(withName: "Finish message submission", expirationHandler: expiration)
            return id == .invalid ? nil : id.rawValue
            #else
            return nil
            #endif
        }
        self.end = end ?? { raw in
            #if canImport(UIKit)
            UIApplication.shared.endBackgroundTask(UIBackgroundTaskIdentifier(rawValue: raw))
            #endif
        }
    }

    func setActive(_ value: Bool) {
        active = value
        if value { expired = false }
        Self.log.info("Delivery scene active=\(value)")
    }

    func acquire() -> UUID? {
        guard active || !expired else { return nil }
        let token = UUID()
        leases.insert(token)
        if assertion == nil {
            assertion = begin { [weak self] in self?.expire() }
            if assertion == nil {
                Self.log.info("Delivery background assertion unavailable")
                // Foreground sends can still run. Do not keep restarting an
                // assertion denied by iOS while the app is already inactive.
                if !active { expire() }
            }
        }
        return leases.contains(token) ? token : nil
    }

    func release(_ token: UUID?) {
        guard let token, leases.remove(token) != nil, leases.isEmpty else { return }
        finishAssertion()
    }

    private func finishAssertion() {
        guard let id = assertion else { return }
        assertion = nil
        end(id)
        Self.log.info("Delivery background assertion released")
    }

    private func expire() {
        expired = true
        worker?.cancel()
        key = nil // Foreground must be able to replace a still-unwinding worker.
        leases.removeAll()
        finishAssertion()
        Self.log.info("Delivery background execution expired; durable queue retained")
    }

    func schedule(key nextKey: String, operation: @escaping @MainActor () async -> Void) {
        guard active || !expired else { return }
        guard key != nextKey || worker == nil else { return }
        let previous = worker
        previous?.cancel()
        let nextGeneration = UUID()
        generation = nextGeneration
        key = nextKey
        // Acquire synchronously so enqueue's protection cannot end before the
        // new worker begins. Leases overlap during cancellation handoff.
        let lease = acquire()
        guard active || !expired else { release(lease); return }
        // Retain the assertion owner until cleanup, even if the shell itself
        // disappears. The defer clears the worker and breaks this bounded hold.
        worker = Task { [self] in
            await previous?.value
            defer {
                self.release(lease)
                if self.generation == nextGeneration { self.worker = nil; self.key = nil }
            }
            guard !Task.isCancelled else { return }
            await operation()
        }
    }
}
