import Foundation

public struct ClientInventoryPage<Item: Decodable & Sendable>: Decodable, Sendable {
    public let schemaVersion: Int
    public let items: [Item]
    public let hasMore: Bool
    public let nextCursor: String?
}
public struct ClientProject: Codable, Sendable, Identifiable, Equatable, ClientProjectNaming {
    public var sessionAutomation: ProjectSessionAutomation?
    public var maintenanceBranch: String?
    public var maintenanceBranchIsMain: Bool?

    public mutating func applyMaintenanceBranch(_ branch: ClientProjectBranch) {
        maintenanceBranch = branch.name
        maintenanceBranchIsMain = branch.isMain
    }
    public let description: String?
    public let id: String
    public let name: String
    public let status: String
    /// Host advertises availability only; bytes come from `ClientInventory.projectAvatar`.
    public let hasAvatar: Bool
    public let updatedAt: String

    enum CodingKeys: String, CodingKey { case id, name, status, hasAvatar, updatedAt, description, sessionAutomation, maintenanceBranch, maintenanceBranchIsMain }
    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        name = try container.decode(String.self, forKey: .name)
        sessionAutomation = try container.decodeIfPresent(ProjectSessionAutomation.self, forKey: .sessionAutomation)
        maintenanceBranch = try container.decodeIfPresent(String.self, forKey: .maintenanceBranch)
        maintenanceBranchIsMain = try container.decodeIfPresent(Bool.self, forKey: .maintenanceBranchIsMain)
        description = try container.decodeIfPresent(String.self, forKey: .description)
        status = try container.decode(String.self, forKey: .status)
        hasAvatar = try container.decodeIfPresent(Bool.self, forKey: .hasAvatar) ?? false
        updatedAt = try container.decode(String.self, forKey: .updatedAt)
    }
}
public struct ClientWorkerSessionCoordinationDispatch: Codable, Sendable, Identifiable, Equatable, Hashable {
    public var id: String { dispatchId }
    public let dispatchId: String
    public let workerSessionId: String?
    public let title: String
    public let status: String
    public let errorCode: String?
    public let errorMessage: String?
    public var statusLabel: String {
        if ["waiting_dispatch", "blocked", "failed", "unknown"].contains(status), let errorMessage, !errorMessage.isEmpty {
            return errorMessage
        }
        return switch status {
        case "waiting_dispatch": "等待派发"
        case "waiting_workspace": "等待父工作区操作完成"
        case "accepted", "preparing": "准备中"
        case "queued": "排队中"
        case "running": "执行中"
        case "blocked": "等待处理"
        case "completed": "本轮执行完成 · 未代表验收"
        case "failed": "执行失败"
        case "cancelled": "已取消"
        case "unknown": "投递结果待核实"
        default: "状态待核实"
        }
    }
}

/// Inventory metadata for a worker logical session, including reservations
/// without a runtime projection. The optional currentSessionId is a row link.
public struct ClientWorkerSession: Codable, Sendable, Identifiable, Equatable {
    public let parentLogicalSessionId: String?
    public let parentWorkerSessionId: String?
    public let hierarchy: TaskHierarchySummary?
    public let resourceVersion: Int?
    public let id: String
    public let mainAgentId: String?
    public let providerId: String?
    public let replyPreview: String?
    public let revision: Int?
    public let createdAt: String?
    public let sortAt: String?
    public let title: String
    public let autoTitleEnabled: Bool
    public let coordinationEnabled: Bool
    public let coordinationDispatches: [ClientWorkerSessionCoordinationDispatch]
    public let projectId: String
    public let lifecycleState: String
    public let executionStatus: String
    public let logicalSessionId: String?
    public let currentSessionId: String?
    /// Mirrors the macOS outline `ConsoleScheduledWakeIcon` signal.
    public let hasPendingScheduledWake: Bool
    /// `deleting` / `delete_failed`; nil when the Task is not being deleted.
    public let deletionStatus: String?
    /// The macOS outline hides archived Tasks; older hosts omit the flag.
    public let archived: Bool
    public let updatedAt: String

    public let sessionPurpose: SessionPurpose?
    public let processingSource: String?

