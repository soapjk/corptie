import Foundation
import CryptoKit
import Observation
import CorptieClientCore
import CorptieConversation

/// One Project / Task management command at a time (the macOS outline context menus).
/// The request id is persisted before the POST so a lost response is reconciled by
/// reading the receipt; the POST itself is never replayed (§10.2).
@MainActor @Observable
final class PadEntityCommandState {
    enum Target: Codable, Equatable {
        case chats
        case session(String)
        case task(String)
        case project(String)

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
    }
    struct Outcome: Equatable {
        let pending: Pending
        let status: String
        let errorCode: String?
        let result: ClientEntityCommandResult?
    }
    /// Codes the host guarantees are raised before any receipt is journaled.
    static let preDispatchCodes: Set<String> = ["INVALID_CREDENTIAL", "INVALID_TASK_COMMAND",
        "INVALID_WORK_COMMAND", "INVALID_WORK_ID", "WORK_NOT_FOUND", "AGENT_OUTSIDE_WORK",
        "INVALID_PROJECT_COMMAND", "PROJECT_REPOSITORY_ROOT_REQUIRED", "INVALID_CHAT_CREATION", "INVALID_TASK_ID", "INVALID_PROJECT_ID", "TASK_NOT_FOUND", "PROJECT_NOT_FOUND", "AGENT_OUTSIDE_PROJECT",
        "AGENT_NOT_FOUND", "IDEMPOTENCY_CONFLICT", "CAPABILITY_UNSUPPORTED", "ROUTE_NOT_AVAILABLE", "COMMAND_JOURNAL_FULL"]

    private let serverID: String
    private let address: String
    private let deviceID: String?
    private let defaults: UserDefaults
    private let storageKey: String
    private(set) var pending: Pending?
    private(set) var submitting = false
    private(set) var checking = false
    private(set) var recoveryBlocked = false
    private(set) var reconciliationDenied = false
    /// Last final outcome; the view refreshes inventory when it changes.
    private(set) var outcome: Outcome?
    @ObservationIgnored private var validateCompletion: ((ClientCommandReceipt) -> Bool)?
    var notice = ""

