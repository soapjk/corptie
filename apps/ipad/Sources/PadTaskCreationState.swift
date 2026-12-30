import Foundation
import CryptoKit
import Observation
import CorptieClientCore

/// An explicit group expansion takes precedence until the next session open.
/// The device UUID identifies one authenticated outline, even for identical project/role IDs.
struct PadCreationFocus {
    enum Group: Equatable {
        case project(String)
        case bot(String)
    }
    private(set) var expansion: (device: UUID, group: Group)?

    mutating func disclose(_ group: Group, on device: UUID, expanded: Bool) {
        if expanded { expansion = (device, group) }
    }

    mutating func openedSession() { expansion = nil }

    mutating func collapseBots() {
        if case .bot = expansion?.group { expansion = nil }
    }

    func target(on device: UUID, selected: ClientSession?) -> Group? {
        if let expansion { return expansion.device == device ? expansion.group : nil }
        if let project = selected?.projectId { return .project(project) }
        if let selected, selected.isPersonalChat, let role = selected.roleId { return .bot(role) }
        return nil
    }
}

/// The same role identifier on another host is a different BOT.
struct PadChatPreset: Identifiable {
    let roleID: String
    var id: String { roleID }
    private let scope: String
    private let address: String

    @MainActor init(roleID: String, connection: PadConnection) {
        self.roleID = roleID
        scope = connection.automationNotificationScope
        address = connection.address
    }

    @MainActor func matches(_ connection: PadConnection) -> Bool {
        scope == connection.automationNotificationScope && address == connection.address
    }
}

/// Match the creation result to the originating request and project.
struct PadConversationCreationReceipt {
    let requestID: String
    let sessionID: String
    let owner: String?

    init?(chat outcome: PadEntityCommandState.Outcome, matching request: String?) {
        guard outcome.pending.requestID == request, outcome.pending.kind == "chat_create",
              outcome.pending.target == .chats, outcome.status == "completed",
              let session = outcome.result?.sessionId, !session.isEmpty else { return nil }
        requestID = outcome.pending.requestID
        sessionID = session
        owner = outcome.result?.logicalSessionId
    }

    @MainActor init?(task: PadTaskCreationState, receiptOnly: Bool = false) {
        guard !task.recoveryBlocked, let result = task.result, let pending = task.pending,
              pending.sourceSessionID.isEmpty || receiptOnly,
              let logicalID = try? ClientSessionOwnershipContract.requireLogicalID(result.workerSessionId),
              result.projectId == pending.input.projectId, !result.sessionId.isEmpty else { return nil }
        requestID = pending.input.requestId
        sessionID = result.sessionId
        owner = logicalID
    }
}

struct PadTaskDraft: Codable, Equatable {
    var parentWorkerSessionId: String?
    var title = ""
    var roleID = ""
    var providerID = ""
    var model = ""
    var reasoning = ""

    init() {}

    private enum LegacyKeys: CodingKey { case parentLogicalSessionId, parentTaskId }
    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        let legacy = try decoder.container(keyedBy: LegacyKeys.self)
        parentWorkerSessionId = try ClientWorkerSessionCreation.restoredParent(
            worker: values.decodeIfPresent(String.self, forKey: .parentWorkerSessionId),
            logical: legacy.decodeIfPresent(String.self, forKey: .parentLogicalSessionId),
            legacy: legacy.decodeIfPresent(String.self, forKey: .parentTaskId))
        title = try values.decode(String.self, forKey: .title)
        roleID = try values.decode(String.self, forKey: .roleID)
        providerID = try values.decode(String.self, forKey: .providerID)
        model = try values.decode(String.self, forKey: .model)
        reasoning = try values.decode(String.self, forKey: .reasoning)
    }
}

@MainActor @Observable
final class PadTaskCreationState {
    struct Pending: Codable {
        let sourceSessionID: String
        let input: ClientWorkerSessionCreation
    }
    private struct Entry: Codable {
        let pending: Pending
        let result: ClientWorkerSessionCreationResult?
    }
    // A project has one saved draft, but each submitted request owns its receipt.
    // Pending entries come first. Keep only the last success for reopening.
    private struct Record: Codable {
        var draft = PadTaskDraft()
        var requests: [Entry] = []
        var needsMigration = false

