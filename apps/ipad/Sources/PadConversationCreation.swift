import Foundation
import Observation
import CorptieClientCore

/// Only the matching host receipt can identify the newly created session.
@MainActor @Observable
final class PadConversationCreation: Identifiable {
    enum Phase: String {
        case creating = "创建中"
        case checking = "正在核对创建结果"
        case checkNeeded = "待核对创建结果"
        case rejected = "创建未完成"
        case failed = "创建请求失败"
        case startup = "需要恢复启动"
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
    private let configuration: ClientCreationConfiguration?
    var receiptOnly: Bool { configuration == nil }
    private var chatRequestID: String?
    private var chatOutcome: PadEntityCommandState.Outcome?
    private(set) var receipt: PadConversationCreationReceipt?
    private(set) var prompt: String
    private(set) var images: [ClientDraftImage]
    private(set) var phase: Phase = .creating
    private(set) var issue = ""
    @ObservationIgnored private var worker: Task<Void, Never>?

    init(primary: PadConnection, connection: PadConnection, remoteWorkspace: PadWorkspace?,
         commands: PadDeviceCommands, task: PadTaskCreationState?, projectName: String?,
         chatRole: String, model: String?, configuration: ClientCreationConfiguration?,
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
        if configuration == nil, let pending = task?.pending {
            title = pending.input.title
            phase = .checkNeeded
        } else {
            let summary = prompt.trimmingCharacters(in: .whitespacesAndNewlines).prefix(80)
            title = summary.isEmpty ? "图片消息" : String(summary)
        }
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
        !receiptOnly && matchesDevice && gateway.includesDevice(connection.serverID) && connection.canWriteWorkspace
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
        if worker == nil { resume(in: workspace) }
    }

    func resume(in workspace: PadWorkspace) {
        guard worker == nil, matchesDevice, phase != .ready, phase != .failed,
              workspace.creations.contains(where: { $0 === self }) else { return }
        let create = phase == .creating || phase == .rejected
        if phase == .rejected && (!canStart(in: workspace) || workspace.hasCreationConflict(with: self)) {
            issue = creationBlock(in: workspace) ?? PadL10n("创建目标已变化，请重新选择。")
            return
        }
        let query = phase == .checkNeeded && pending
        phase = create ? .creating : .checking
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
            guard matchesDevice else {
                phase = .checkNeeded
                issue = "设备连接已变化，未向其他设备发送消息。"
                return
            }
            guard let target = resolveReceipt() else { return }
            prompt = ""
            images = []
            phase = .ready
            workspace.retireSyncedCreations(remote: remoteWorkspace, connection: connection)
            if !output.realtimeConnected && output.detailSession(target.sessionID) == nil {
                await output.inventory(connection)
            }
        }
    }

    private func reconcile() async {
        guard matchesDevice, pending else { return }
        if let task { await task.reconcile(connection) }
        else {
            await commands.chats.reconcile(connection)
            if commands.chats.outcome?.pending.requestID == chatRequestID { chatOutcome = commands.chats.outcome }
        }
    }

    private func submit(in workspace: PadWorkspace) async {
        guard let configuration else { return }
        let message = configuration.message(text: prompt, images: images)
        if let task {
            await task.submit(connection, permissions: configuration.permission, initialMessage: message) {
                self.matchesDevice && self.connection.canWriteWorkspace && self.creationBlock(in: workspace) == nil
            }
        } else {
            chatRequestID = nil
            chatOutcome = nil
            await commands.chats.run(connection, target: .chats, kind: "chat_create", label: "新建聊天",
                               backgroundCreation: true, canSubmit: { self.matchesDevice }) { api, request in
                self.chatRequestID = request
                return try await api.createChat(.init(requestId: request, title: "新对话", roleId: self.chatRole,
                    providerId: configuration.provider, model: self.model, permissions: configuration.permission, initialMessage: message))
            }
            if commands.chats.outcome?.pending.requestID == chatRequestID { chatOutcome = commands.chats.outcome }
        }
    }

    private func resolveReceipt() -> PadConversationCreationReceipt? {
        if let receipt { return receipt }
        if let task {
            receipt = PadConversationCreationReceipt(task: task, receiptOnly: receiptOnly)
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
        } else if receiptOnly || task?.result != nil || task?.submissionFailed == true || (chatOutcome != nil && chatOutcome?.status != "rejected") {
            phase = .failed
            if issue.isEmpty || task?.result != nil { issue = "创建回执与请求不匹配，请核对会话列表。" }
        } else {
            phase = .rejected
        }
        return nil
    }

    func recoveredStartup(workerSessionID: String, sessionID: String) {
        guard phase == .startup, let task, task.failedWorkerSessionID == workerSessionID else { return }
        task.acceptRecovered(workerSessionId: workerSessionID, sessionId: sessionID)
        phase = .failed
        issue = "会话已恢复启动，首条消息未发送。"
    }
}

extension PadWorkspace {
    func acceptCreationReceipt(_ receipt: ClientCommandReceipt, on connection: PadConnection) {
        for item in creations where item.connection === connection {
            item.acceptPushed(receipt, on: connection, in: self)
        }
    }

    // Restore only orphaned requests. The original message and attachments are
    // never journaled, so a restored row may read a receipt but cannot submit.
    func newTaskComposer(projectID: String, primary: PadConnection, connection: PadConnection,
                         remoteWorkspace: PadWorkspace?, projectName: String?,
                         defaults: UserDefaults = .standard) -> PadTaskCreationState {
        let composer = PadTaskCreationState(projectID: projectID, connection: connection,
                                             defaults: defaults, forConversation: true)
        guard !composer.recoveryBlocked, primary.includesDevice(connection.serverID),
              (remoteWorkspace == nil) == (connection === primary) else { return composer }
        if composer.result != nil { composer.startAnother() }
        let owned = Set(creations.compactMap { item -> String? in
            guard item.task?.projectID == projectID, item.isVisible(on: primary),
                  item.task?.matches(connection) == true else { return nil }
            return item.task?.pending?.input.requestId
        })
        let restored = composer.recoveries(on: connection, excluding: owned).map { task in
            PadConversationCreation(primary: primary, connection: connection, remoteWorkspace: remoteWorkspace,
                commands: connection.deviceCommands(), task: task, projectName: projectName,
                chatRole: "", model: nil, configuration: nil, prompt: "", images: [])
        }
        if !restored.isEmpty {
            creations.append(contentsOf: restored)
            for item in restored { item.resume(in: self) }
        }
        return composer
    }

    fileprivate func hasCreationConflict(with item: PadConversationCreation) -> Bool {
        // Reserve a draft synchronously before its worker runs. Standalone chats
        // still share a single device command journal.
        if let task = item.task { return creations.contains { $0 !== item && $0.task === task } }
        return creations.contains {
            $0 !== item && $0.task == nil && $0.matchesDevice
                && $0.connection.automationNotificationScope == item.connection.automationNotificationScope
                && $0.receipt == nil && $0.phase != .rejected && $0.phase != .failed
        }
    }

    @discardableResult
    func startCreation(_ item: PadConversationCreation) -> Bool {
        guard item.canStart(in: self), item.phase == .creating,
              !creations.contains(where: { $0 === item }), !hasCreationConflict(with: item) else { return false }
        creations.insert(item, at: 0)
        item.resume(in: self)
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
