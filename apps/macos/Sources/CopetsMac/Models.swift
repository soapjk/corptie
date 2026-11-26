import Foundation
import CorptieClientCore
import CorptieConversation
import AppKit
import SwiftUI

enum SessionKind: String, Codable, Equatable, Sendable {
    case assistantChat
    case projectChat
    case worker
    case legacy

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let value = (try? container.decode(String.self))?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        self = value == "workChat" ? .projectChat : value.flatMap(Self.init(rawValue:)) ?? .legacy
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }
}

extension Decoder {
    func decodeRenamedValue<Value: RawRepresentable>(
        _ type: Value.Type, legacy: String, current: Value
    ) throws -> Value where Value.RawValue == String {
        let container = try singleValueContainer()
        let rawValue = try container.decode(String.self)
        if rawValue == legacy { return current }
        guard let value = Value(rawValue: rawValue) else {
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "Unknown \(type) value \(rawValue)")
        }
        return value
    }
}

enum SessionContextReferenceType: String, Codable, CaseIterable, Sendable {
    case localFile
    case webURL
    case project
    case task
    case agent
    case session

    init(from decoder: Decoder) throws {
        self = try decoder.decodeRenamedValue(Self.self, legacy: "work", current: .project)
    }
}

struct SessionContextReference: Identifiable, Codable, Equatable, Sendable {
    struct Metadata: Codable, Equatable, Sendable {
        let lastError: String?
    }
    let referenceId: String
    let ownerSessionId: String
    let targetType: SessionContextReferenceType
    let targetKey: String
    let targetId: String?
    let locator: String?
    let displayName: String
    let inclusionMode: String
    let enabled: Bool
    let priority: Int
    let status: String
    let snapshotTitle: String?
    let snapshotAt: String?
    let contentHash: String?
    let createdAt: String
    let updatedAt: String
    var metadata: Metadata? = nil

    var id: String { referenceId }
}

struct SessionContextReferenceListEnvelope: Decodable {
    let references: [SessionContextReference]
}

struct SessionContextReferenceEnvelope: Decodable {
    let reference: SessionContextReference
}

struct ConversationMention: Identifiable, Codable, Equatable, Sendable {
    enum TargetType: String, Codable, Sendable {
        case project
        case session
        case skill
        case mcp

        init(from decoder: Decoder) throws {
            self = try decoder.decodeRenamedValue(Self.self, legacy: "work", current: .project)
        }
    }

    let targetType: TargetType
    let targetId: String
    let displayName: String

    var id: String { "\(targetType.rawValue):\(targetId)" }
}

struct SessionAttention: Codable, Equatable, Sendable {
    let kind: String
    let reason: String?
    let sourceId: String?
    let updatedAt: String?
}

struct TaskSession: Identifiable, Codable, Equatable, Sendable {
    var verificationPause: ClientVerificationPause? = nil
    let id: String
    let title: String
    let agent: String
    let roleId: String?
    var sessionKind: SessionKind? = nil
    var projectId: String? = nil
    var taskId: String? = nil
    let status: TaskStatus
    var executionTurn: ConversationExecutionTurn? = nil
    var executionStatus: String? = nil
    var deliveryStatus: String? = nil
    var hasPendingScheduledWake: Bool? = nil
    var mailboxPendingCount: Int? = nil
    var mailboxUnreadCount: Int? = nil
    var providerConnectionStatus: String? = nil
    var syncHealth: String? = nil
    var transitionState: String? = nil
    var readiness: SessionReadiness? = nil
    var notReadyReason: SessionNotReadyReason? = nil
    let progress: Double
    let summary: String
    let suggestedOptions: [CodexApprovalOption]?
    let suggestedPrompt: String?
    let activityStatus: String?
    var updatedAt: String
    var lastMessageAt: String? = nil
    var lastAgentMessageSequence: Int? = nil
    var lastReadMessageSequence: Int? = nil
    var timelineRevision: Int? = nil
    var attention: SessionAttention? = nil
    let accent: Accent
    let archived: Bool?
    var archiveReason: String? = nil
    let pinned: Bool?
    let sortOrder: Double?
    let capabilities: SessionCapabilities?
    var external: ExternalSession?
    var actions: SessionActions? = nil

    var isConnected: Bool {
        SessionConnectionPresentation.isConnected(
            status: providerConnectionStatus ?? external?.connectionStatus,
            usesManualConnection: usesManualConnection
        )
    }

    var executionTaskStatus: TaskStatus {
        SessionExecutionState(executionStatus: executionStatus)
            .flatMap { TaskStatus(rawValue: $0.rawValue) } ?? status
    }

    var resolvedSessionKind: SessionKind {
        if let sessionKind { return sessionKind }
        if taskId?.isEmpty == false { return .worker }
        return projectId?.isEmpty == false ? .projectChat : .legacy
    }

    var hasValidProductClassification: Bool {
        resolvedSessionKind != .legacy
    }

    var allowsManualArchive: Bool {
        resolvedSessionKind == .assistantChat
    }

    var isConnecting: Bool {
        isConnectingStatus(external?.connectionStatus, provider: external?.provider)
    }

    var canSendNow: Bool {
        isReady
    }

    var isReady: Bool {
        readiness.map { $0 == .ready }
            ?? actions?.send.available
            ?? capabilities?.canSend
            ?? false
    }

    var canInterruptNow: Bool {
        actions?.interrupt.available ?? capabilities?.canInterrupt ?? false
    }

    var canResumeNow: Bool {
        actions?.resume?.available ?? capabilities?.canReconnect ?? false
    }

    var canPrepareExecutionNow: Bool {
        actions?.prepareExecution?.available ?? capabilities?.canPrepareExecution ?? false
    }

    var canSwitchModelNow: Bool {
        actions?.switchModel.available ?? capabilities?.canSwitchModel ?? false
    }

    var canSwitchReasoningNow: Bool {
        actions?.switchReasoning.available ?? capabilities?.canSwitchReasoning ?? false
    }

    var canSwitchProviderNow: Bool {
        actions?.switchProvider.available ?? false
    }

    var usesManualConnection: Bool {
        if let disconnect = actions?.disconnect {
            return disconnect.available || disconnect.reason != "CAPABILITY_UNSUPPORTED"
        }
        return external?.connectionStatus?.localizedCaseInsensitiveContains("pty") == true
    }

    var isUnboundSession: Bool {
        usesManualConnection && (external?.agentSessionId?.isEmpty ?? true)
    }

    var connectionColor: Color {
        if isUnboundSession {
            return CorptiePalette.unboundDot
        }
        return isConnected ? CorptiePalette.connectedDot : CorptiePalette.disconnected
    }
    // Legacy transport names remain stable; business code uses Role.
    enum CodingKeys: String, CodingKey {
        case verificationPause
        case id
        case title
        case agent
        case roleId = "agentId"
        case sessionKind
        case projectId
        case taskId
        case status
        case executionTurn
        case executionStatus
        case deliveryStatus
        case hasPendingScheduledWake
        case providerConnectionStatus
        case syncHealth
        case transitionState
        case readiness
        case notReadyReason
        case progress
        case summary
        case suggestedOptions
        case suggestedPrompt
        case activityStatus
        case updatedAt
        case lastMessageAt
        case lastAgentMessageSequence
        case lastReadMessageSequence
        case timelineRevision
        case attention
        case accent
        case archived
        case archiveReason
        case pinned
        case sortOrder
        case capabilities
        case external
        case actions
    }

    private enum LegacyKeys: String, CodingKey {
        case workId
    }
}

