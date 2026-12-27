import Foundation
import CryptoKit
import Observation
import CorptieClientCore
import CorptieConversation

/// Keep the original device identity and receipt checks, but don't let an
/// outstanding deletion occupy the chat or project management journal.
@MainActor
struct PadDeviceCommands {
    let management: PadEntityCommandState
    let chats: PadEntityCommandState
    let deletions: PadEntityCommandState

    init(connection: PadConnection, defaults: UserDefaults = .standard) {
        let identity = try! JSONEncoder().encode([connection.serverID, connection.address, connection.deviceID ?? ""])
        let suffix = SHA256.hash(data: identity).map { String(format: "%02x", $0) }.joined()
        let original = "entityCommand:" + suffix
        // Move an outstanding request once. A crash between copy and removal
        // is safe; never overwrite another request or discard unreadable data.
        var blocked: PadEntityCommandState.Journal?
        if let data = defaults.data(forKey: original),
           let record = try? JSONDecoder().decode(PadEntityCommandState.Pending.self, from: data),
           record.journal != .management, record.target.accepts(record.kind), !record.requestID.isEmpty {
            let destination = record.journal.rawValue + suffix
            if defaults.object(forKey: destination) == nil { defaults.set(data, forKey: destination) }
            if defaults.data(forKey: destination) == data { defaults.removeObject(forKey: original) }
            else { blocked = record.journal }
        }
        func journal(_ kind: PadEntityCommandState.Journal) -> PadEntityCommandState {
            PadEntityCommandState(connection: connection, defaults: defaults, journal: kind,
                storageKey: kind.rawValue + suffix, migrationConflict: blocked == kind)
        }
        management = journal(.management)
        chats = journal(.chat)
        deletions = journal(.deletion)
    }

    func matches(_ device: PadConnection) -> Bool { management.matches(device) }

    func creationBlock(projectID: String?, parentID: String?, workspace: PadWorkspace) -> String? {
        guard let projectID else {
            if chats.recoveryBlocked { return chats.notice }
            return chats.isBusy ? PadL10n("聊天正在创建，可在会话列表中查看进度。") : nil
        }
        if deletions.unavailableForCreation(.project(projectID)) {
            return PadL10n("当前项目不可用，请切换项目。")
        }
        if let parentID {
            guard !deletions.unavailableForCreation(.task(parentID)), !workspace.cleanup.isPending(parentID),
                  let parent = workspace.shortcutTaskByID[parentID], parent.logicalSessionId == parentID,
                  parent.projectId == projectID, !parent.archived, parent.deletionStatus != "deleting",
                  parent.hierarchy?.canCreateChild == true else {
                return PadL10n("父会话已变化或无法再创建子会话，请返回项目重新选择。")
            }
        }
        return nil
    }
}

/// The request id is persisted before the POST so a lost response is reconciled by
/// reading the receipt; the POST itself is never replayed (§10.2).
@MainActor @Observable
final class PadEntityCommandState {
    enum Journal: String {
        case management = "entityCommand:"
        case chat = "chatCreation:"
        case deletion = "entityDeletion:"

        static func forCommand(_ kind: String) -> Self {
            switch kind {
            case "chat_create": .chat
            case "task_delete", "project_delete": .deletion
            default: .management
            }
        }
    }
    enum Target: Codable, Hashable {
        case chats
        case session(String)
        case task(String)
        case project(String)

        func accepts(_ kind: String) -> Bool {
            switch (kind, self) {
            case ("chat_create", .chats), ("task_delete", .task), ("project_delete", .project): true
            default: Journal.forCommand(kind) == .management
            }
        }

