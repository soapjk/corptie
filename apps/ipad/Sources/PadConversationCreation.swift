import Foundation
import Observation
import CorptieClientCore

/// A local row is never a routable Session. Only the matching host receipt can
/// supply the owner of the first message, independently of the current selection.
@MainActor @Observable
final class PadConversationCreation: Identifiable {
    enum Phase: String {
        case creating = "创建中"
        case checking = "正在核对创建结果"
        case sending = "正在发送首条消息"
        case checkNeeded = "待核对创建结果"
        case rejected = "创建未完成"
        case uncertain = "创建结果未确认"
        case startup = "需要恢复启动"
        case sendFailed = "首条消息未发送"
        case ready = "会话已创建"
    }

    let id = UUID()
    let title: String
    let projectName: String?
    let connection: PadConnection
    let remoteWorkspace: PadWorkspace?
    let task: PadTaskCreationState?
    private let gateway: PadConnection
    private let gatewayScope: String
    private let deviceScope: String
    private let commands: PadDeviceCommands
    private let chatRole: String
    private let model: String?
    private let configuration: ClientCreationConfiguration
    private var configured = false
    private var chatRequestID: String?
    private var chatOutcome: PadEntityCommandState.Outcome?
    private(set) var receipt: PadConversationCreationReceipt?
    private(set) var prompt: String
    private(set) var images: [ClientDraftImage]
    private(set) var phase: Phase = .creating
    private(set) var issue = ""
    @ObservationIgnored private var worker: Task<Void, Never>?
    @ObservationIgnored private var delay: Task<Void, Never>?

    init(primary: PadConnection, connection: PadConnection, remoteWorkspace: PadWorkspace?,
         commands: PadDeviceCommands, task: PadTaskCreationState?, projectName: String?,
         chatRole: String, model: String?, configuration: ClientCreationConfiguration,
         prompt: String, images: [ClientDraftImage]) {
        gateway = primary
        gatewayScope = primary.automationNotificationScope
        deviceScope = connection.automationNotificationScope
        self.connection = connection
        self.remoteWorkspace = remoteWorkspace
        self.commands = commands
        self.task = task
        self.projectName = projectName
        self.chatRole = chatRole
        self.model = model
        self.configuration = configuration
        self.prompt = prompt
        self.images = images
        let summary = prompt.trimmingCharacters(in: .whitespacesAndNewlines).prefix(80)
        title = summary.isEmpty ? "图片消息" : String(summary)
    }

    var matchesDevice: Bool {
        gateway.automationNotificationScope == gatewayScope && connection.automationNotificationScope == deviceScope
            && commands.matches(connection) && task?.matches(connection) != false
    }

    func isVisible(on primary: PadConnection) -> Bool {
        primary === gateway && matchesDevice && primary.includesDevice(connection.serverID)
    }

    var retryTitle: String? {
        switch phase {
        case .checkNeeded: "核对创建结果"
        case .rejected: "重新创建并发送"
        case .sendFailed: configured ? "重试发送" : "重试设置并发送"
        default: nil
        }
    }

    private var pending: Bool {
        if let task { return task.pending != nil && task.result == nil && task.failedWorkerSessionID == nil }
        return chatRequestID != nil && commands.chats.pending?.requestID == chatRequestID
    }

    private func creationBlock(in workspace: PadWorkspace) -> String? {
        commands.creationBlock(projectID: task?.projectID, parentID: task?.draft.parentWorkerSessionId,
                               workspace: remoteWorkspace ?? workspace)
    }

    func canStart(in workspace: PadWorkspace) -> Bool {
        matchesDevice && gateway.includesDevice(connection.serverID) && connection.connected
            && connection.networkAvailable && connection.recoveryBlockedMessage == nil
            && (remoteWorkspace == nil) == (connection === gateway)
            && creationBlock(in: workspace) == nil && (task?.canSubmit ?? !chatRole.isEmpty)
            && prompt.utf16.count <= 16000
            && (!prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !images.isEmpty)
    }