    enum CodingKeys: String, CodingKey {
        case mainAgentId, providerId, replyPreview, revision, createdAt, sortAt
        case processingSource, sessionPurpose
        case parentLogicalSessionId, parentWorkerSessionId, hierarchy, resourceVersion, coordinationEnabled, coordinationDispatches
        case logicalSessionId
        case id, title, autoTitleEnabled, projectId, lifecycleState, executionStatus, currentSessionId, hasPendingScheduledWake, deletionStatus, archived, updatedAt
    }
    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        mainAgentId = try container.decodeIfPresent(String.self, forKey: .mainAgentId)
        providerId = try container.decodeIfPresent(String.self, forKey: .providerId)
        replyPreview = try container.decodeIfPresent(String.self, forKey: .replyPreview)
        revision = try container.decodeIfPresent(Int.self, forKey: .revision)
        createdAt = try container.decodeIfPresent(String.self, forKey: .createdAt)
        sortAt = try container.decodeIfPresent(String.self, forKey: .sortAt)
        sessionPurpose = try container.decodeIfPresent(SessionPurpose.self, forKey: .sessionPurpose)
        processingSource = try container.decodeIfPresent(String.self, forKey: .processingSource)
        parentWorkerSessionId = try container.decodeIfPresent(String.self, forKey: .parentWorkerSessionId)
        parentLogicalSessionId = try ClientSessionOwnershipContract.workerOwner(id: parentWorkerSessionId,
            logicalSessionID: container.decodeIfPresent(String.self, forKey: .parentLogicalSessionId))
        hierarchy = try container.decodeIfPresent(TaskHierarchySummary.self, forKey: .hierarchy)
        resourceVersion = try container.decodeIfPresent(Int.self, forKey: .resourceVersion)
        id = try container.decode(String.self, forKey: .id)
        title = try container.decode(String.self, forKey: .title)
        autoTitleEnabled = try container.decodeIfPresent(Bool.self, forKey: .autoTitleEnabled) ?? true
        coordinationEnabled = try container.decodeIfPresent(Bool.self, forKey: .coordinationEnabled) ?? false
        coordinationDispatches = try container.decodeIfPresent([ClientWorkerSessionCoordinationDispatch].self, forKey: .coordinationDispatches) ?? []
        projectId = try container.decode(String.self, forKey: .projectId)
        lifecycleState = try container.decode(String.self, forKey: .lifecycleState)
        executionStatus = try container.decode(String.self, forKey: .executionStatus)
        logicalSessionId = try ClientSessionOwnershipContract.workerOwner(id: id,
            logicalSessionID: container.decodeIfPresent(String.self, forKey: .logicalSessionId))
        currentSessionId = try container.decodeIfPresent(String.self, forKey: .currentSessionId)
        hasPendingScheduledWake = try container.decodeIfPresent(Bool.self, forKey: .hasPendingScheduledWake) ?? false
        deletionStatus = try container.decodeIfPresent(String.self, forKey: .deletionStatus)
        archived = try container.decodeIfPresent(Bool.self, forKey: .archived) ?? false
        updatedAt = try container.decode(String.self, forKey: .updatedAt)
    }
}
public struct ClientSession: Codable, Sendable, Identifiable, Equatable {
    public let sandbox: String?
    public let approvalPolicy: String?
    public let roleId: String?
    public let providerId: String?
    public let replyPreview: String?
    public let superAgentEnabled: Bool?
    public let superAgentRevision: Int?
    public var syncRevision: String? = nil
    public var executionTurn: ConversationExecutionTurn? = nil
    public var hasRunningRequestShadow = false
    public var runningRequestShadowCount = 0
    public let awaitingStartupBinding: Bool
    public let activeScheduledTaskCount: Int
    public var verificationPause: ClientVerificationPause? = nil
    public let summary: String?
    public let id: String
    public let logicalSessionId: String?
    public let archived: Bool
    public var lifecycleState: String? = nil
    public var parentLogicalSessionId: String? = nil
    public let shadowOwnerSessionId: String?

    /// For presentation only. The shadow retains its own runtime and logical IDs.
    public var outlineParentID: String? {
        sessionPurpose == .coordinationShadow ? shadowOwnerSessionId ?? workerSessionId : parentLogicalSessionId
    }

    public var routingVersion: Int? = nil
    public var bindingId: String? = nil
    public let title: String
    public let projectId: String?
    public let workerSessionId: String?
    public let sessionKind: String?
    public let executionStatus: String
    public let activityStatus: String?
    /// Read-receipt cursors; identical inputs to the desktop unread rule (`SessionReadAttention`).
    public let lastAgentMessageSequence: Int
    public let lastReadMessageSequence: Int
    /// Durable user or formal assistant reply time; excludes tool and stream updates.
    public let lastMessageAt: String?
    /// Host activity time is independent of metadata and progress updates.
    public let sortAt: String?
    public let pinned: Bool
    public let updatedAt: String

    public let sessionPurpose: SessionPurpose?
    public let processingSource: String?