        var ownerID: String? {
            switch self {
            case let .task(id), let .session(id): return id
            case .chats, .project: return nil
            }
        }
    }
    struct Pending: Codable, Equatable {
        let requestID: String
        let kind: String
        let target: Target
        /// Human label for notices, e.g. "归档会话".
        let label: String
        var backgroundCreation: Bool? = nil
        var journal: Journal { .forCommand(kind) }
    }
    struct Outcome: Equatable {
        let pending: Pending
        let status: String
        let errorCode: String?
        let result: ClientEntityCommandResult?
    }
    /// Codes the host guarantees are raised before any receipt is journaled.
    static let preDispatchCodes: Set<String> = ["INVALID_CREDENTIAL", "INVALID_TASK_COMMAND",
        "INVALID_WORK_COMMAND", "INVALID_WORK_ID", "WORK_NOT_FOUND",
        "INVALID_PROJECT_COMMAND", "PROJECT_REPOSITORY_ROOT_REQUIRED", "INVALID_CHAT_CREATION", "INVALID_MESSAGE", "INVALID_CONFIGURATION", "BODY_TOO_LARGE", "INVALID_TASK_ID", "INVALID_PROJECT_ID", "TASK_NOT_FOUND", "PROJECT_NOT_FOUND", "AGENT_NOT_ASSIGNABLE",
        "AGENT_NOT_FOUND", "IDEMPOTENCY_CONFLICT", "CAPABILITY_UNSUPPORTED", "ROUTE_NOT_AVAILABLE", "COMMAND_JOURNAL_FULL"]

    private let serverID: String
    private let address: String
    private let deviceID: String?
    private let defaults: UserDefaults
    private let storageKey: String
    private let journal: Journal
    private(set) var pending: Pending?
    private var submittingTarget: Target?
    var submitting: Bool { submittingTarget != nil }
    private(set) var checking = false
    private(set) var recoveryBlocked = false
    private(set) var reconciliationDenied = false
    /// Last final outcome; the view refreshes inventory when it changes.
    private(set) var outcome: Outcome?
    @ObservationIgnored private var validateCompletion: ((ClientCommandReceipt) -> Bool)?
    private var noticeRead = false
    private(set) var completedNotice = false
    var notice = "" {
        didSet {
            if notice != oldValue {
                completedNotice = false
                noticeRead = false
            }
        }
    }

    /// A review always follows the live journal, so a pushed receipt removes
    /// the action immediately and no second mutation can be submitted here.
    var reviewNotice: String? {
        guard !submitting, !completedNotice else { return nil }
        if !notice.isEmpty { return notice }
        return pending?.label
    }

    var hasUnreadNotice: Bool { !noticeRead && reviewNotice != nil }
    func markNoticeRead() { noticeRead = true }

    fileprivate init(connection: PadConnection, defaults: UserDefaults, journal: Journal,
                     storageKey: String, migrationConflict: Bool) {
        serverID = connection.serverID; address = connection.address; deviceID = connection.deviceID
        self.defaults = defaults
        self.storageKey = storageKey
        self.journal = journal
        if let data = defaults.data(forKey: storageKey) {
            if !migrationConflict, let record = try? JSONDecoder().decode(Pending.self, from: data),
               record.journal == journal, record.target.accepts(record.kind), !record.requestID.isEmpty {
                pending = record
                if let id = record.target.ownerID, (try? ClientSessionOwnershipContract.requireLogicalID(id)) == nil {
                    recoveryBlocked = true
                    notice = "旧操作的目标会话无法确认，已在本机保留原请求。"
                }
            } else {
                recoveryBlocked = true
                notice = "无法读取本地操作记录。为避免重复执行，已停止项目和会话管理操作。"
            }
        }
    }

    func matches(_ connection: PadConnection) -> Bool {
        connection.serverID == serverID && connection.address == address && connection.deviceID == deviceID
    }

    var isBusy: Bool { submitting || pending != nil || recoveryBlocked }

    func isPending(_ target: Target) -> Bool { pending?.target == target || submittingTarget == target }

    fileprivate func unavailableForCreation(_ target: Target) -> Bool {
        if isPending(target) { return true }
        guard let outcome, outcome.pending.target == target else { return false }
        return outcome.status == "target_absent" || (outcome.pending.kind == "project_delete" && outcome.status == "completed")
    }