    func waitForCurrentAttempt() async { await worker?.value }

    func ownsChatRequest(_ requestID: String) -> Bool { chatRequestID == requestID }

    func acceptPushed(_ value: ClientCommandReceipt, on source: PadConnection, in workspace: PadWorkspace) {
        guard source === connection, matchesDevice, receipt == nil, pending,
              (task?.pending?.input.requestId ?? chatRequestID) == value.requestId else { return }
        if let task {
            task.acceptPushed(value)
        } else {
            commands.chats.acceptPushed(value)
            if commands.chats.outcome?.pending.requestID == chatRequestID { chatOutcome = commands.chats.outcome }
        }
        guard !pending else { return }
        delay?.cancel()
        if worker == nil { resume(in: workspace) }
    }

    static let receiptDelays: [Duration] = [.seconds(2), .seconds(5), .seconds(10)]

    func resume(in workspace: PadWorkspace, delays: [Duration] = PadConversationCreation.receiptDelays) {
        guard worker == nil, matchesDevice, phase != .ready, phase != .uncertain,
              workspace.creations.contains(where: { $0 === self }) else { return }
        let create = phase == .creating || phase == .rejected
        if phase == .rejected && (!canStart(in: workspace) || workspace.hasUnresolvedCreation(on: connection, projectID: task?.projectID, except: self)) {
            issue = creationBlock(in: workspace) ?? "请检查设备连接，或等待正在进行的创建操作完成。"
            phase = .rejected
            return
        }
        let query = phase == .checkNeeded && pending
        phase = create ? .creating : receipt == nil ? .checking : .sending
        issue = ""
        let output = remoteWorkspace ?? workspace
        let lease = output.messageDeliveryLifetime.acquire()
        worker = Task {
            defer {
                output.messageDeliveryLifetime.release(lease)
                worker = nil
            }
            if create {
                guard canStart(in: workspace) else {
                    issue = creationBlock(in: workspace) ?? PadL10n("创建目标已变化，请重新选择。")
                    phase = .rejected
                    return
                }
                await submit(in: workspace)
            } else if query {
                await reconcile()
            }
            for interval in delays {
                guard matchesDevice, pending, !denied else { break }
                phase = .checking
                // A matching push can end the delay without cancelling the sender.
                let pause = Task<Void, Never> { try? await Task.sleep(for: interval) }
                delay = pause
                await pause.value
                delay = nil
                if pending, matchesDevice { await reconcile() }
            }
            guard matchesDevice else {
                if receipt != nil {
                    phase = .sendFailed
                } else {
                    phase = pending || task?.result != nil || task?.failedWorkerSessionID != nil || chatOutcome != nil
                        ? .checkNeeded : .rejected
                }
                issue = "设备连接已变化，未向其他设备发送消息。"
                return
            }
            guard let target = resolveReceipt() else { return }
            await deliver(target, in: output, primary: workspace)
        }
    }

    private var denied: Bool { task?.reconciliationDenied ?? commands.chats.reconciliationDenied }

    private func reconcile() async {
        guard matchesDevice, pending else { return }
        if let task { await task.reconcile(connection) }
        else {
            await commands.chats.reconcile(connection)
            if commands.chats.outcome?.pending.requestID == chatRequestID { chatOutcome = commands.chats.outcome }
        }
    }

    private func submit(in workspace: PadWorkspace) async {
        if let task {
            await task.submit(connection) { self.matchesDevice && self.creationBlock(in: workspace) == nil }
        } else {
            chatRequestID = nil
            chatOutcome = nil
            await commands.chats.run(connection, target: .chats, kind: "chat_create", label: "新建聊天",
                               backgroundCreation: true, canSubmit: { self.matchesDevice }) { api, request in
                self.chatRequestID = request
                return try await api.createChat(.init(requestId: request, title: "新对话", roleId: self.chatRole,
                    providerId: self.configuration.provider, model: self.model))
            }
            if commands.chats.outcome?.pending.requestID == chatRequestID { chatOutcome = commands.chats.outcome }
        }
    }