extension TaskSession {
    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        verificationPause = try values.decodeIfPresent(ClientVerificationPause.self, forKey: .verificationPause)
        id = try values.decode(String.self, forKey: .id)
        title = try values.decode(String.self, forKey: .title)
        agent = try values.decode(String.self, forKey: .agent)
        roleId = try values.decodeIfPresent(String.self, forKey: .roleId)
        sessionKind = try values.decodeIfPresent(SessionKind.self, forKey: .sessionKind)
        projectId = try values.contains(.projectId)
            ? values.decodeIfPresent(String.self, forKey: .projectId)
            : decoder.container(keyedBy: LegacyKeys.self).decodeIfPresent(String.self, forKey: .workId)
        taskId = try values.decodeIfPresent(String.self, forKey: .taskId)
        status = try values.decode(TaskStatus.self, forKey: .status)
        executionTurn = try values.decodeIfPresent(ConversationExecutionTurn.self, forKey: .executionTurn)
        executionStatus = try values.decodeIfPresent(String.self, forKey: .executionStatus)
        deliveryStatus = try values.decodeIfPresent(String.self, forKey: .deliveryStatus)
        hasPendingScheduledWake = try values.decodeIfPresent(Bool.self, forKey: .hasPendingScheduledWake)
        providerConnectionStatus = try values.decodeIfPresent(String.self, forKey: .providerConnectionStatus)
        syncHealth = try values.decodeIfPresent(String.self, forKey: .syncHealth)
        transitionState = try values.decodeIfPresent(String.self, forKey: .transitionState)
        readiness = try values.decodeIfPresent(SessionReadiness.self, forKey: .readiness)
        notReadyReason = try values.decodeIfPresent(SessionNotReadyReason.self, forKey: .notReadyReason)
        progress = try values.decode(Double.self, forKey: .progress)
        summary = try values.decode(String.self, forKey: .summary)
        suggestedOptions = try values.decodeIfPresent([CodexApprovalOption].self, forKey: .suggestedOptions)
        suggestedPrompt = try values.decodeIfPresent(String.self, forKey: .suggestedPrompt)
        activityStatus = try values.decodeIfPresent(String.self, forKey: .activityStatus)
        updatedAt = try values.decode(String.self, forKey: .updatedAt)
        lastMessageAt = try values.decodeIfPresent(String.self, forKey: .lastMessageAt)
        lastAgentMessageSequence = try values.decodeIfPresent(Int.self, forKey: .lastAgentMessageSequence)
        lastReadMessageSequence = try values.decodeIfPresent(Int.self, forKey: .lastReadMessageSequence)
        timelineRevision = try values.decodeIfPresent(Int.self, forKey: .timelineRevision)
        attention = try values.decodeIfPresent(SessionAttention.self, forKey: .attention)
        accent = try values.decode(Accent.self, forKey: .accent)
        archived = try values.decodeIfPresent(Bool.self, forKey: .archived)
        archiveReason = try values.decodeIfPresent(String.self, forKey: .archiveReason)
        pinned = try values.decodeIfPresent(Bool.self, forKey: .pinned)
        sortOrder = try values.decodeIfPresent(Double.self, forKey: .sortOrder)
        capabilities = try values.decodeIfPresent(SessionCapabilities.self, forKey: .capabilities)
        external = try values.decodeIfPresent(ExternalSession.self, forKey: .external)
        actions = try values.decodeIfPresent(SessionActions.self, forKey: .actions)
    }
}

struct SessionReadReceiptResponse: Decodable, Sendable {
    let sessionId: String
    let legacySessionId: String?
    let lastAgentMessageSequence: Int
    let lastReadMessageSequence: Int
}

struct PendingCollaborationConfirmation: Codable, Equatable, Sendable {
    let confirmationId: String
    let initiatorRoleId: String?
    let initiatorName: String?
    let recipientRoleId: String?
    let recipientName: String
    let sourceProjectId: String?
    let sourceProjectName: String?
    let targetProjectId: String?
    let targetProjectName: String?
    let initiatorSessionId: String?
    let initiatorSessionTitle: String?
    let initiatorSessionKind: String?
    let initiatorCorptieTaskId: String?
    let recipientSessionId: String?
    let recipientSessionTitle: String?
    let recipientSessionKind: String?
    let recipientCorptieTaskId: String?
    let routeStatus: String?
    let routingVersion: Int?
    let taskTitle: String
    let summary: String
    // Legacy transport names remain stable; business code uses Role.
    enum CodingKeys: String, CodingKey {
        case confirmationId
        case initiatorRoleId = "initiatorAgentId"
        case initiatorName
        case recipientRoleId = "recipientAgentId"
        case recipientName
        case sourceProjectId
        case sourceProjectName
        case targetProjectId
        case targetProjectName
        case initiatorSessionId
        case initiatorSessionTitle
        case initiatorSessionKind
        case initiatorCorptieTaskId
        case recipientSessionId
        case recipientSessionTitle
        case recipientSessionKind
        case recipientCorptieTaskId
        case routeStatus
        case routingVersion
        case taskTitle
        case summary
    }

    private enum LegacyKeys: String, CodingKey {
        case sourceWorkId, sourceWorkName, targetWorkId, targetWorkName
    }
}

extension PendingCollaborationConfirmation {
    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        confirmationId = try values.decode(String.self, forKey: .confirmationId)
        initiatorRoleId = try values.decodeIfPresent(String.self, forKey: .initiatorRoleId)
        initiatorName = try values.decodeIfPresent(String.self, forKey: .initiatorName)
        recipientRoleId = try values.decodeIfPresent(String.self, forKey: .recipientRoleId)
        recipientName = try values.decode(String.self, forKey: .recipientName)
        sourceProjectId = try values.contains(.sourceProjectId)
            ? values.decodeIfPresent(String.self, forKey: .sourceProjectId)
            : decoder.container(keyedBy: LegacyKeys.self).decodeIfPresent(String.self, forKey: .sourceWorkId)
        sourceProjectName = try values.contains(.sourceProjectName)
            ? values.decodeIfPresent(String.self, forKey: .sourceProjectName)
            : decoder.container(keyedBy: LegacyKeys.self).decodeIfPresent(String.self, forKey: .sourceWorkName)
        targetProjectId = try values.contains(.targetProjectId)
            ? values.decodeIfPresent(String.self, forKey: .targetProjectId)
            : decoder.container(keyedBy: LegacyKeys.self).decodeIfPresent(String.self, forKey: .targetWorkId)
        targetProjectName = try values.contains(.targetProjectName)
            ? values.decodeIfPresent(String.self, forKey: .targetProjectName)
            : decoder.container(keyedBy: LegacyKeys.self).decodeIfPresent(String.self, forKey: .targetWorkName)
        initiatorSessionId = try values.decodeIfPresent(String.self, forKey: .initiatorSessionId)
        initiatorSessionTitle = try values.decodeIfPresent(String.self, forKey: .initiatorSessionTitle)
        initiatorSessionKind = try values.decodeIfPresent(String.self, forKey: .initiatorSessionKind)
        initiatorCorptieTaskId = try values.decodeIfPresent(String.self, forKey: .initiatorCorptieTaskId)
        recipientSessionId = try values.decodeIfPresent(String.self, forKey: .recipientSessionId)
        recipientSessionTitle = try values.decodeIfPresent(String.self, forKey: .recipientSessionTitle)
        recipientSessionKind = try values.decodeIfPresent(String.self, forKey: .recipientSessionKind)
        recipientCorptieTaskId = try values.decodeIfPresent(String.self, forKey: .recipientCorptieTaskId)
        routeStatus = try values.decodeIfPresent(String.self, forKey: .routeStatus)
        routingVersion = try values.decodeIfPresent(Int.self, forKey: .routingVersion)
        taskTitle = try values.decode(String.self, forKey: .taskTitle)
        summary = try values.decode(String.self, forKey: .summary)
    }
}

struct ExternalSession: Codable, Equatable, Sendable {
    let provider: String
    let threadId: String?
    let sessionId: String?
    let agentSessionId: String?
    let connectionStatus: String?
    var currentModel: String?
    var currentReasoningLevel: String?
    var currentServiceTier: String? = nil
    let cwd: String?
    var sandbox: String?
    var approvalPolicy: String?
    let source: String?
    let logicalSessionId: String?
    let workspace: SessionWorkspace?
    let routingVersion: Int?
    let providerSwitchInFlight: Bool?
    let providerTransition: ProviderTransition?
}

struct ProviderTransition: Codable, Equatable, Sendable {
    let transitionId: String
    let phase: String
    let error: String?
}

struct SessionWorkspace: Codable, Equatable, Sendable {
    let id: String?
    let repositoryId: String?
    let repositoryPath: String?
    let path: String?
    let availability: String?
    let branchName: String?
    let headOid: String?
    var transitionStrategy: String? = nil
    var previousThreadId: String? = nil
    var continuationState: String? = nil

    private enum CodingKeys: String, CodingKey {
        case id, repositoryId, repositoryPath, path, availability
        case branchName, headOid, transitionStrategy, previousThreadId, continuationState
    }

    private enum LegacyKeys: String, CodingKey {
        case projectPath
    }
}

extension SessionWorkspace {
    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decodeIfPresent(String.self, forKey: .id)
        repositoryId = try values.decodeIfPresent(String.self, forKey: .repositoryId)
        repositoryPath = try values.contains(.repositoryPath)
            ? values.decodeIfPresent(String.self, forKey: .repositoryPath)
            : decoder.container(keyedBy: LegacyKeys.self).decodeIfPresent(String.self, forKey: .projectPath)
        path = try values.decodeIfPresent(String.self, forKey: .path)
        availability = try values.decodeIfPresent(String.self, forKey: .availability)
        branchName = try values.decodeIfPresent(String.self, forKey: .branchName)
        headOid = try values.decodeIfPresent(String.self, forKey: .headOid)
        transitionStrategy = try values.decodeIfPresent(String.self, forKey: .transitionStrategy)
        previousThreadId = try values.decodeIfPresent(String.self, forKey: .previousThreadId)
        continuationState = try values.decodeIfPresent(String.self, forKey: .continuationState)
    }
}

struct WorkspaceRecoveryStatus: Decodable, Equatable, Sendable {
    let orphaned: Bool
    let recoveryKind: String?
    let originalPath: String?
    let originalBranchName: String?
    let canRebuild: Bool?
    let worktrees: [WorkspaceRecoveryWorktree]

    var blocksSessionInput: Bool { orphaned }
}