        private enum CodingKeys: CodingKey { case draft, requests }
        private enum LegacyKeys: CodingKey { case pending, result }

        init() {}

        init(from decoder: Decoder) throws {
            let values = try decoder.container(keyedBy: CodingKeys.self)
            draft = try values.decode(PadTaskDraft.self, forKey: .draft)
            if values.contains(.requests) {
                requests = try values.decode([Entry].self, forKey: .requests)
            } else {
                let legacy = try decoder.container(keyedBy: LegacyKeys.self)
                let result = try legacy.decodeIfPresent(ClientWorkerSessionCreationResult.self, forKey: .result)
                if let pending = try legacy.decodeIfPresent(Pending.self, forKey: .pending) {
                    requests = [Entry(pending: pending, result: result)]
                } else if result != nil {
                    throw ClientConnectionError.invalidResponse
                }
                needsMigration = true
            }
        }
    }
    let projectID: String
    private let serverID: String
    private let notifications: PadOperationNotifications
    private let notificationScope: String
    private let address: String
    private let deviceID: String?
    private let defaults: UserDefaults
    private let storageKey: String
    // A generated title must never overwrite a saved draft for another parent.
    @ObservationIgnored private var preservedTaskDraft: PadTaskDraft?
    var draft = PadTaskDraft() { didSet { if preservedTaskDraft == nil { scheduleSave() } } }
    private(set) var pending: Pending?
    private(set) var result: ClientWorkerSessionCreationResult?
    private(set) var submissionFailed = false
    private(set) var failedWorkerSessionID: String?
    var recoverySourceSessionID: String? { pending?.sourceSessionID }
    private(set) var options: ClientWorkerSessionCreationOptions?
    private var baseOptions: ClientWorkerSessionCreationOptions?
    @ObservationIgnored private var browsedOptions: ClientWorkerSessionCreationOptions?
    private(set) var loading = false
    private(set) var submitting = false
    private(set) var checking = false
    private(set) var recoveryBlocked = false
    private(set) var reconciliationDenied = false
    var notice = ""
    @ObservationIgnored private var saveTask: Task<Void, Never>?
    @ObservationIgnored private var optionsGeneration = 0

    private init(projectID: String, connection: PadConnection, defaults: UserDefaults, storageKey: String) {
        self.projectID = projectID
        notifications = connection.operationNotifications
        notificationScope = connection.operationScope
        serverID = connection.serverID; address = connection.address; deviceID = connection.deviceID
        self.defaults = defaults
        self.storageKey = storageKey
    }

    convenience init(projectID: String, connection: PadConnection, defaults: UserDefaults = .standard,
                     forConversation: Bool = false) {
        let keyData = try! JSONEncoder().encode([connection.serverID, connection.address, connection.deviceID ?? "", projectID])
        let key = "taskCreation:" + SHA256.hash(data: keyData).map { String(format: "%02x", $0) }.joined()
        self.init(projectID: projectID, connection: connection, defaults: defaults, storageKey: key)
        guard let record = readRecord() else { return }
        // A new composer must not adopt another submission, even after a restart.
        let saved = record.requests.first
        if forConversation { preservedTaskDraft = record.draft }
        // Keep historical runtime-only rows readable without granting write authority.
        if !forConversation || recoveryBlocked || (saved?.result != nil && saved?.result?.workerSessionId == nil) {
            draft = record.draft
            pending = saved?.pending
            result = saved?.result
            saveTask?.cancel()
        }
        if record.needsMigration && !recoveryBlocked { _ = writeRecord(record) }
    }