    /// Runs one command. Returns the receipt when the host answered; `nil` when the
    /// request was refused before dispatch or is awaiting a receipt.
    @discardableResult
    func run(_ connection: PadConnection, target: Target, kind: String, label: String,
             backgroundCreation: Bool = false,
             canSubmit: () -> Bool = { true }, validate: ((ClientCommandReceipt) -> Bool)? = nil,
             send: (ClientSessionAPI, String) async throws -> ClientCommandReceipt) async -> ClientCommandReceipt? {
        guard connection.canWriteWorkspace, journal == .forCommand(kind), target.accepts(kind),
              matches(connection), !isBusy else { return nil }
        submittingTarget = target; notice = ""; reconciliationDenied = false
        defer { submittingTarget = nil }
        let requestID = UUID().uuidString
        do {
            let api = ClientSessionAPI(transport: try await connection.transport())
            guard connection.canWriteWorkspace, matches(connection), !Task.isCancelled, pending == nil, canSubmit() else { return nil }
            validateCompletion = validate
            pending = Pending(requestID: requestID, kind: kind, target: target, label: label,
                              backgroundCreation: backgroundCreation ? true : nil)
            flush()
            let receipt = try await send(api, requestID)
            guard matches(connection), pending?.requestID == requestID else { return nil }
            accept(receipt)
            return outcome?.pending.requestID == requestID && outcome?.status != "unconfirmed" ? receipt : nil
        } catch {
            guard matches(connection), outcome?.pending.requestID != requestID else { return nil }
            // Automatic cleanup can remove the Session before the deletion command is registered.
            if let failure = error as? ClientServiceFailure, Self.preDispatchCodes.contains(failure.code)
                || (kind == "task_delete" && failure.code == "SESSION_NOT_FOUND") {
                pending = nil; flush()
                notice = backgroundCreation ? ClientCreationMessage.failureDescription(failure) : Self.explain(failure, label: label)
            } else if let failure = error as? ClientConnectionError,
                      failure == .httpStatus(401) || failure == .httpStatus(403) ||
                        (failure == .httpStatus(404) && journal != .deletion) {
                pending = nil; flush(); notice = PadConnection.explain(failure)
            } else if backgroundCreation {
                notice = ClientCreationMessage.failureDescription(error)
            } else if journal == .deletion, pending != nil {
                notice = ""
            } else {
                notice = pending == nil ? PadConnection.explain(error) : "\(label)的结果尚未确认；已保留请求，不会重复执行。"
            }
            return nil
        }
    }

    // Only a pending request starts a short recovery sequence. A new foreground
    // or connection can resume it. No timer runs while idle or offline.
    func recover(_ connection: PadConnection, requestID: String, delays: [Duration]? = nil) async {
        let intervals = delays ?? (journal == .deletion ? [.seconds(3), .seconds(6), .seconds(12)] : [.seconds(3)])
        for interval in intervals {
            do { try await Task.sleep(for: interval) } catch { return }
            guard !Task.isCancelled, matches(connection), pending?.requestID == requestID,
                  !recoveryBlocked, connection.connected, connection.networkAvailable,
                  connection.recoveryBlockedMessage == nil else { return }
            await reconcile(connection)
            if pending?.requestID != requestID || reconciliationDenied { return }
        }
    }