struct WorkspaceRecoveryWorktree: Identifiable, Decodable, Equatable, Sendable {
    var id: String { worktreeId }
    let worktreeId: String
    let path: String
    let branchName: String?
    let isMain: Bool
    let availability: String
}

struct SessionDeletionPlan: Decodable, Sendable {
    let requiresWorktreeMerge: Bool
    let workspaceUnavailable: Bool?
    let sourcePath: String?
    let sourceBranch: String?
    let mainPath: String?
    let mainBranch: String?
    let hasUncommittedChanges: Bool?
    let unavailableReason: String?
}

struct SessionWorkspaceHistoryResponse: Decodable, Sendable {
    let history: [SessionWorkspaceHistory]
}

struct WorkspaceInventoryEventEnvelope: Decodable, Sendable {
    struct Payload: Decodable, Sendable {
        let newlyDiscoveredWorkspaces: [GitWorkspaceEventItem]
    }

    let payload: Payload
}

struct GitWorkspaceEventItem: Decodable, Sendable {
    let worktreeId: String
    let path: String
}

struct SessionWorkspaceHistory: Identifiable, Decodable, Equatable, Sendable {
    var id: String { bindingId }
    let bindingId: String
    let providerId: String
    let providerThreadId: String
    let state: String
    let readOnly: Bool
    let boundCwd: String
    let worktreeId: String?
    let repositoryId: String?
    let branchName: String?
    let headOid: String?
    let availability: String?
    let createdAt: String
    let updatedAt: String
}

struct RepositoryWorktreeStatusResponse: Decodable, Equatable, Sendable {
    let repository: RepositoryGitStatus
    let toolset: RepositoryToolsetStatus
    let service: RepositoryServiceStatus
    let gitHubPush: GitHubPushStatus?

    private enum CodingKeys: String, CodingKey {
        case repository, toolset, service, gitHubPush
    }

    private enum LegacyKeys: String, CodingKey {
        case project
    }
}

extension RepositoryWorktreeStatusResponse {
    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        repository = try values.contains(.repository)
            ? values.decode(RepositoryGitStatus.self, forKey: .repository)
            : decoder.container(keyedBy: LegacyKeys.self).decode(RepositoryGitStatus.self, forKey: .project)
        toolset = try values.decode(RepositoryToolsetStatus.self, forKey: .toolset)
        service = try values.decode(RepositoryServiceStatus.self, forKey: .service)
        gitHubPush = try values.decodeIfPresent(GitHubPushStatus.self, forKey: .gitHubPush)
    }
}

struct GitHubPushStatus: Decodable, Equatable, Sendable {
    let available: Bool
    let pending: Bool
    let dirty: Bool
    let unpushedCommitCount: Int
    let branch: String?
    let destinationUrl: String?
    let error: String?
}

struct RepositoryGitStatus: Decodable, Equatable, Sendable {
    let repositoryId: String
    let mainWorktreeId: String
    let mainPath: String
    let mainBranch: String
    let mainHeadOid: String?
    let pendingWorktreeCount: Int
    let worktrees: [RepositoryWorktreeStatus]
}

struct RepositoryWorktreeStatus: Identifiable, Decodable, Equatable, Sendable {
    var id: String { worktreeId }
    let worktreeId: String
    let path: String
    let isMain: Bool
    let availability: String
    let headOid: String?
    let branchName: String?
    let state: String
    let dirty: Bool?
    let mergedIntoMain: Bool?
    let synchronizedWithMain: Bool?
    let serviceContainsChanges: Bool?
    let aheadOfMain: Int?
    let behindMain: Int?
    let pendingIntegration: Bool
    let sessions: [RepositoryWorktreeSession]
    let gitHubPush: GitHubPushStatus?
}

struct RepositoryWorktreeSession: Decodable, Equatable, Sendable {
    let logicalSessionId: String
    let sessionId: String?
    let title: String?
    let active: Bool
}

struct RepositoryToolsetStatus: Decodable, Equatable, Sendable {
    let installed: Bool
    let configured: Bool
    let manifestConfigured: Bool
    let compatible: Bool
    let requiresUpdate: Bool
    let schemaVersion: Int?
    let mainPath: String
    let toolsetPath: String
    let profiles: [RepositoryServiceProfile]
    let selectedProfile: String
}

struct RepositoryServiceProfile: Identifiable, Decodable, Equatable, Sendable {
    let id: String
    let label: String
    let description: String
}

struct RepositoryServiceStatus: Decodable, Equatable, Sendable {
    let state: String
    let configurationError: String?
    let freshness: String
    let running: Bool?
    let healthy: Bool?
    let mainHeadOid: String?
    let runningRevision: String?
    let runningBranch: String?
    let runningCommitTime: String?
    let dirty: Bool?
    let startedAt: String?
    let worktreePath: String?
    let desiredProfile: String?
    let runningProfile: String?
    let artifactId: String?
    let sourceFingerprint: String?
    let verified: Bool?
    let verificationDetail: String?
}

struct RepositoryWorktreeActionResponse: Decodable, Sendable {
    let deletedSessionIds: [String]?
}

struct RepositoryIntegrationStatusResponse: Decodable, Equatable, Sendable {
    let repositoryId: String
    let project: RepositoryIntegrationProject
    let mainHeadOid: String?
    let eligibleWorktrees: [RepositoryIntegrationCandidate]
    let excludedWorktrees: [RepositoryIntegrationExcludedCandidate]
    let eligibleAgents: [RepositoryIntegrationRole]
    let latestRun: RepositoryIntegrationRun?

    private enum CodingKeys: String, CodingKey {
        case repositoryId, project, mainHeadOid, eligibleWorktrees, excludedWorktrees
        case eligibleAgents, latestRun
    }

    private enum LegacyKeys: String, CodingKey {
        case projectId, work
    }
}

extension RepositoryIntegrationStatusResponse {
    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        if values.contains(.project) {
            repositoryId = try values.decode(String.self, forKey: .repositoryId)
            project = try values.decode(RepositoryIntegrationProject.self, forKey: .project)
        } else {
            let legacy = try decoder.container(keyedBy: LegacyKeys.self)
            repositoryId = try legacy.decode(String.self, forKey: .projectId)
            project = try legacy.decode(RepositoryIntegrationProject.self, forKey: .work)
        }
        mainHeadOid = try values.decodeIfPresent(String.self, forKey: .mainHeadOid)
        eligibleWorktrees = try values.decode([RepositoryIntegrationCandidate].self, forKey: .eligibleWorktrees)
        excludedWorktrees = try values.decode([RepositoryIntegrationExcludedCandidate].self, forKey: .excludedWorktrees)
        eligibleAgents = try values.decode([RepositoryIntegrationRole].self, forKey: .eligibleAgents)
        latestRun = try values.decodeIfPresent(RepositoryIntegrationRun.self, forKey: .latestRun)
    }
}

struct RepositoryIntegrationProject: Decodable, Equatable, Sendable {
    let id: String
    let name: String
}

struct RepositoryIntegrationCandidate: Identifiable, Decodable, Equatable, Sendable {
    var id: String { worktreeId }
    let worktreeId: String
    let path: String
    let branchName: String?
    let headOid: String?
    let taskId: String?
    let taskTitle: String?
}

struct RepositoryIntegrationExcludedCandidate: Identifiable, Decodable, Equatable, Sendable {
    var id: String { worktreeId }
    let worktreeId: String
    let path: String
    let branchName: String?
    let headOid: String?
    let taskId: String?
    let taskTitle: String?
    let reason: String
}

struct RepositoryIntegrationRole: Identifiable, Decodable, Equatable, Sendable {
    var id: String { roleId }
    let roleId: String
    let name: String
    let role: String
    // Legacy transport names remain stable; business code uses Role.
    enum CodingKeys: String, CodingKey {
        case roleId = "agentId"
        case name
        case role
    }
}

struct RepositoryIntegrationRun: Identifiable, Decodable, Equatable, Sendable {
    let id: String
    let repositoryId: String
    let projectId: String
    let status: String
    let mainHeadBefore: String
    let mainHeadAfter: String?
    let integrationWorktreeId: String?
    let integrationWorktreePath: String?
    let integrationBranch: String?
    let conflictCorptieTaskId: String?
    let conflictSessionId: String?
    let error: String?
    let items: [RepositoryIntegrationRunItem]
    let counts: RepositoryIntegrationCounts
    let createdAt: String
    let updatedAt: String
    let completedAt: String?

    private enum CodingKeys: String, CodingKey {
        case id, repositoryId, projectId, status, mainHeadBefore
        case mainHeadAfter, integrationWorktreeId, integrationWorktreePath, integrationBranch, conflictCorptieTaskId
        case conflictSessionId, error, items, counts, createdAt
        case updatedAt, completedAt
    }

    private enum LegacyKeys: String, CodingKey {
        case workId
    }
}