    init(connection: PadConnection, defaults: UserDefaults = .standard) {
        serverID = connection.serverID; address = connection.address; deviceID = connection.deviceID
        self.defaults = defaults
        let keyData = try! JSONEncoder().encode([serverID, address, deviceID ?? ""])
        storageKey = "entityCommand:" + SHA256.hash(data: keyData).map { String(format: "%02x", $0) }.joined()
        if let data = defaults.data(forKey: storageKey) {
            if let record = try? JSONDecoder().decode(Pending.self, from: data) {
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

    func isPending(_ target: Target) -> Bool { pending?.target == target }

    /// Runs one command. Returns the receipt when the host answered; `nil` when the
    /// request was refused before dispatch or the outcome is still unknown.
    @discardableResult
    func run(_ connection: PadConnection, target: Target, kind: String, label: String,
             backgroundCreation: Bool = false,
             canSubmit: () -> Bool = { true }, validate: ((ClientCommandReceipt) -> Bool)? = nil,
             send: (ClientSessionAPI, String) async throws -> ClientCommandReceipt) async -> ClientCommandReceipt? {
        guard matches(connection), !isBusy else { return nil }
        submitting = true; notice = ""
        defer { submitting = false }
        let requestID = UUID().uuidString
        do {
            let api = ClientSessionAPI(transport: try await connection.transport())
            guard matches(connection), !Task.isCancelled, pending == nil, canSubmit() else { return nil }
            validateCompletion = validate
            pending = Pending(requestID: requestID, kind: kind, target: target, label: label,
                              backgroundCreation: backgroundCreation ? true : nil)
            flush()
            let receipt = try await send(api, requestID)
            guard matches(connection) else { return nil }
            if pending?.requestID == requestID { accept(receipt) }
            guard outcome?.pending.requestID == requestID else { return nil }
            trackDeletion(connection)
            return receipt
        } catch {
            guard matches(connection) else { return nil }
            // Automatic cleanup can remove the Session before the deletion command is registered.
            if let failure = error as? ClientServiceFailure, Self.preDispatchCodes.contains(failure.code)
                || (kind == "task_delete" && failure.code == "SESSION_NOT_FOUND") {
                pending = nil; flush(); notice = Self.explain(failure, label: label)
            } else if let failure = error as? ClientConnectionError,
                      failure == .httpStatus(401) || failure == .httpStatus(403) || failure == .httpStatus(404) {
                pending = nil; flush(); notice = PadConnection.explain(failure)
            } else {
                notice = pending == nil ? PadConnection.explain(error) : "\(label)的结果尚未确认；已保留请求，不会重复执行。"
            }
            return nil
        }
    }

    /// Queries the receipt only; never re-sends.
    func reconcile(_ connection: PadConnection) async {
        guard !recoveryBlocked, matches(connection), let pending, !checking else { return }
        checking = true
        defer { checking = false }
        do {
            let api = ClientSessionAPI(transport: try await connection.transport())
            guard matches(connection), !Task.isCancelled else { return }
            let receipt = try await api.receipt(requestId: pending.requestID)
            guard matches(connection), !Task.isCancelled else { return }
            reconciliationDenied = false
            accept(receipt)
            if outcome?.pending.requestID == pending.requestID { trackDeletion(connection) }
        } catch {
            guard matches(connection), !Task.isCancelled else { return }
            if let failure = error as? ClientServiceFailure, failure.code == "INVALID_CREDENTIAL" {
                reconciliationDenied = true
            }
            if let failure = error as? ClientConnectionError, failure == .httpStatus(401) || failure == .httpStatus(403) {
                reconciliationDenied = true
            }
            notice = "暂时无法核对\(pending.label)的结果；请求已保留，请勿重复操作。"
        }
    }

    func acceptPushed(_ receipt: ClientCommandReceipt) {
        guard !recoveryBlocked, pending?.requestID == receipt.requestId else { return }
        accept(receipt)
    }

    private func trackDeletion(_ connection: PadConnection) {
        if outcome?.pending.kind == "task_delete", let operation = outcome?.result?.operationId {
            PadOperationNotifications.shared.track(operation, kind: "task_delete")
            PadOperationNotifications.shared.recover(connection: connection)
        }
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
            outcome = Outcome(pending: pending, status: "completed", errorCode: nil, result: receipt.entityResult)
            self.pending = nil
            flush()
            if pending.backgroundCreation == true {
                notice = ""
                return
            }
            notice = pending.kind == "task_delete"
                ? "会话删除请求已提交，后台清理状态会随列表更新。"
                : "\(pending.label)已完成。"
        case "rejected":
            outcome = Outcome(pending: pending, status: "rejected", errorCode: receipt.errorCode, result: nil)
            self.pending = nil; flush()
            notice = Self.explain(ClientServiceFailure(statusCode: 409, code: receipt.errorCode ?? "REJECTED"), label: pending.label)
        case "unknown":
            // Durable on the host as uncertain; it will not change, so stop polling and tell the user to check.
            outcome = Outcome(pending: pending, status: "unknown", errorCode: receipt.errorCode, result: nil)
            self.pending = nil; flush()
            if pending.kind == "chat_create" {
                notice = "Mac 未能确认会话创建完成（\(receipt.errorCode ?? "CHAT_CREATION_UNCERTAIN")）。请先核对会话列表，再决定是否重新创建。"
                return
            }
            notice = "\(pending.label)的结果不确定，请刷新列表核对；未重复执行。"
        default:
            notice = "正在执行\(pending.label)…"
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
    let resolve: () -> PadConnection

    static func alternatives(to current: PadConnection, forCreation: Bool = false) -> [Self] {
        guard !current.additionalHost else { return [] }
        let devices = forCreation ? current.visibleWorkspaceDevices : current.workspaceDevices
        return devices.compactMap { device in
            switch device.route {
            case .current: return nil
            case .paired(let id, _):
                return Self(id: id, name: device.name) { PadPairedHosts.shared.session(id: id, address: device.name) }
            case .relay(let host):
                guard host.canOperate else { return nil }
                return Self(id: device.id, name: host.name) { PadConnection(gateway: current, host: host) }
            }
        }
    }
}