    private func readRecord() -> Record? {
        guard !recoveryBlocked else { return nil }
        guard let stored = defaults.object(forKey: storageKey) else { return Record() }
        guard let data = stored as? Data, let record = try? JSONDecoder().decode(Record.self, from: data),
              Set(record.requests.map { $0.pending.input.requestId }).count == record.requests.count,
              record.requests.allSatisfy({ !$0.pending.input.requestId.isEmpty && $0.pending.input.projectId == projectID
                  && ($0.result == nil || $0.result?.projectId == projectID) }) else {
            recoveryBlocked = true
            notice = "无法读取本地创建记录。为避免重复创建，已停止提交，请保留记录并检查。"
            return nil
        }
        if record.requests.contains(where: { entry in
            guard let parent = entry.pending.input.parentWorkerSessionId else { return false }
            return (try? ClientSessionOwnershipContract.requireLogicalID(parent)) == nil
        }) {
            recoveryBlocked = true
            notice = "旧请求的父会话无法确认，已在本机保留请求和草稿。"
        }
        return record
    }

    private func writeRecord(_ record: Record) -> Bool {
        guard !recoveryBlocked, !record.requests.contains(where: { $0.result != nil && $0.result?.workerSessionId == nil }),
              let data = try? JSONEncoder().encode(record) else { return false }
        defaults.set(data, forKey: storageKey)
        return true
    }

    func recoveries(on connection: PadConnection, excluding owned: Set<String>) -> [PadTaskCreationState] {
        guard matches(connection), let record = readRecord(), !recoveryBlocked else { return [] }
        return record.requests.compactMap { entry in
            guard entry.result == nil, !owned.contains(entry.pending.input.requestId) else { return nil }
            let state = PadTaskCreationState(projectID: projectID, connection: connection,
                                             defaults: defaults, storageKey: storageKey)
            state.preservedTaskDraft = record.draft
            state.pending = entry.pending
            return state
        }
    }

    func restoreDetailsIfAvailable() -> Bool {
        guard pending == nil, let saved = preservedTaskDraft,
              saved.title.utf16.count <= 512, EntityTitlePolicy.isValid(saved.title),
              saved.parentWorkerSessionId == draft.parentWorkerSessionId,
              let record = readRecord(), record.draft == saved,
              !record.requests.contains(where: { $0.result == nil && $0.pending.input.title == saved.title
                  && $0.pending.input.parentWorkerSessionId == saved.parentWorkerSessionId }) else { return false }
        draft = saved
        return true
    }

    func matches(_ connection: PadConnection) -> Bool {
        connection.serverID == serverID && connection.address == address && connection.deviceID == deviceID
    }

    var canSubmit: Bool {
        guard !submitting, pending == nil, result == nil, !recoveryBlocked,
              let options, options.project.id == projectID,
              options.roles.contains(where: { $0.id == draft.roleID }),
              options.providers.contains(where: { $0.id == draft.providerID && $0.available }) else { return false }
        if let parent = draft.parentWorkerSessionId {
            guard options.taskHierarchyCapabilities?.supportsChildCreation == true,
                  (try? ClientSessionOwnershipContract.requireLogicalID(parent)) != nil else { return false }
        }
        let title = draft.title
        guard !title.isEmpty, title.utf16.count <= 512,
              EntityTitlePolicy.isValid(title) else { return false }
        if !draft.model.isEmpty {
            guard options.providerId == draft.providerID, let model = options.models.first(where: { $0.id == draft.model }),
                  draft.reasoning.isEmpty || model.reasoningLevels.contains(draft.reasoning) else { return false }
        } else if !draft.reasoning.isEmpty { return false }
        return true
    }

    func selectProvider(_ id: String) {
        guard pending == nil else { return }
        draft.providerID = id; draft.model = ""; draft.reasoning = ""; options = baseOptions
    }
    func selectParent(_ parent: ClientWorkerSession?) {
        guard pending == nil,!submitting,parent == nil || parent?.projectId == projectID else {return}
        let changesScene = (draft.parentWorkerSessionId == nil) != (parent == nil)
        draft.parentWorkerSessionId = parent?.logicalSessionId ?? parent?.id
        if changesScene {
            let defaults = parent == nil ? baseOptions?.taskDefaults : baseOptions?.childTaskDefaults
            selectProvider(defaults?.providerId ?? "")
        }
    }

    private func creationOptions(_ api: ClientSessionAPI, provider: String? = nil) async throws -> ClientWorkerSessionCreationOptions {
        try await api.projectWorkerSessionOptions(projectID: projectID, providerID: provider)
    }