extension RepositoryIntegrationRun {
    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        repositoryId = try values.decode(String.self, forKey: .repositoryId)
        projectId = try values.contains(.projectId)
            ? values.decode(String.self, forKey: .projectId)
            : decoder.container(keyedBy: LegacyKeys.self).decode(String.self, forKey: .workId)
        status = try values.decode(String.self, forKey: .status)
        mainHeadBefore = try values.decode(String.self, forKey: .mainHeadBefore)
        mainHeadAfter = try values.decodeIfPresent(String.self, forKey: .mainHeadAfter)
        integrationWorktreeId = try values.decodeIfPresent(String.self, forKey: .integrationWorktreeId)
        integrationWorktreePath = try values.decodeIfPresent(String.self, forKey: .integrationWorktreePath)
        integrationBranch = try values.decodeIfPresent(String.self, forKey: .integrationBranch)
        conflictCorptieTaskId = try values.decodeIfPresent(String.self, forKey: .conflictCorptieTaskId)
        conflictSessionId = try values.decodeIfPresent(String.self, forKey: .conflictSessionId)
        error = try values.decodeIfPresent(String.self, forKey: .error)
        items = try values.decode([RepositoryIntegrationRunItem].self, forKey: .items)
        counts = try values.decode(RepositoryIntegrationCounts.self, forKey: .counts)
        createdAt = try values.decode(String.self, forKey: .createdAt)
        updatedAt = try values.decode(String.self, forKey: .updatedAt)
        completedAt = try values.decodeIfPresent(String.self, forKey: .completedAt)
    }
}

struct RepositoryIntegrationRunItem: Identifiable, Decodable, Equatable, Sendable {
    var id: String { worktreeId }
    let runId: String
    let worktreeId: String
    let taskId: String
    let taskTitle: String
    let branchName: String?
    let sourceHeadOid: String
    let ordinal: Int
    let status: String
    let conflictFiles: [String]
    let mergedMainHead: String?
    let error: String?
    let updatedAt: String
}

struct RepositoryIntegrationCounts: Decodable, Equatable, Sendable {
    let total: Int
    let integrated: Int
    let conflicts: Int
    let failed: Int
    let pending: Int
}

struct RepositoryIntegrationConflictCorptieTaskResponse: Decodable, Sendable {
    let run: RepositoryIntegrationRun
    let task: CorptieTask
    let session: TaskSession?
    let reused: Bool
}

struct GitCommitProtectionStatus: Decodable, Equatable, Sendable {
    let repositoryRoot: String
    let protectedPaths: [String]
    let localSymlinkPaths: [String]?
    let suggestedIgnorePatterns: [String]
    let warningEnabled: Bool
    let requiresDecision: Bool
}

enum WorktreeCommitReviewOperation: String, Equatable, Sendable {
    case commit
    case merge
    case complete
    case operate
}

struct WorktreeCommitReviewPrompt: Identifiable, Equatable, Sendable {
    var id: String { worktree.worktreeId }
    let worktree: RepositoryWorktreeStatus
    let protection: GitCommitProtectionStatus
    let operation: WorktreeCommitReviewOperation
}

struct GitHubPushPreparation: Identifiable, Decodable, Equatable, Sendable {
    var id: String { confirmationToken }
    let confirmationToken: String
    let expiresAt: String
    let repository: String
    let destinationService: String
    let remoteName: String
    let remoteUrl: String
    let destinationUrl: String
    let branch: String
    let includesSourceCode: Bool
    let visibility: String
    let retention: String
    let action: String
    let dirty: Bool
    let changedFiles: [String]
    let filesToPush: [String]
    let addedFiles: [String]?
    let modifiedFiles: [String]?
    let deletedFiles: [String]?
    let commitsToPush: [GitHubPushCommit]
    let statusSummary: String
    let commitProtection: GitCommitProtectionStatus?
}

struct GitHubPushCommit: Decodable, Equatable, Sendable {
    let oid: String
    let subject: String
}

struct GitHubPushResult: Decodable, Sendable {
    let pushed: Bool
    let committed: Bool
    let commitMessage: String?
    let headOid: String
    let branch: String
    let destinationUrl: String
}

struct GitHubCommitMessageSuggestion: Decodable, Sendable {
    let commitMessage: String
}

struct SessionCapabilities: Codable, Equatable, Sendable {
    let canSend: Bool?
    let canSendImages: Bool?
    let canSwitchModel: Bool?
    let canSwitchReasoning: Bool?
    let canInterrupt: Bool?
    let canReconnect: Bool?
    let canPrepareExecution: Bool?
}

struct ChatImageReference: Codable, Equatable, Hashable, Identifiable, Sendable {
    let managedPath: String
    let originalPath: String?
    var pixelWidth: Int? = nil
    var pixelHeight: Int? = nil

    var id: String { managedPath }
}

struct SessionActionAvailability: Codable, Equatable, Sendable {
    let available: Bool
    let reason: String?
    let retryable: Bool?
}

enum SessionReadiness: String, Codable, Equatable, Sendable {
    case ready
    case notReady = "not_ready"
}

struct SessionNotReadyReason: Codable, Equatable, Sendable {
    let code: String
    let message: String
    let retryable: Bool?

    var shouldOfferRestartRecovery: Bool {
        switch code {
        case "PROVIDER_SESSION_UNAVAILABLE",
             "PROVIDER_EMPTY_THREAD_UNRECOVERABLE",
             "PROVIDER_TOOL_RECOVERY_REQUIRED",
             "PROVIDER_BINDING_RECOVERY_REQUIRED",
             "BINDING_RUNTIME_RECOVERY_FAILED":
            true
        default:
            false
        }
    }

    @MainActor var presentationTitle: String {
        L10n(SessionReadinessPresentation.title(code: code))
    }

    @MainActor var presentationMessage: String {
        L10n(SessionReadinessPresentation.message(code: code, fallback: message))
    }
}

struct SessionActions: Codable, Equatable, Sendable {
    var fork: SessionActionAvailability? = nil
    let resume: SessionActionAvailability?
    let prepareExecution: SessionActionAvailability?
    let delete: SessionActionAvailability?
    let restart: SessionActionAvailability?
    let disconnect: SessionActionAvailability?
    let send: SessionActionAvailability
    let interrupt: SessionActionAvailability
    let approve: SessionActionAvailability
    let switchModel: SessionActionAvailability
    let switchReasoning: SessionActionAvailability
    var switchServiceTier: SessionActionAvailability? = nil
    let updatePermissions: SessionActionAvailability?
    let switchWorkspace: SessionActionAvailability
    let switchProvider: SessionActionAvailability
}

enum TaskStatus: String, Codable, Sendable {
    case running
    case blocked
    case complete
    case failed
    case cancelled

    @MainActor var label: String {
        L10n(sharedExecutionState.label)
    }

    var sharedExecutionState: SessionExecutionState {
        switch self {
        case .running: .running
        case .blocked: .blocked
        case .complete: .complete
        case .failed: .failed
        case .cancelled: .cancelled
        }
    }

    var color: Color {
        switch self {
        case .running: CorptiePalette.running
        case .blocked: .orange
        case .complete: .orange
        case .failed: .red
        case .cancelled: .red
        }
    }
}

enum Accent: String, Codable, Sendable {
    case cyan
    case mint
    case violet
    case amber

    var color: Color {
        switch self {
        case .cyan: CorptiePalette.softBlue
        case .mint: CorptiePalette.connected
        case .violet: CorptiePalette.periwinkle
        case .amber: CorptiePalette.amber
        }
    }
}

enum CorptiePalette {
    static let running = adaptiveColor(light: (0.08, 0.70, 0.34), dark: (0.62, 0.82, 0.66))
    static let softBlue = adaptiveColor(light: (0.28, 0.45, 0.70), dark: (0.50, 0.64, 0.82))
    static let connected = adaptiveColor(light: (0.08, 0.70, 0.34), dark: (0.62, 0.82, 0.66))
    static let connectedDot = adaptiveColor(light: (0.00, 0.95, 0.38), dark: (0.28, 1.00, 0.42))
    static let disconnected = adaptiveColor(light: (1.00, 0.12, 0.10), dark: (1.00, 0.22, 0.18))
    static let unboundDot = adaptiveColor(light: (0.58, 0.61, 0.63), dark: (0.62, 0.66, 0.68))
    static let periwinkle = adaptiveColor(light: (0.45, 0.36, 0.70), dark: (0.66, 0.62, 0.84))
    static let amber = adaptiveColor(light: (0.66, 0.43, 0.10), dark: (0.86, 0.68, 0.38))
    static let collaborationSurface = adaptiveColor(light: (0.96, 0.88, 0.76), dark: (0.27, 0.22, 0.17))
    static let collaborationBorder = adaptiveColor(light: (0.76, 0.58, 0.38), dark: (0.62, 0.49, 0.34))
    static let primaryText = adaptiveColor(light: (0.10, 0.12, 0.13), dark: (0.94, 0.96, 0.96))
    static let secondaryText = adaptiveColor(light: (0.24, 0.27, 0.29), dark: (0.78, 0.82, 0.84))
    static let mutedText = adaptiveColor(light: (0.38, 0.41, 0.43), dark: (0.62, 0.66, 0.68))
    static let disabledText = adaptiveColor(light: (0.56, 0.58, 0.59), dark: (0.48, 0.51, 0.53))
    static let glassVeilIdle = adaptiveColor(light: (0.94, 0.97, 1.00, 0.00), dark: (0.08, 0.10, 0.12, 0.00))
    static let glassVeilFocused = adaptiveColor(light: (0.96, 0.98, 1.00, 0.54), dark: (0.07, 0.09, 0.11, 0.48))
    static let inputBorder = adaptiveColor(light: (0.42, 0.52, 0.62), dark: (0.58, 0.66, 0.72))
    static let inputBorderFocused = adaptiveColor(light: (0.24, 0.42, 0.62), dark: (0.64, 0.76, 0.86))
    static let inputFill = adaptiveColor(light: (0.92, 0.96, 1.00, 0.08), dark: (0.10, 0.13, 0.16, 0.12))
    static let inputFillFocused = adaptiveColor(light: (0.90, 0.95, 1.00, 0.16), dark: (0.10, 0.14, 0.18, 0.18))
    static let cardPreviewText = adaptiveColor(light: (0.16, 0.18, 0.19), dark: (0.78, 0.82, 0.84))
    static let projectCardSurface = adaptiveColor(light: (0.97, 0.98, 0.99), dark: (0.24, 0.26, 0.28))
    static let userText = adaptiveColor(light: (0.22, 0.35, 0.62), dark: (0.62, 0.70, 0.84))
    static let agentText = adaptiveColor(light: (0.18, 0.48, 0.27), dark: (0.62, 0.76, 0.66))