    enum CodingKeys: String, CodingKey {
        case sandbox, approvalPolicy
        case processingSource, sessionPurpose, syncRevision, roleId, awaitingStartupBinding
        case providerId, replyPreview
        case archived, lifecycleState, parentLogicalSessionId, shadowOwnerSessionId, routingVersion, bindingId
        case id, logicalSessionId, title, projectId, workerSessionId, sessionKind, executionStatus, activityStatus, summary
        case hasRunningRequestShadow, runningRequestShadowCount, superAgentEnabled, superAgentRevision, activeScheduledTaskCount
        case lastAgentMessageSequence, lastReadMessageSequence, lastMessageAt, sortAt, pinned, updatedAt, verificationPause, executionTurn
    }
    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        roleId = try container.decodeIfPresent(String.self, forKey: .roleId)
        sandbox = try container.decodeIfPresent(String.self, forKey: .sandbox)
        approvalPolicy = try container.decodeIfPresent(String.self, forKey: .approvalPolicy)
        providerId = try container.decodeIfPresent(String.self, forKey: .providerId)
        replyPreview = try container.decodeIfPresent(String.self, forKey: .replyPreview)
        syncRevision = try container.decodeIfPresent(String.self, forKey: .syncRevision)
        executionTurn = try container.decodeIfPresent(ConversationExecutionTurn.self, forKey: .executionTurn)
        enum Links: CodingKey { case parentWorkerSessionId }
        let links = try decoder.container(keyedBy: Links.self)
        shadowOwnerSessionId = try container.decodeIfPresent(String.self, forKey: .shadowOwnerSessionId)
        sessionPurpose = shadowOwnerSessionId == nil ? try container.decodeIfPresent(SessionPurpose.self, forKey: .sessionPurpose) : .coordinationShadow
        processingSource = try container.decodeIfPresent(String.self, forKey: .processingSource)
        superAgentEnabled = try container.decodeIfPresent(Bool.self, forKey: .superAgentEnabled)
        superAgentRevision = try container.decodeIfPresent(Int.self, forKey: .superAgentRevision)
        hasRunningRequestShadow = try container.decodeIfPresent(Bool.self, forKey: .hasRunningRequestShadow) ?? false
        awaitingStartupBinding = try container.decodeIfPresent(Bool.self, forKey: .awaitingStartupBinding) ?? false
        activeScheduledTaskCount = try container.decodeIfPresent(Int.self, forKey: .activeScheduledTaskCount) ?? 0
        runningRequestShadowCount = try container.decodeIfPresent(Int.self, forKey: .runningRequestShadowCount) ?? (hasRunningRequestShadow ? 1 : 0)
        verificationPause = try container.decodeIfPresent(ClientVerificationPause.self, forKey: .verificationPause)
        id = try container.decode(String.self, forKey: .id)
        let owner = try container.decodeIfPresent(String.self, forKey: .logicalSessionId)
        archived = try container.decodeIfPresent(Bool.self, forKey: .archived) ?? false
        lifecycleState = try container.decodeIfPresent(String.self, forKey: .lifecycleState)
        parentLogicalSessionId = try ClientSessionOwnershipContract.workerOwner(
            id: links.decodeIfPresent(String.self, forKey: .parentWorkerSessionId),
            logicalSessionID: container.decodeIfPresent(String.self, forKey: .parentLogicalSessionId))
        routingVersion = try container.decodeIfPresent(Int.self, forKey: .routingVersion)
        bindingId = try container.decodeIfPresent(String.self, forKey: .bindingId)
        title = try container.decode(String.self, forKey: .title)
        projectId = try container.decodeIfPresent(String.self, forKey: .projectId)
        workerSessionId = try container.decodeIfPresent(String.self, forKey: .workerSessionId)
        let kind = try container.decodeIfPresent(String.self, forKey: .sessionKind)
        if kind?.trimmingCharacters(in: .whitespacesAndNewlines) == "workChat" {
            throw DecodingError.dataCorruptedError(forKey: .sessionKind, in: container, debugDescription: "Obsolete session kind workChat. Expected projectChat.")
        }
        sessionKind = kind
        logicalSessionId = try ClientSessionOwnershipContract.runtimeOwner(isWorker: kind == "worker",
            logicalSessionID: owner, workerSessionID: workerSessionId,
            isShadow: sessionPurpose == .coordinationShadow, shadowOwnerID: shadowOwnerSessionId)
        summary = try container.decodeIfPresent(String.self, forKey: .summary)
        executionStatus = try container.decode(String.self, forKey: .executionStatus)
        activityStatus = try container.decodeIfPresent(String.self, forKey: .activityStatus)
        lastAgentMessageSequence = try container.decodeIfPresent(Int.self, forKey: .lastAgentMessageSequence) ?? 0
        lastReadMessageSequence = try container.decodeIfPresent(Int.self, forKey: .lastReadMessageSequence) ?? 0
        lastMessageAt = try container.decodeIfPresent(String.self, forKey: .lastMessageAt)
        sortAt = try container.decodeIfPresent(String.self, forKey: .sortAt)
        pinned = try container.decodeIfPresent(Bool.self, forKey: .pinned) == true
        updatedAt = try container.decode(String.self, forKey: .updatedAt)
    }

    /// True when the agent finished and produced messages the user has not opened yet.
    public var needsUserAttention: Bool {
        SessionReadAttention.needsUserAttention(executionStatus: executionStatus,
            lastAgentMessageSequence: lastAgentMessageSequence, lastReadMessageSequence: lastReadMessageSequence)
    }
}