    /// No recovery path can issue a second mutation.
    func reconcile(_ connection: PadConnection) async {
        guard !recoveryBlocked, matches(connection), let pending, !checking, !submitting else { return }
        checking = true
        reconciliationDenied = false
        defer { checking = false }
        do {
            let api = ClientSessionAPI(transport: try await connection.transport())
            guard matches(connection), !Task.isCancelled, self.pending == pending else { return }
            do {
                let receipt = try await api.receipt(requestId: pending.requestID)
                guard matches(connection), !Task.isCancelled, self.pending == pending else { return }
                accept(receipt)
                guard journal == .deletion, receipt.status == "unknown", receipt.schemaVersion == 1,
                      receipt.requestId == pending.requestID, receipt.journalKind == pending.kind else { return }
            } catch let error as ClientServiceFailure where journal == .deletion
                    && error.statusCode == 404 && error.code == "COMMAND_NOT_FOUND" {
                guard matches(connection), !Task.isCancelled, self.pending == pending else { return }
            }
            try await resolveDeletionTarget(pending, api: api, connection: connection)
        } catch {
            guard matches(connection), !Task.isCancelled, self.pending == pending else { return }
            if let failure = error as? ClientServiceFailure, [401, 403].contains(failure.statusCode) {
                reconciliationDenied = true
            }
            if let failure = error as? ClientConnectionError, failure == .httpStatus(401) || failure == .httpStatus(403) {
                reconciliationDenied = true
            }
            if journal != .deletion { notice = "暂时无法核对\(pending.label)的结果；请求已保留，请勿重复操作。" }
        }
    }

    func acceptPushed(_ receipt: ClientCommandReceipt) {
        guard !recoveryBlocked, pending?.requestID == receipt.requestId else { return }
        accept(receipt)
    }

    /// An expired or inconclusive receipt is not proof that deletion succeeded.
    /// Only a scoped read of the original target can release this request.
    private func resolveDeletionTarget(_ record: Pending, api: ClientSessionAPI, connection: PadConnection) async throws {
        let missing: Bool
        do {
            switch record.target {
            case .task(let id):
                let detail = try await api.workerSessionManagement(logicalSessionID: id)
                guard detail.schemaVersion == 1, detail.task.deletionStatus != "deleting" else { return }
            case .project(let id):
                let detail = try await api.projectManagement(projectId: id)
                guard detail.schemaVersion == 1, detail.project.id == id else { return }
            default: return
            }
            missing = false
        } catch let error as ClientServiceFailure where error.statusCode == 404 {
            switch (record.target, error.code) {
            case (.task, "SESSION_NOT_FOUND"), (.project, "PROJECT_NOT_FOUND"): missing = true
            default: throw error
            }
        }
        guard matches(connection), !Task.isCancelled, pending == record else { return }
        outcome = Outcome(pending: record, status: missing ? "target_absent" : "target_present", errorCode: nil, result: nil)
        pending = nil
        flush()
        notice = missing ? "" : PadL10n("未收到删除结果，该项目或会话仍存在。")
    }

    private func accept(_ receipt: ClientCommandReceipt) {
        guard let pending, receipt.schemaVersion == 1, receipt.requestId == pending.requestID, receipt.journalKind == pending.kind else {
            notice = "操作回执不匹配，已保留原请求。"; return
        }
        // POST, push, and receipt recovery must all check the same captured Session.
        if receipt.status == "completed", validateCompletion?(receipt) == false {
            self.pending = nil
            flush()
            notice = "模式切换回执与当前会话不匹配"
            return
        }
        switch receipt.status {
        case "completed":
            if let owner = pending.target.ownerID {
                guard let result = receipt.entityResult,
                      (result.logicalSessionId ?? result.workerSessionId) == owner,
                      result.workerSessionId == nil || result.workerSessionId == owner else {
                    notice = "操作回执与目标会话不匹配，已保留原请求。"
                    return
                }
            }
            if pending.kind == "project_delete", case .project(let id) = pending.target,
               receipt.entityResult?.projectId != id { return }
            outcome = Outcome(pending: pending, status: "completed", errorCode: nil, result: receipt.entityResult)
            self.pending = nil
            flush()
            notice = journal == .deletion || pending.backgroundCreation == true ? "" : "\(pending.label)已完成。"
            completedNotice = !notice.isEmpty
        case "failed" where pending.kind == "chat_create":
            outcome = Outcome(pending: pending, status: "failed", errorCode: receipt.errorCode, result: nil)
            self.pending = nil; flush()
            notice = ClientCreationMessage.failureDescription(code: receipt.errorCode)
        case "rejected":
            outcome = Outcome(pending: pending, status: "rejected", errorCode: receipt.errorCode, result: nil)
            self.pending = nil; flush()
            notice = Self.explain(ClientServiceFailure(statusCode: 409, code: receipt.errorCode ?? "REJECTED"), label: pending.label)
        case "unknown":
            // The host has no final receipt. Deletions require a target read.
            if journal == .deletion { return }
            outcome = Outcome(pending: pending, status: "unconfirmed", errorCode: receipt.errorCode, result: nil)
            self.pending = nil; flush()
            if pending.kind == "chat_create" {
                notice = "Mac 未能确认会话创建完成（\(receipt.errorCode ?? "CHAT_CREATION_UNCERTAIN")）。请先核对会话列表，再决定是否重新创建。"
                return
            }
            notice = "\(pending.label)的结果不确定，请刷新列表核对；未重复执行。"
        default:
            if journal != .deletion { notice = "正在执行\(pending.label)…" }
        }
    }