    private static func adaptiveColor(light: (Double, Double, Double), dark: (Double, Double, Double)) -> Color {
        adaptiveColor(light: (light.0, light.1, light.2, 1), dark: (dark.0, dark.1, dark.2, 1))
    }

    private static func adaptiveColor(light: (Double, Double, Double, Double), dark: (Double, Double, Double, Double)) -> Color {
        Color(nsColor: NSColor(name: nil) { appearance in
            let bestMatch = appearance.bestMatch(from: [.darkAqua, .aqua])
            let rgb = bestMatch == .darkAqua ? dark : light
            return NSColor(calibratedRed: rgb.0, green: rgb.1, blue: rgb.2, alpha: rgb.3)
        })
    }
}

struct SessionsResponse: Decodable, Sendable {
    let sessions: [TaskSession]
    let page: SessionPageMetadata?
}

struct SessionPageMetadata: Decodable, Sendable {
    let limit: Int
    let hasMore: Bool
    let nextCursor: String?
}

struct SessionCollectionSnapshotEnvelope: Decodable, Sendable {
    let revision: UInt64
    let sessions: [TaskSession]
}

struct SessionCollectionPatchEnvelope: Decodable, Sendable {
    struct Insertion: Decodable, Sendable {
        let index: Int
        let session: TaskSession
    }

    struct Update: Decodable, Sendable {
        let sessionId: String
        let changedFields: [String]
        let session: TaskSession
    }

    let baseRevision: UInt64
    let revision: UInt64
    let orderedIds: [String]?
    let inserted: [Insertion]
    let removedIds: [String]
    let updated: [Update]
}

struct CollaborationOverviewResponse: Decodable {
    let roles: [CollaborationRole]
    let services: [CollaborationService]
    let channels: [SessionCollaborationChannel]
    // Legacy transport names remain stable; business code uses Role.
    enum CodingKeys: String, CodingKey {
        case roles = "agents"
        case services
        case channels
    }
}

struct SessionCollaborationChannelResponse: Decodable {
    let channel: SessionCollaborationChannel
    let messages: [SessionCollaborationMessage]
    let hasMore: Bool?
    let pendingCount: Int?
    let beforeCursor: String?
    let afterCursor: String?
}

struct SessionCollaborationChannel: Identifiable, Decodable, Equatable {
    var id: String { channelId }
    let channelId: String
    let sessionAId: String
    let sessionBId: String
    let status: String
    let requestedBySessionId: String
    let authorizedAt: String?
    let revokedAt: String?
    let revocationReason: String?
    let resourceVersion: Int
    let createdAt: String?
    let updatedAt: String?
}

struct SessionCollaborationMessage: Identifiable, Decodable, Equatable {
    var id: String { messageId }
    let messageId: String
    let channelId: String
    let senderSessionId: String
    let recipientSessionId: String
    let messageKind: String
    let deliveryIntent: String?
    let cursor: String?
    let delivery: SessionChannelDeliveryReceipt?
    let body: String
    let inReplyToMessageId: String?
    let resourceContext: [String: JSONValue]?
    let idempotencyKey: String
    let createdAt: String
}

struct SessionChannelDeliveryReceipt: Decodable, Equatable {
    let status: String
    let batchId: String?
    let batchStatus: String?
    let executionStatus: String?
    let messageCount: Int?
    let targetTurnId: String?
}

struct CollaborationServiceResponse: Decodable {
    let service: CollaborationService
}

struct CollaborationRole: Identifiable, Decodable, Equatable {
    var id: String { roleId }
    let roleId: String
    let name: String
    let description: String
    let status: String
    let capabilities: [String]
    let sessionName: String?
    let sessionId: String?
    let providerSessionId: String?
    let role: String?
    let roleKind: String?
    let systemPrompt: String?
    let currentSessionId: String?
    let currentProjectId: String?
    let currentCorptieTaskId: String?
    let projectIds: [String]?
    let createdAt: String
    let updatedAt: String
    // Legacy transport names remain stable; business code uses Role.
    enum CodingKeys: String, CodingKey {
        case roleId = "agentId"
        case name
        case description
        case status
        case capabilities
        case sessionName
        case sessionId
        case providerSessionId
        case role
        case roleKind = "agentKind"
        case systemPrompt
        case currentSessionId
        case currentProjectId
        case currentCorptieTaskId
        case projectIds
        case createdAt
        case updatedAt
    }

    private enum LegacyKeys: String, CodingKey {
        case currentWorkId, workIds
    }
}

extension CollaborationRole {
    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        roleId = try values.decode(String.self, forKey: .roleId)
        name = try values.decode(String.self, forKey: .name)
        description = try values.decode(String.self, forKey: .description)
        status = try values.decode(String.self, forKey: .status)
        capabilities = try values.decode([String].self, forKey: .capabilities)
        sessionName = try values.decodeIfPresent(String.self, forKey: .sessionName)
        sessionId = try values.decodeIfPresent(String.self, forKey: .sessionId)
        providerSessionId = try values.decodeIfPresent(String.self, forKey: .providerSessionId)
        role = try values.decodeIfPresent(String.self, forKey: .role)
        roleKind = try values.decodeIfPresent(String.self, forKey: .roleKind)
        systemPrompt = try values.decodeIfPresent(String.self, forKey: .systemPrompt)
        currentSessionId = try values.decodeIfPresent(String.self, forKey: .currentSessionId)
        currentProjectId = try values.contains(.currentProjectId)
            ? values.decodeIfPresent(String.self, forKey: .currentProjectId)
            : decoder.container(keyedBy: LegacyKeys.self).decodeIfPresent(String.self, forKey: .currentWorkId)
        currentCorptieTaskId = try values.decodeIfPresent(String.self, forKey: .currentCorptieTaskId)
        projectIds = try values.contains(.projectIds)
            ? values.decodeIfPresent([String].self, forKey: .projectIds)
            : decoder.container(keyedBy: LegacyKeys.self).decodeIfPresent([String].self, forKey: .workIds)
        createdAt = try values.decode(String.self, forKey: .createdAt)
        updatedAt = try values.decode(String.self, forKey: .updatedAt)
    }
}

struct CollaborationService: Identifiable, Decodable, Equatable {
    var id: String { serviceId }
    let serviceId: String
    let name: String
    let description: String
    let roleId: String?
    let currentVersion: String?
    let status: String
    let endpoint: String?
    let repositoryRoot: String?
    let metadata: [String: JSONValue]?
    let createdAt: String
    let updatedAt: String
    // Legacy transport names remain stable; business code uses Role.
    enum CodingKeys: String, CodingKey {
        case serviceId
        case name
        case description
        case roleId
        case currentVersion
        case status
        case endpoint
        case repositoryRoot
        case metadata
        case createdAt
        case updatedAt
    }
}

indirect enum JSONValue: Decodable, Equatable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() { self = .null }
        else if let value = try? container.decode(Bool.self) { self = .bool(value) }
        else if let value = try? container.decode(Double.self) { self = .number(value) }
        else if let value = try? container.decode(String.self) { self = .string(value) }
        else if let value = try? container.decode([JSONValue].self) { self = .array(value) }
        else { self = .object(try container.decode([String: JSONValue].self)) }
    }
}

struct BackendErrorResponse: Decodable {
    let error: String
}

struct FeishuBotsResponse: Decodable {
    let bots: [FeishuBot]
}

struct FeishuProfilesResponse: Decodable {
    let profiles: [FeishuProfile]
}