    /// The card may preview other providers without changing the draft or
    /// the validated catalog used by submit.
    func previewModels(_ connection: PadConnection, provider: String) async throws -> ClientProviderModels {
        guard matches(connection), pending == nil, !submitting else { throw ClientConnectionError.invalidCredential }
        let api = ClientSessionAPI(transport: try await connection.transport())
        let next = try await creationOptions(api, provider: provider)
        try Task.checkCancellation()
        guard matches(connection), next.project.id == projectID, next.providerId == provider,
              next.providers.contains(where: { $0.available && $0.id == provider })
        else { throw ClientConnectionError.invalidResponse }
        browsedOptions = next
        return .init(task: next)
    }

    func chooseConversationModel(_ value: SessionModelSelection) -> Bool {
        guard preservedTaskDraft != nil, pending == nil, !submitting, let id = value.providerId,
              baseOptions?.providers.contains(where: { $0.available && $0.id == id }) == true else { return false }
        let next = browsedOptions?.providerId == id ? browsedOptions : (options?.providerId == id ? options : baseOptions)
        let modelID = value.model ?? (value.reasoningLevel == nil ? "" : next?.currentModel ?? "")
        if !modelID.isEmpty {
            guard next?.providerId == id, let model = next?.models.first(where: { $0.id == modelID }),
                  value.reasoningLevel.map(model.reasoningLevels.contains) ?? true else { return false }
        }
        options = next
        draft.providerID = id
        draft.model = modelID
        draft.reasoning = modelID.isEmpty ? "" : value.reasoningLevel ?? ""
        return true
    }

    func loadOptions(_ connection: PadConnection, refresh: Bool = false) async {
        guard matches(connection), pending == nil, !recoveryBlocked else { return }
        optionsGeneration += 1
        let generation = optionsGeneration, provider = draft.providerID
        loading = true; notice = ""
        defer { if generation == optionsGeneration { loading = false } }
        do {
            let api = ClientSessionAPI(transport: try await connection.transport())
            guard matches(connection), !Task.isCancelled else { return }
            if baseOptions == nil || provider.isEmpty || refresh {
                let catalog = try await creationOptions(api)
                guard matches(connection), !Task.isCancelled, generation == optionsGeneration,
                      draft.providerID == provider else { return }
                guard catalog.project.id == projectID else { throw ClientConnectionError.invalidResponse }
                baseOptions = catalog
                options = catalog
                if draft.roleID.isEmpty {
                    draft.roleID = catalog.suggestedRoleID(forChild: draft.parentWorkerSessionId != nil) ?? ""
                }
                if !catalog.providers.contains(where: { $0.id == provider && $0.available }) {
                    let available = catalog.providers.filter(\.available)
                    let preferred = draft.parentWorkerSessionId == nil ? catalog.defaultProviderId
                        : catalog.childTaskDefaults?.providerId ?? catalog.defaultProviderId
                    let selected = available.first(where: { $0.id == preferred }) ?? available.first
                    if let selected {
                        selectProvider(selected.id)
                    } else { notice = "没有可用于创建会话的 Provider。" }
                    return
                }
            }
            let next = try await creationOptions(api, provider: provider)
            guard matches(connection), !Task.isCancelled, generation == optionsGeneration,
                  draft.providerID == provider, pending == nil, !submitting else { return }
            guard next.project.id == projectID, next.providerId == provider else { throw ClientConnectionError.invalidResponse }
            options = next
            let defaults = draft.parentWorkerSessionId == nil ? next.taskDefaults : next.childTaskDefaults
            let saved = defaults?.providerId == provider ? defaults : nil
            let useCatalog = draft.parentWorkerSessionId == nil || defaults == nil
            if draft.model.isEmpty, let model = saved?.model ?? (useCatalog ? next.currentModel : nil),
               let selected = next.models.first(where: { $0.id == model }) {
                draft.model = model
                let level = saved?.reasoningLevel ?? (useCatalog ? next.currentReasoningLevel : nil)
                draft.reasoning = level.flatMap { selected.reasoningLevels.contains($0) ? $0 : nil } ?? ""
            }
        } catch {
            guard generation == optionsGeneration, matches(connection), !Task.isCancelled else { return }
            guard pending == nil, !submitting else { return }
            options = baseOptions; notice = PadConnection.explain(error)
        }
    }