    private func resolveReceipt() -> PadConversationCreationReceipt? {
        if let receipt { return receipt }
        if let task {
            receipt = PadConversationCreationReceipt(task: task)
        } else if let outcome = chatOutcome ?? commands.chats.outcome, outcome.pending.requestID == chatRequestID {
            chatOutcome = outcome
            receipt = PadConversationCreationReceipt(chat: outcome, matching: chatRequestID)
        }
        guard receipt == nil else { return receipt }
        issue = task?.notice ?? commands.chats.notice
        if task == nil, chatRequestID != nil, !commands.chats.isBusy {
            commands.chats.notice = ""
        }
        if task?.failedWorkerSessionID != nil {
            phase = .startup
        } else if pending {
            phase = .checkNeeded
        } else if task?.result != nil || (chatOutcome != nil && chatOutcome?.status != "rejected") {
            phase = .uncertain
            issue = "无法确认新会话，请先核对列表。首条消息未发送。"
        } else {
            phase = .rejected
        }
        return nil
    }

    private func deliver(_ target: PadConversationCreationReceipt, in output: PadWorkspace, primary: PadWorkspace) async {
        phase = .sending
        do {
            if !configured {
                let api = ClientSessionAPI(transport: try await connection.transport())
                guard matchesDevice else { throw ClientConnectionError.invalidCredential }
                try await configuration.apply(api: api, requestID: target.requestID,
                                              sessionID: target.sessionID, owner: target.owner)
                configured = true
            }
            guard matchesDevice else { throw ClientConnectionError.invalidCredential }
            // The frozen submission is not the editable draft of any open conversation.
            guard await output.enqueueReliableMessage(connection, sessionID: target.owner ?? target.sessionID,
                displaySessionID: target.sessionID, text: prompt, images: images, mentions: [], clearsDraft: false,
                backgroundCreation: true)
            else {
                issue = "会话已创建，首条消息尚未保存到发件箱，请稍后重试。"
                phase = .sendFailed
                return
            }
            prompt = ""
            images = []
            phase = .ready
            primary.retireSyncedCreations(remote: remoteWorkspace, connection: connection)
            if !output.realtimeConnected && output.detailSession(target.sessionID) == nil && matchesDevice {
                await output.inventory(connection)
            }
        } catch {
            issue = PadConnection.explain(error)
            phase = .sendFailed
        }
    }
}

extension PadWorkspace {
    func hasUnresolvedCreation(on device: PadConnection, projectID: String?, except item: PadConversationCreation? = nil) -> Bool {
        creations.contains {
            $0 !== item && $0.matchesDevice && $0.connection.automationNotificationScope == device.automationNotificationScope
                && $0.task?.projectID == projectID && $0.receipt == nil && $0.phase != .rejected && $0.phase != .uncertain
        }
    }

    @discardableResult
    func startCreation(_ item: PadConversationCreation, delays: [Duration] = PadConversationCreation.receiptDelays) -> Bool {
        guard item.canStart(in: self), item.phase == .creating,
              !hasUnresolvedCreation(on: item.connection, projectID: item.task?.projectID) else { return false }
        creations.insert(item, at: 0)
        item.resume(in: self, delays: delays)
        return true
    }

    func retireSyncedCreations(remote: PadWorkspace? = nil, connection: PadConnection? = nil) {
        guard !creations.isEmpty else { return }
        creations.removeAll { item in
            guard (item.remoteWorkspace == nil) == (remote == nil),
                  remote == nil || item.connection.automationNotificationScope == connection?.automationNotificationScope,
                  item.phase == .ready, item.matchesDevice,
                  let target = item.receipt, let session = (remote ?? self).sessionsByID[target.sessionID],
                  session.projectId == item.task?.projectID else { return false }
            return target.owner == nil || session.logicalSessionId == target.owner
        }
    }
}