struct FeishuProfile: Codable, Identifiable, Equatable {
    var id: String { name }
    let name: String
    let appId: String?
    let brand: String?
    let active: Bool
}

struct FeishuBotResponse: Decodable {
    let bot: FeishuBot
}

struct FeishuPairingCodeResponse: Decodable {
    let code: String
    let expiresAt: String
}

struct FeishuBot: Codable, Identifiable, Equatable {
    let id: String
    let name: String
    let profile: String
    let appId: String?
    let brand: String?
    let managedProfile: Bool?
    let remoteName: String?
    let remoteAvatarURL: String?
    let remoteOpenId: String?
    let remoteActivateStatus: Int?
    let transportType: String
    let enabled: Bool
    let connectionStatus: String
    let lastError: String?
    let createdAt: String
    let updatedAt: String
    let bindings: [FeishuBinding]
    let assignment: FeishuSessionAssignment?
    let runtime: String
}

struct FeishuBinding: Codable, Identifiable, Equatable {
    let id: String
    let botId: String
    let openId: String
    let chatId: String?
    let tenantKey: String?
    let verifiedAt: String
    let revokedAt: String?
}

struct FeishuSessionAssignment: Codable, Identifiable, Equatable {
    let id: String
    let botId: String
    let bindingId: String
    let sessionId: String
    let assignedAt: String
    let lastEventSequence: Int
}

struct ThreadTimelineSnapshotResponse: Decodable, Sendable {
    let thread: SessionTimelineSnapshot
}

struct UnifiedSessionSnapshotResponse: Decodable, Sendable {
    let session: SessionTimelineSnapshot
}

struct SessionHistoryResponse: Decodable, Sendable {
    let sessionId: String?
    let logicalSessionId: String?
    let items: [CodexThreadItem]
    let hasMoreHistory: Bool?
    let historyItemsCount: Int?
    let cursorStatus: String?
}

enum EarlierHistoryLoadState: Equatable, Sendable {
    case idle
    case loading
    case failed(String)
    case exhausted
}

struct SessionTimelineAnchorResolution: Decodable, Sendable {
    let kind: String
    let requestedId: String?
    let resolvedId: String?
    let status: String
}

struct SessionTimelineWindowResponse: Decodable, Sendable {
    let protocolVersion: Int?
    let revision: Int?
    let sessionId: String?
    let logicalSessionId: String?
    let items: [CodexThreadItem]
    let anchor: SessionTimelineAnchorResolution
    let hasEarlier: Bool
    let hasLater: Bool
}

struct SessionUsageResponse: Decodable, Equatable {
    let account: CodexAccountUsage
    let context: CodexContextUsage?
    func matching(provider: String?, model: String?) -> Self? {
        guard account.provider == provider, account.model == model else { return nil }
        return self
    }
    var accountFresh: Bool? = nil
    var accountLoadFailed: Bool? = nil
    var contextLoadFailed: Bool? = nil
    var resetForecast: CodexResetForecastSnapshot? = nil
}

struct CodexResetForecastSnapshot: Decodable, Equatable {
    let forecast: CodexResetForecast?
    let checkedAt: String?
    let sourceHealthy: Bool?
    let sourceError: String?
    let sourceUrl: String?
}

struct CodexResetForecast: Decodable, Equatable {
    let postId: String
    let text: String
    let url: String?
    let publishedAt: String
    let estimateLabel: String
    let expiresAt: String
}

struct SessionUsageEventEnvelope: Decodable {
    let payload: SessionUsageEventPayload
}

struct SessionUsageEventPayload: Decodable {
    let providerId: String?
    let model: String?
    let sessionId: String
    let context: CodexContextUsage
}

struct SessionWorkspaceSwitchedEventEnvelope: Decodable {
    let payload: SessionWorkspaceSwitchedEventPayload
}

struct SessionWorkspaceSwitchedEventPayload: Decodable {
    let session: TaskSession
}

struct SessionTransitionEventEnvelope: Decodable {
    let payload: SessionTransitionEventPayload
}

struct SessionTransitionEventPayload: Decodable {
    let sessionId: String?
}

struct CodexAccountUsage: Decodable, Equatable {
    let available: Bool?
    let provider: String?
    let model: String?
    let rateLimits: CodexRateLimitSnapshot?
    let rateLimitsByLimitId: [String: CodexRateLimitSnapshot]?
    var rateLimitResetCredits: CodexRateLimitResetCredits? = nil
}

struct CodexRateLimitResetCredits: Decodable, Equatable {
    let availableCount: Int
    let credits: [CodexRateLimitResetCredit]?

    func availableExpirationDates(now: Date = .now) -> [Date] {
        (credits ?? [])
            .filter { $0.status == "available" }
            .compactMap(\.expiresAt)
            .filter { $0.isFinite && $0 > now.timeIntervalSince1970 }
            .map(Date.init(timeIntervalSince1970:))
            .sorted()
    }
}

struct CodexRateLimitResetCredit: Decodable, Equatable {
    let id: String
    let status: String
    let expiresAt: Double?
}

struct CodexRateLimitSnapshot: Decodable, Equatable {
    let limitId: String?
    let limitName: String?
    let primary: CodexRateLimitWindow?
    let secondary: CodexRateLimitWindow?
}

struct CodexRateLimitWindow: Decodable, Equatable {
    let usedPercent: Double?
    let windowDurationMins: Int?
    let resetsAt: Double?
}

struct CodexContextUsage: Decodable, Equatable {
    /// Missing counters are unknown, while an explicitly reported zero is valid.
    var displayValues: (used: Double, window: Double, percent: Double)? {
        guard let window = contextWindow, window.isFinite, window > 0 else { return nil }
        let used: Double
        if let tokens = usedTokens, tokens.isFinite, tokens >= 0 {
            used = min(tokens, window)
        } else if let remaining = remainingTokens, remaining.isFinite, remaining >= 0, remaining <= window {
            used = window - remaining
        } else { return nil }
        let percent = usedPercent.flatMap { $0.isFinite && $0 >= 0 && $0 <= 100 ? $0 : nil }
            ?? used / window * 100
        return (used, window, percent)
    }

    let usedTokens: Double?
    let contextWindow: Double?
    let remainingTokens: Double?
    let usedPercent: Double?
}

struct SessionTimelineSnapshot: Decodable, Equatable, Sendable {
    let id: String
    let title: String
    let source: String?
    let cwd: String?
    let createdAt: String
    var updatedAt: String
    let turnCount: Int
    var items: [CodexThreadItem]
    var lastAgentMessageSequence: Int? = nil
    var hasMoreHistory: Bool? = nil
    var historyItemsCount: Int? = nil


    // Compare revision-bearing metadata before the potentially large item
    // array. Streaming updates normally change updatedAt, so the common path
    // is O(1); unchanged metadata still retains strict Equatable semantics.
    static func == (lhs: SessionTimelineSnapshot, rhs: SessionTimelineSnapshot) -> Bool {
        guard lhs.id == rhs.id,
              lhs.updatedAt == rhs.updatedAt,
              lhs.title == rhs.title,
              lhs.source == rhs.source,
              lhs.cwd == rhs.cwd,
              lhs.createdAt == rhs.createdAt,
              lhs.turnCount == rhs.turnCount,
              lhs.lastAgentMessageSequence == rhs.lastAgentMessageSequence,
              lhs.hasMoreHistory == rhs.hasMoreHistory,
              lhs.historyItemsCount == rhs.historyItemsCount else {
            return false
        }
        return lhs.items == rhs.items
    }
}

struct CodexModelsResponse: Decodable {
    let currentModel: String?
    let currentReasoningLevel: String?
    let models: [CodexModel]
}

struct AgentProviderDescriptor: Identifiable, Decodable, Equatable, Sendable {
    var executionEnabled: Bool? = nil
    var isExecutionEnabled: Bool { executionEnabled != false }
    let id: String
    let displayName: String
    let transport: String
    let aliases: [String]
    let capabilities: [String]
    let runtime: AgentProviderRuntimeDescriptor
    let configuration: AgentProviderConfigurationDescriptor

    func supports(_ capability: String) -> Bool {
        capabilities.contains(capability)
    }

    func matches(_ providerIdentity: String?) -> Bool {
        guard let providerIdentity else { return false }
        let normalized = providerIdentity.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !normalized.isEmpty else { return false }
        return id.lowercased() == normalized
            || aliases.contains(where: { $0.lowercased() == normalized })
    }
}

extension Collection where Element == AgentProviderDescriptor {
    func descriptor(matching providerIdentity: String?) -> AgentProviderDescriptor? {
        first(where: { $0.matches(providerIdentity) })
    }

    func canonicalProviderId(for providerIdentity: String?) -> String? {
        descriptor(matching: providerIdentity)?.id
    }

    func displayName(for providerIdentity: String?) -> String? {
        descriptor(matching: providerIdentity)?.displayName
    }