    func submit(_ connection: PadConnection, permissions: ComposerPermissionChoice? = nil, initialMessage: ClientCreationMessage? = nil,
                destinationAvailable: () -> Bool = { true }) async {
        guard matches(connection), canSubmit else { return }
        submitting = true; submissionFailed = false; notice = ""
        defer { submitting = false }
        var input = ClientWorkerSessionCreation(requestId: UUID().uuidString, projectId: projectID,
            title: draft.title.trimmingCharacters(in: .whitespacesAndNewlines), mainRoleId: draft.roleID, providerId: draft.providerID)
        input.permissions = permissions
        input.model = draft.model.isEmpty ? nil : draft.model
        input.parentWorkerSessionId = draft.parentWorkerSessionId
        input.reasoningLevel = draft.reasoning.isEmpty ? nil : draft.reasoning
        do {
            let api = ClientSessionAPI(transport: try await connection.transport())
            guard matches(connection), !Task.isCancelled, pending == nil else { return }
            guard destinationAvailable() else {
                notice = PadL10n("创建目标已变化，请重新选择。")
                return
            }
            pending = Pending(sourceSessionID: "", input: input)
            guard flush() else {
                pending = nil
                if notice.isEmpty { notice = "无法保存创建记录，未提交请求。" }
                return
            }
            let receipt = try await api.createProjectWorkerSession(input, initialMessage: initialMessage)
            guard matches(connection), pending?.input.requestId == input.requestId else { return }
            accept(receipt)
        } catch {
            guard matches(connection), result == nil, failedWorkerSessionID == nil, !submissionFailed else { return }
            // Only codes guaranteed to precede dispatch permit another submission.
            let rejectedCodes: Set<String> = ["INVALID_CREDENTIAL", "INVALID_TASK_CREATION", "INVALID_MESSAGE", "INVALID_CONFIGURATION", "BODY_TOO_LARGE",
                "INVALID_ENTITY_NAME", "INVALID_FIELD_TYPE", "TASK_OUTSIDE_PROJECT", "TASK_OUTSIDE_WORK", "AGENT_NOT_ASSIGNABLE",
                "AGENT_NOT_FOUND", "SOURCE_SESSION_CHANGED", "SOURCE_SESSION_NOT_FOUND", "SESSION_NOT_AVAILABLE",
                "PROVIDER_CAPABILITY_UNAVAILABLE", "CAPABILITY_UNAVAILABLE", "CAPABILITY_UNSUPPORTED", "ROUTE_NOT_AVAILABLE", "COMMAND_JOURNAL_FULL"]
            if let error = error as? ClientServiceFailure, rejectedCodes.contains(error.code) {
                clearRequest()
                notice = initialMessage == nil ? PadConnection.explain(error) : ClientCreationMessage.failureDescription(error)
            } else if initialMessage != nil {
                notice = ClientCreationMessage.failureDescription(error)
            } else {
                notice = pending == nil ? PadConnection.explain(error) : "创建结果尚未确认；已保留请求，不会重复提交。"
            }
        }
    }

    func reconcile(_ connection: PadConnection) async {
        guard !recoveryBlocked, matches(connection), let pending, result == nil, failedWorkerSessionID == nil,
              !submitting, !checking else { return }
        checking = true
        defer { checking = false }
        do {
            let api = ClientSessionAPI(transport: try await connection.transport())
            guard matches(connection), !Task.isCancelled, self.pending?.input.requestId == pending.input.requestId else { return }
            let receipt = try await api.receipt(requestId: pending.input.requestId)
            guard matches(connection), !Task.isCancelled, self.pending?.input.requestId == pending.input.requestId else { return }
            reconciliationDenied = false
            accept(receipt)
        } catch {
            guard matches(connection), !Task.isCancelled, self.pending?.input.requestId == pending.input.requestId,
                  result == nil, failedWorkerSessionID == nil else { return }
            if let failure = error as? ClientServiceFailure, failure.code == "INVALID_CREDENTIAL" {
                reconciliationDenied = true
            }
            if let failure = error as? ClientConnectionError,
               failure == .httpStatus(401) || failure == .httpStatus(403) { reconciliationDenied = true }
            notice = "暂时无法核对创建结果；请求与草稿已保留，请勿重复创建。"
        }
    }