    static func explain(_ failure: ClientServiceFailure, label: String) -> String {
        switch failure.code {
        case "PROJECT_REPOSITORY_ROOT_REQUIRED": return ClientProjectDirectory.rootRequiredMessage
        case "COORDINATION_ISOLATION_UNSUPPORTED": return "当前 Provider 不支持 Super Agent 模式。"
        case "COORDINATION_SESSION_REQUIRED": return "请选择当前可用的任务会话。"
        case "COORDINATION_SWITCH_BUSY": return "请求正在启动，请稍后重试切换模式。"
        case "TASK_DELETING": return "该会话正在删除，无法\(label)。"
        case "PROJECT_TASK_DELETING": return "项目内有会话正在删除，请稍后再试。"
        case "WORKSPACE_RETIRED": return "工作树已回收，请在 Mac 的会话详情中恢复工作树。"
        case "TASK_ARCHIVED": return "会话已归档。"
        case "TASK_NOT_ARCHIVED": return "会话未归档。"
        case "TASK_COMPLETED": return "该会话已归档。"
        case "TASK_ARCHIVE_BUSY": return "请等待会话执行和排队消息处理完毕，再归档。"
        case "TASK_ARCHIVE_PENDING_WAKE": return "请先取消等待执行的计划任务，再归档。"
        case "TASK_SESSION_NOT_FOUND", "SESSION_NOT_AVAILABLE": return "该会话暂时无法重启。"
        case "TASK_DELETE_FORBIDDEN": return "Mac 端拒绝了此设备的删除请求。"
        case "TASK_DELETE_IN_PROGRESS": return "该会话已有删除作业，请等待处理完成。"
        case "CONFLICT_PROCESSING_ACTIVE": return "合并作业或会话仍在处理中，请等待结束后重新检查。"
        case "SESSION_NOT_FOUND", "TASK_NOT_FOUND": return "会话已不存在，可能已被回收或删除。请刷新列表。"
        case "IDEMPOTENCY_CONFLICT": return "请求与已有记录冲突，未执行；请刷新后重试。"
        case "INVALID_TASK_COMMAND", "INVALID_PROJECT_COMMAND", "INVALID_WORK_COMMAND": return "输入不符合要求，未执行。"
        default: return PadConnection.explain(failure)
        }
    }

    func flush() {
        if pending == nil { validateCompletion = nil }
        guard !recoveryBlocked else { return }
        if let pending, let data = try? JSONEncoder().encode(pending) {
            defaults.set(data, forKey: storageKey)
        } else {
            defaults.removeObject(forKey: storageKey)
        }
    }
}