/// Unread policy shared with macOS `sessionNeedsUserAttention` / `SessionReadAcknowledgementPolicy`.
public enum SessionReadAttention {
    public static func needsUserAttention(executionStatus: String, lastAgentMessageSequence: Int, lastReadMessageSequence: Int) -> Bool {
        SessionExecutionState(executionStatus: executionStatus) == .complete && lastAgentMessageSequence > lastReadMessageSequence
    }
    /// Sequence to acknowledge when the session is opened; nil when nothing new to submit.
    public static func sequenceForOpenedSession(lastAgentMessageSequence: Int, lastReadMessageSequence: Int,
                                                alreadySubmittedSequence: Int?) -> Int? {
        guard lastAgentMessageSequence > lastReadMessageSequence,
              lastAgentMessageSequence > (alreadySubmittedSequence ?? 0) else { return nil }
        return lastAgentMessageSequence
    }
}

public struct ClientReadReceipt: Decodable, Sendable, Equatable {
    public let schemaVersion: Int
    public let sessionId: String
    public let lastAgentMessageSequence: Int
    public let lastReadMessageSequence: Int
}
public struct ClientInventory: Sendable {
    private let transport: BackendTransport
    public init(transport: BackendTransport) { self.transport = transport }
    public func projects(cursor: String? = nil) async throws -> ClientInventoryPage<ClientProject> { try await page("projects", cursor: cursor) }
    public func workerSessions(cursor: String? = nil) async throws -> ClientInventoryPage<ClientWorkerSession> { try await page("worker-sessions", cursor: cursor) }
    public func sessions(cursor: String? = nil, archived: Bool = false) async throws -> ClientInventoryPage<ClientSession> { try await page("sessions", cursor: cursor, archived: archived) }
    public func completeInventory() async throws -> (projects: [ClientProject], tasks: [ClientWorkerSession], sessions: [ClientSession]) {
        (try await allPages("projects"), try await allPages("worker-sessions"), try await allPages("sessions"))
    }

    private func allPages<Row: Decodable & Identifiable & Sendable>(_ kind: String) async throws -> [Row] where Row.ID == String {
        var rows: [Row] = []
        var offsets: [String: Int] = [:]
        var cursor: String?
        var seen = Set<String>()
        repeat {
            try Task.checkCancellation()
            let response: ClientInventoryPage<Row> = try await page(kind, cursor: cursor)
            for row in response.items {
                if let index = offsets[row.id] { rows[index] = row }
                else { offsets[row.id] = rows.count; rows.append(row) }
            }
            cursor = response.nextCursor
            if let cursor, !seen.insert(cursor).inserted { throw ClientConnectionError.invalidResponse }
        } while cursor != nil
        return rows
    }

    /// Raw managed avatar bytes for an active Project (`nil` when the host has none). Callers decode off-main.
    public func projectAvatar(id: String) async throws -> (data: Data, contentType: String?)? {
        let request = try transport.endpoint.request(path: ["client", "v1", "projects", id, "avatar"])
        do {
            let (data, response) = try await transport.data(for: request)
            return (data, response.value(forHTTPHeaderField: "Content-Type"))
        } catch let failure as ClientServiceFailure where failure.statusCode == 404 {
            return nil
        }
    }
    private func page<Item>(_ kind: String, cursor: String?, archived: Bool = false) async throws -> ClientInventoryPage<Item> {
        var query = [URLQueryItem(name: "limit", value: "50")] + (cursor.map { [URLQueryItem(name: "cursor", value: $0)] } ?? [])
        if archived { query.append(URLQueryItem(name: "archived", value: "true")) }
        let request = try transport.endpoint.request(path: ["client", "v1", kind], query: query)
        let (data, _) = try await transport.data(for: request)
        let result = try JSONDecoder().decode(ClientInventoryPage<Item>.self, from: data)
        guard result.schemaVersion == 1 else { throw ClientConnectionError.invalidResponse }
        return result
    }
}

extension ClientSession {
    public func terminalTurn(aheadOf pageRevision: String?, activeTurnID: String?) -> ConversationExecutionTurn? {
        guard let pageRevision, let syncRevision,
              let local = try? SyncRevision(.string(pageRevision)),
              let remote = try? SyncRevision(.string(syncRevision)), local < remote,
              let turn = executionTurn, turn.turnId == activeTurnID,
              let state = SessionExecutionState(executionStatus: turn.status),
              [.complete, .failed, .cancelled].contains(state) else { return nil }
        return turn
    }
}