    /// Provider switching is server-authoritative. The client only needs to know
    /// whether the catalog contains a different Provider capable of creating the
    /// replacement Session; it must not gate the menu on an optional cached
    /// SessionActions projection.
    func sessionProviderAlternatives(to currentProviderIdentity: String?) -> [AgentProviderDescriptor] {
        filter {
            $0.isExecutionEnabled && $0.supports("session.create") && !$0.matches(currentProviderIdentity)
        }
    }
}

struct AgentProviderRuntimeDescriptor: Decodable, Equatable, Sendable {
    let lifecycle: String
}

struct AgentProviderConfigurationDescriptor: Decodable, Equatable, Sendable {
    let fields: [AgentProviderConfigurationField]
}

struct AgentProviderConfigurationField: Identifiable, Decodable, Equatable, Sendable {
    let id: String
    let type: String
    let label: String?
    let required: Bool?
    let defaultValue: String?
}

struct AgentProvidersResponse: Decodable, Sendable {
    let defaultProviderId: String?
    let providers: [AgentProviderDescriptor]
}

enum SessionConnectionPresentation {
    static func isConnected(status: String?, usesManualConnection: Bool) -> Bool {
        guard let normalized = status?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              !normalized.isEmpty else {
            return !usesManualConnection
        }
        return normalized.contains("connected")
            && !normalized.contains("disconnected")
            && !normalized.contains("connecting")
    }
}

private func isConnectingStatus(_ status: String?, provider _: String?) -> Bool {
    return status?.localizedCaseInsensitiveContains("connecting") == true
}

struct CodexSessionLookupResponse: Decodable, Equatable {
    let id: String
    let cwd: String?
    let rolloutPath: String?
    let timestampMs: Double?
    let error: String?
}

struct CodexModel: Identifiable, Decodable, Equatable {
    let id: String
    let name: String
    let description: String?
    let defaultReasoningLevel: String?
    let reasoningLevels: [String]?
    let serviceTiers: [CodexServiceTier]?
}

struct CodexServiceTier: Decodable, Equatable {
    let id: String
    let name: String
}

struct SessionConfigurationCommandResponse: Decodable {
    let session: TaskSession
}

struct WithdrawnUserMessage: Decodable, Equatable, Sendable {
    let text: String
    let images: [ChatImageReference]
}

struct CodexThreadItem: Identifiable, Decodable, Equatable, Sendable {
    let id: String
    let turnId: String
    let turnStatus: String
    let type: String
    let title: String
    let text: String
    let options: [CodexApprovalOption]?
    let status: String?
    let createdAt: String?
    var images: [ChatImageReference]? = nil
    var supplementalHistoryContext: Bool? = nil
    /// Local presentation only, never submitted as backend attachment references.
    var localDraftImages: [ComposerDraftImage]? = nil
    var rawMetadataJSON: String? = nil
    var coordinationEvent: ConversationCoordinationEvent? { ConversationCoordinationEvent(rawMetadataJSON: rawMetadataJSON) }
    var coordinationProgress: ClientCoordinationProgress? = nil
    var executionPlan: ConversationExecutionPlan? = nil
    var subagentActivity: ConversationSubagentActivity? = nil
    var toolExecution: ConversationToolExecution? = nil
    var changeSet: ConversationChangeSet? = nil
    var userInput: ConversationUserInput? = nil
    /// Presentation-only lifecycle bounds derived from the complete turn.
    /// Process cards contain only execution items, so their own timestamps are
    /// insufficient to measure a single-step turn accurately.
    var executionTurn: ConversationExecutionTurn? = nil
    var processStartedAt: String? = nil
    var processEndedAt: String? = nil
    var executionBlock: ClientExecutionBlock? = nil
    var userMessageStatus: String? = nil
    var deletionAvailable: Bool? = nil
    var withdrawalAvailable: Bool? = nil
    var withdrawnMessage: WithdrawnUserMessage? = nil
    var queuePosition: Int? = nil
    var processingError: String? = nil
    var sourceType: String? = nil
    var localVisibility: String? = nil
    var taskId: String? = nil
    var collaborationTaskId: String? = nil
    var presentationRole: String? = nil
    var presentationText: String? = nil
    var collaborationDirection: String? = nil
    var collaborationSenderAgentId: String? = nil
    var collaborationSenderName: String? = nil
    var collaborationRecipientAgentId: String? = nil
    var collaborationRecipientName: String? = nil
    var collaborationInitiatorSessionId: String? = nil
    var collaborationInitiatorSessionTitle: String? = nil
    var collaborationInitiatorSessionKind: String? = nil
    var collaborationRecipientSessionId: String? = nil
    var collaborationRecipientSessionTitle: String? = nil
    var collaborationRecipientSessionKind: String? = nil
    var collaborationSourceProjectId: String? = nil
    var collaborationSourceProjectName: String? = nil
    var collaborationTargetProjectId: String? = nil
    var collaborationTargetProjectName: String? = nil
    var collaborationSourceCorptieTaskId: String? = nil
    var collaborationTargetCorptieTaskId: String? = nil
    var collaborationRelation: String? = nil
    var collaborationRouteStatus: String? = nil
    var collaborationRoutingVersion: Int? = nil
    var collaborationTaskTitle: String? = nil
    var collaborationMessageKind: String? = nil
    var collaborationProcessingStatus: String? = nil
    var collaborationConfirmationId: String? = nil
    var collaborationConfirmationStatus: String? = nil
    var collaborationAuthorizationKind: String? = nil
    var collaborationChannelId: String? = nil
    var automationId: String? = nil
    var automationName: String? = nil
    var messageOrigin: String? = nil
    var automationRunStatus: String? = nil
    var automationRunError: String? = nil
    var automationTriggerType: String? = nil
    var automationEventType: String? = nil
    var automationEventSource: String? = nil
    var automationRunId: String? = nil
    var automationEventOccurredAt: String? = nil
    var automationScheduleType: String? = nil
    var automationRunAt: String? = nil
    var automationNextRunAt: String? = nil
    var automationIntervalSeconds: Double? = nil
    var automationConditionCheckIntervalSeconds: Double? = nil
    var automationProcessPollIntervalSeconds: Double? = nil
    var automationExpiresAt: String? = nil
    var systemEventKind: String? = nil
    var systemEventReason: String? = nil
    var systemEventSource: String? = nil
    var rawEventEnvelope: String? = nil
    var fileChanges: [CodexFileChange]? = nil
    var turnDiff: String? = nil

    var authoritativeUserMessageState: UserMessageProcessingState? {
        guard type == "userMessage" else { return nil }
        return UserMessageProcessingState(
            authoritativeValue: userMessageStatus,
            legacyStatus: status
        )
    }
}

typealias UserMessageProcessingState = CorptieClientCore.UserMessageProcessingState

extension CodexThreadItem: CorptieClientCore.ConversationExecutionItem {
    var timelineLegacyMessageStatus: String? { status }
    var timelineIsLocalSubmission: Bool { sourceType == "local_submission" }
    var timelineIsWithdrawn: Bool { withdrawnMessage != nil }
    var timelineHasImages: Bool { !(images ?? []).isEmpty || !(localDraftImages ?? []).isEmpty }
    var timelineMessageOrigin: String? { messageOrigin }
    var executionTitle: String { title }
    var timelineTurnID: String { turnId }
    var timelineTurnStatus: String { turnStatus }
}

struct CodexFileChange: Decodable, Equatable, Sendable {
    let path: String
    let kind: String
}

struct CodexApprovalOption: Identifiable, Codable, Equatable, Sendable {
    let id: String
    let label: String
    let role: String?
    let index: Int?
    let selected: Bool?
}

struct SendMessageResponse: Decodable {
    let mode: String?
    let cleared: Bool?
    let sessionId: String?
    let session: TaskSession?
    let queued: Bool?
    let queuePosition: Int?
    let warning: String?
    let error: String?
    let hint: String?
    let visibleInCodexDesktop: Bool?
}

struct SessionReplacement: Decodable, Equatable, Sendable {
    let previousSessionId: String
    let session: TaskSession
}

struct SessionClearedEventEnvelope: Decodable {
    let payload: SessionReplacement
}

struct CreateCodexThreadResponse: Decodable {
    let session: TaskSession?
    let warning: String?
    let error: String?
    let code: String?
    let suggestedTitle: String?
}

struct CreatePtySessionResponse: Decodable {
    let session: TaskSession?
    let error: String?
    let code: String?
    let suggestedTitle: String?
}