    func acceptPushed(_ receipt: ClientCommandReceipt) {
        guard !recoveryBlocked, pending?.input.requestId == receipt.requestId else { return }
        accept(receipt)
    }

    private func accept(_ receipt: ClientCommandReceipt) {
        guard result == nil, failedWorkerSessionID == nil else { return }
        guard let pending, receipt.matchesWorkerSessionCreation(pending.input, sourceSessionID: pending.sourceSessionID) else {
            notice = "创建回执不匹配，已保留原请求。"; return
        }
        if receipt.status == "rejected" {
            clearRequest()
            notice = ClientCreationMessage.failureDescription(code: receipt.errorCode)
            return
        }
        if receipt.status == "failed", let value = receipt.creationResult, value.projectId == projectID,
           let owner = try? ClientSessionOwnershipContract.requireLogicalID(value.workerSessionId), value.startupOperationId != nil {
            failedWorkerSessionID = owner
            notice = "会话已保存，尚未启动。请查看启动状态与恢复，不要重复创建。"
            return
        }
        if receipt.status == "failed" {
            submissionFailed = true
            clearRequest()
            notice = ClientCreationMessage.failureDescription(code: receipt.errorCode)
            return
        }
        if let value = receipt.completedWorkerSession(in: projectID) {
            notifications.complete(.init(id: "environment:\(receipt.requestId)", category: .environment,
                outcome: .succeeded, name: "Environment preparation", sessionID: value.sessionId),
                expectedScope: notificationScope)
            result = value; notice = "会话已创建。"; flush()
        } else {
            notice = receipt.status == "dispatching" ? "正在创建 会话…" : "创建结果尚未确认；请核对已有会话，不要重复提交。"
        }
    }

    func startAnother() {
        guard result != nil, !submitting else { return }
        draft = PadTaskDraft(); baseOptions = nil; options = nil
        browsedOptions = nil; notice = ""; clearRequest()
    }

    func acceptRecovered(workerSessionId: String, sessionId: String) {
        guard failedWorkerSessionID == workerSessionId, !sessionId.isEmpty else { return }
        result = .init(workerSessionId: workerSessionId, sessionId: sessionId, projectId: projectID)
        failedWorkerSessionID = nil; notice = "会话已创建。"; flush()
    }

    private func clearRequest() {
        let id = pending?.input.requestId
        pending = nil
        result = nil
        persist(removing: id)
    }

    @discardableResult
    func flush() -> Bool { persist(removing: nil) }

    // MainActor serializes this read/modify/write, never the network operation.
    // Always merge into the latest record so a late reply cannot erase a sibling.
    @discardableResult
    private func persist(removing requestID: String?) -> Bool {
        saveTask?.cancel(); saveTask = nil
        guard var next = readRecord(), !recoveryBlocked else { return false }
        if preservedTaskDraft == nil { next.draft = draft }
        if let id = requestID ?? pending?.input.requestId {
            next.requests.removeAll { $0.pending.input.requestId == id }
        }
        if let pending {
            let entry = Entry(pending: pending, result: result)
            if result == nil {
                next.requests.insert(entry, at: 0)
            } else {
                next.requests.removeAll { $0.result != nil }
                next.requests.append(entry)
                if let saved = preservedTaskDraft, saved == next.draft,
                   saved.parentWorkerSessionId == pending.input.parentWorkerSessionId,
                   saved.title == pending.input.title {
                    next.draft = PadTaskDraft()
                    preservedTaskDraft = next.draft
                }
            }
        }
        return writeRecord(next)
    }

    private func scheduleSave() {
        saveTask?.cancel()
        saveTask = Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(250)) } catch { return }
            self?.flush()
        }
    }
}