@MainActor
enum PadSuperMode {
    static func setting(connection: PadConnection, workspace: PadWorkspace, commands: PadEntityCommandState,
                        sessionID: String) -> ConversationSuperModeSetting? {
        guard let session = workspace.detailSession(sessionID) else { return nil }
        let scope = connection.businessDisplayScope(sessionID: session.id, workerSessionID: session.workerSessionId, projectID: session.projectId)
        guard let mode = workspace.superMode(for: session, scope: scope) else { return nil }
        @MainActor func isCurrent() -> Bool {
            guard connection.connected, commands.matches(connection), workspace.selection == sessionID,
                  let current = workspace.detailSession(sessionID), !current.archived,
                  workspace.superMode(for: current, scope: scope) == mode,
                  connection.businessDisplayScope(sessionID: current.id, workerSessionID: current.workerSessionId, projectID: current.projectId) == scope
            else { return false }
            if let id = mode.workerSessionID, let task = workspace.shortcutTaskByID[id] {
                return !task.archived && task.deletionStatus == nil &&
                    (task.currentSessionId == mode.sessionID || task.currentSessionId == mode.ownerID)
            }
            return true
        }
        return ConversationSuperModeSetting(mode: mode, scope: scope, available: !commands.isBusy && isCurrent()) { [connection] enabled, owner in
            guard owner == mode.ownerID, !commands.isBusy, isCurrent() else { return "当前会话暂时无法切换模式" }
            let label = "切换 Super Agent 模式"
            var submittedID: String?
            let receipt = await commands.run(connection, target: .task(owner),
                kind: ClientWorkerSessionCommand.update.kind, label: label, canSubmit: isCurrent, validate: { [weak connection] receipt in
                    guard let connection, let submittedID,
                          connection.businessDisplayScope(sessionID: mode.sessionID, workerSessionID: mode.workerSessionID,
                              projectID: scope.projectID) == scope else { return false }
                    return mode.confirms(receipt, requestID: submittedID, enabled: enabled)
                }) { api, requestID in
                submittedID = requestID
                var request = ClientWorkerSessionUpdate(requestId: requestID)
                request.coordinationEnabled = enabled
                return try await api.workerSessionCommand(logicalSessionID: owner, command: .update, body: request)
            }
            guard commands.matches(connection),
                  connection.businessDisplayScope(sessionID: session.id, workerSessionID: session.workerSessionId, projectID: session.projectId) == scope
            else { return "会话连接已切换" }
            guard let receipt, let submittedID else {
                return commands.notice.isEmpty ? "模式切换失败" : commands.notice
            }
            guard mode.confirms(receipt, requestID: submittedID, enabled: enabled) else {
                return receipt.status == "completed" ? "模式切换回执与当前会话不匹配" : commands.notice
            }
            return nil
        }
    }
}

struct PadProjectNameDraft {
    var value = ""
    private(set) var suggestion = ""

    var usesDefaultName: Bool { value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    var canSubmit: Bool { usesDefaultName || EntityTitlePolicy.isValid(value) }
    var submittedName: String { usesDefaultName ? suggestion : value }

    func creationName(legacy: Bool) -> String {
        guard usesDefaultName else { return value }
        return legacy ? EntityTitlePolicy.generatedDefault(suggestion, fallback: "Project") : ""
    }

    mutating func selectDirectory(_ path: String?, defaultName: String? = nil) {
        let next = defaultName ?? path.map { ($0 as NSString).lastPathComponent } ?? ""
        suggestion = next == "/" ? "" : next
    }
}

@MainActor
struct PadProjectHost: Identifiable {
    let id: String
    let name: String
    var principalID: UUID? = nil
    let resolve: () -> PadConnection

    static func alternatives(to current: PadConnection, forCreation: Bool = false) -> [Self] {
        guard !current.additionalHost else { return [] }
        let devices = forCreation ? current.visibleWorkspaceDevices : current.workspaceDevices
        return devices.compactMap { device in
            switch device.route {
            case .current: return nil
            case .cloud(let id):
                guard let host = current.cloudHosts[id], host.serverID == device.id else { return nil }
                return Self(id: device.id, name: device.name) { host }
            case .paired(let id, _):
                return Self(id: id, name: device.name) { PadPairedHosts.shared.session(id: id, address: device.name) }
            case .relay(let host):
                guard host.canOperate else { return nil }
                return Self(id: device.id, name: host.name, principalID: host.principalId) { PadConnection(gateway: current, host: host) }
            }
        }
    }
}