struct BackendSettings: Decodable, Equatable {
    let developmentPreview: Bool
    let environment: String?
    let dataRoot: String
    let choiceParser: ChoiceParserSettings?
    let codexBackend: CodexBackendSettings?
    let codeDiff: CodeDiffSettings?
    let agentProxy: AgentProxySettings?
    let newSessionDefaults: NewSessionDefaults?
    let gateway: GatewaySettings?
    let collaboration: CollaborationSettings?
    let dataRootMigration: DataRootMigrationOperation?

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case developmentPreview, environment, dataRoot, choiceParser, codexBackend, codeDiff, agentProxy
        case newSessionDefaults, gateway, collaboration, dataRootMigration
    }

    init(from decoder: Decoder) throws {
        let dynamic = try decoder.container(keyedBy: BackendSettingsCodingKey.self)
        let allowed = Set(CodingKeys.allCases.map(\.rawValue))
        let unknown = dynamic.allKeys.map(\.stringValue).filter { !allowed.contains($0) }.sorted()
        if !unknown.isEmpty {
            throw DecodingError.dataCorrupted(.init(
                codingPath: decoder.codingPath,
                debugDescription: "Unknown backend settings fields: \(unknown.joined(separator: ", "))"
            ))
        }
        let container = try decoder.container(keyedBy: CodingKeys.self)
        developmentPreview = try container.decodeIfPresent(Bool.self, forKey: .developmentPreview) ?? false
        environment = try container.decodeIfPresent(String.self, forKey: .environment)
        dataRoot = try container.decode(String.self, forKey: .dataRoot)
        choiceParser = try container.decodeIfPresent(ChoiceParserSettings.self, forKey: .choiceParser)
        codexBackend = try container.decodeIfPresent(CodexBackendSettings.self, forKey: .codexBackend)
        codeDiff = try container.decodeIfPresent(CodeDiffSettings.self, forKey: .codeDiff)
        agentProxy = try container.decodeIfPresent(AgentProxySettings.self, forKey: .agentProxy)
        newSessionDefaults = try container.decodeIfPresent(NewSessionDefaults.self, forKey: .newSessionDefaults)
        gateway = try container.decodeIfPresent(GatewaySettings.self, forKey: .gateway)
        collaboration = try container.decodeIfPresent(CollaborationSettings.self, forKey: .collaboration)
        dataRootMigration = try container.decodeIfPresent(DataRootMigrationOperation.self, forKey: .dataRootMigration)
    }
}

private struct BackendSettingsCodingKey: CodingKey {
    let stringValue: String
    let intValue: Int? = nil
    init?(stringValue: String) { self.stringValue = stringValue }
    init?(intValue: Int) { return nil }
}

struct DataRootMigrationReceipt: Decodable, Equatable {
    let databaseIntegrity: String
    let keyRecordCounts: [String: Int]
    let artifactCount: Int
    let artifactBytes: Int
    let verifiedFileCount: Int
    let verifiedFileBytes: Int
    let sourceDataRoot: String
    let dataRoot: String
}

struct DataRootMigrationOperation: Decodable, Equatable {
    let operationId: String
    let generation: Int
    let phase: String
    let sourceDataRoot: String
    let targetDataRoot: String
    let restartRequired: Bool
    let oldDataRootRetained: Bool
    let receipt: DataRootMigrationReceipt?
    let error: DataRootMigrationFailure?
    let history: [DataRootMigrationPhaseEvent]
}

struct DataRootMigrationFailure: Decodable, Equatable {
    let code: String
    let message: String
    let details: DataRootMigrationFailureDetails?
}

struct DataRootMigrationFailureDetails: Decodable, Equatable {
    let blockers: [DataRootMigrationBlocker]?
    let artifactId: String?
    let version: Int?
    let storageKey: String?
}

struct DataRootMigrationBlocker: Decodable, Equatable, Identifiable {
    var id: String { kind }
    let kind: String
    let count: Int
}

struct DataRootMigrationPhaseEvent: Decodable, Equatable, Identifiable {
    var id: String { "\(phase):\(at)" }
    let phase: String
    let at: String
}

enum DataRootMigrationPresentation {
    static func pathsEqual(_ lhs: String?, _ rhs: String) -> Bool {
        guard let lhs else { return false }
        return URL(fileURLWithPath: lhs).standardizedFileURL.path
            == URL(fileURLWithPath: rhs).standardizedFileURL.path
    }

    static func progress(for phase: String) -> Double {
        switch phase {
        case "preflight": 0.08
        case "quiescing": 0.20
        case "checkpointing": 0.34
        case "copying": 0.52
        case "verifying": 0.70
        case "switching": 0.82
        case "restartRequired": 0.88
        case "reconnecting": 0.94
        case "completed": 1.0
        default: 0.0
        }
    }
}

struct CollaborationSettings: Codable, Equatable {
    var requireFirstMessageConfirmation = true
    static let defaults = CollaborationSettings()

    init(requireFirstMessageConfirmation: Bool = true) {
        self.requireFirstMessageConfirmation = requireFirstMessageConfirmation
    }

    private enum CodingKeys: String, CodingKey { case requireFirstMessageConfirmation }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        requireFirstMessageConfirmation = try container.decodeIfPresent(Bool.self, forKey: .requireFirstMessageConfirmation) ?? true
    }
}

struct GatewaySettings: Codable, Equatable {
    var trustedWorkspaces: [String]

    static let defaults = GatewaySettings(trustedWorkspaces: [])
}

struct NewSessionDefaults: Codable, Equatable {
    var sandbox: String
    var approvalPolicy: String
    var codexModel: String?
    var codexReasoningLevel: String?
    var claudeModel: String?
    var taskCreation: TaskCreationDefaults? = nil
}

struct CodexBackendSettings: Codable, Equatable {
    var mode: String

    static let defaults = CodexBackendSettings(mode: "app-server")
}

struct CodeDiffSettings: Codable, Equatable {
    var tool: String

    static let defaults = CodeDiffSettings(tool: "automatic")
}

struct ChoiceParserSettings: Codable, Equatable {
    var provider: String
    var openaiBaseURL: String
    var openaiApiKey: String
    var openaiModel: String
    var localCommand: String
    var localArgs: String
    var localModel: String
    var timeoutMs: Int

    static let defaults = ChoiceParserSettings(
        provider: "local-agent",
        openaiBaseURL: "https://api.openai.com/v1",
        openaiApiKey: "",
        openaiModel: "gpt-4o-mini",
        localCommand: "codex",
        localArgs: "",
        localModel: "",
        timeoutMs: 12000
    )

    enum CodingKeys: String, CodingKey {
        case provider
        case openaiBaseURL
        case openaiApiKey
        case openaiModel
        case localCommand
        case localArgs
        case localModel
        case timeoutMs
    }

    init(
        provider: String,
        openaiBaseURL: String,
        openaiApiKey: String,
        openaiModel: String,
        localCommand: String,
        localArgs: String,
        localModel: String,
        timeoutMs: Int
    ) {
        self.provider = provider
        self.openaiBaseURL = openaiBaseURL
        self.openaiApiKey = openaiApiKey
        self.openaiModel = openaiModel
        self.localCommand = localCommand
        self.localArgs = localArgs
        self.localModel = localModel
        self.timeoutMs = timeoutMs
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        provider = try container.decodeIfPresent(String.self, forKey: .provider) ?? Self.defaults.provider
        openaiBaseURL = try container.decodeIfPresent(String.self, forKey: .openaiBaseURL) ?? Self.defaults.openaiBaseURL
        openaiApiKey = try container.decodeIfPresent(String.self, forKey: .openaiApiKey) ?? Self.defaults.openaiApiKey
        openaiModel = try container.decodeIfPresent(String.self, forKey: .openaiModel) ?? Self.defaults.openaiModel
        localCommand = try container.decodeIfPresent(String.self, forKey: .localCommand) ?? Self.defaults.localCommand
        localArgs = try container.decodeIfPresent(String.self, forKey: .localArgs) ?? Self.defaults.localArgs
        localModel = try container.decodeIfPresent(String.self, forKey: .localModel) ?? Self.defaults.localModel
        timeoutMs = try container.decodeIfPresent(Int.self, forKey: .timeoutMs) ?? Self.defaults.timeoutMs
    }
}

struct ChoiceParserTestResponse: Decodable {
    let ok: Bool
    let error: String?
    let durationMs: Int?
}

struct AgentProxySettings: Codable, Equatable {
    var codex: AgentProxyProfile
    var choiceParser: AgentProxyProfile
    var pty: AgentProxyProfile

    static let defaults = AgentProxySettings(
        codex: .defaults,
        choiceParser: .defaults,
        pty: .defaults
    )

    enum CodingKeys: String, CodingKey {
        case codex
        case choiceParser
        case pty
    }

    init(codex: AgentProxyProfile, choiceParser: AgentProxyProfile, pty: AgentProxyProfile) {
        self.codex = codex
        self.choiceParser = choiceParser
        self.pty = pty
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        codex = try container.decodeIfPresent(AgentProxyProfile.self, forKey: .codex) ?? .defaults
        choiceParser = try container.decodeIfPresent(AgentProxyProfile.self, forKey: .choiceParser) ?? .defaults
        pty = try container.decodeIfPresent(AgentProxyProfile.self, forKey: .pty) ?? .defaults
    }
}

struct AgentProxyProfile: Codable, Equatable {
    var enabled: Bool
    var httpProxy: String
    var httpsProxy: String
    var allProxy: String
    var noProxy: String

    static let defaults = AgentProxyProfile(
        enabled: false,
        httpProxy: "",
        httpsProxy: "",
        allProxy: "",
        noProxy: "localhost,127.0.0.1,::1,.local,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16"
    )
}
