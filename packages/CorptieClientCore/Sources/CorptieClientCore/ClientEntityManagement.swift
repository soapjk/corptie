import Foundation

/// Device-side Project / Task management: the macOS outline context menus over the
/// `tasks.manage` / `projects.manage` grants. Every write is a receipt-backed command.
public struct ClientEntityAction: Decodable, Sendable, Equatable {
    public let available: Bool
    public let reason: String?
    public init(available: Bool, reason: String? = nil) { self.available = available; self.reason = reason }
}

public struct ClientWorkerSessionManagement: Decodable, Sendable {
    public struct WorkerSessionDetail: Decodable, Sendable, Equatable {
        public let id: String
        public var logicalSessionId: String? = nil
        public let projectId: String
        public let title: String
        public let lifecycleState: String
        public let archived: Bool
        public let mainRoleId: String?
        public let deletionStatus: String?
        // Legacy transport names remain stable; business code uses Role.
    enum CodingKeys: String, CodingKey {
        case id, logicalSessionId
        case projectId
        case title
        case lifecycleState
        case archived
        case mainRoleId = "mainAgentId"
        case deletionStatus
    }
}
    public struct Actions: Decodable, Sendable, Equatable {
        public let rename: ClientEntityAction
        public let edit: ClientEntityAction
        public let restart: ClientEntityAction
        public let archive: ClientEntityAction
        public let unarchive: ClientEntityAction
        public let delete: ClientEntityAction
    }
    public let schemaVersion: Int
    public var logicalSessionId: String? = nil
    public let task: WorkerSessionDetail
    public let roles: [ClientWorkerSessionCreationOptions.Resource]
    public let actions: Actions
    // Legacy transport names remain stable; business code uses Role.
    enum CodingKeys: String, CodingKey {
        case schemaVersion, logicalSessionId
        case task = "workerSession"
        case roles = "agents"
        case actions
    }
}

/// Only identities cross the wire. The host resolves ownership and paths at admission.
public struct ClientDeletionSelection: Codable, Sendable, Equatable {
    public let workerSessionId, projectId: String
    public let sessionIds, childIds, jobIds, artifactIds, processKeys: [String]
    public let worktreeId, branchName, headOid, directory: String?
}

/// Deletion confirmation includes process paths needed for an informed stop decision.
public struct ClientWorkerSessionDeletionPlan: Decodable, Sendable {
    public var recoveryAvailable: Bool? = nil
    public let conflictCleanup: ClientWorktreeConflictCleanup?
    public let parentWorkerSessionId: String?
    public struct Artifact: Decodable, Sendable, Identifiable, Equatable {
        public let id: String
        public let title: String
    }
    public struct Worktree: Decodable, Sendable, Equatable {
        public let branchName: String?
        public let dirty: Bool
        public let mergedIntoMain: Bool
        public let aheadOfMain: Int
    }
    public struct Risk: Decodable, Sendable, Equatable {
        public var processes: [ClientDeletionProcess]? = nil
        public let code: String
        public let message: String
        public let files: [String]?
        public let commitCount: Int?
    }
    public let schemaVersion: Int
    public let workerSessionId: String
    /// `blocked` / `risky` / `safe`.
    public let status: String
    public let associatedSessionCount: Int
    public let selection: ClientDeletionSelection?
    public let sharedWorktree: Bool?
    public let preservedArtifactCount: Int?
    public let childWorkerSessionIds: [String]?
    public let artifacts: [Artifact]
    public let worktree: Worktree?
    public let risks: [Risk]
    public let blockers: [Risk]
}

/// Mirrors the server's conservative risk classification on every client.
public enum TaskDeletionConfirmationPolicy {
    /// The host checks the exact session, outstanding work and data at preview and commit.
    public static func canBeginCountdown(_ state: SessionExecutionState?) -> Bool {
        switch state {
        case .complete, .failed, .cancelled: true
        case .running, .blocked, nil: false
        }
    }

    public static func isTaskLevelBlocker(_ code: String) -> Bool {
        switch code {
        case "MAIN_WORKTREE", "PROJECT_MAINTENANCE_WORKTREE", "SHARED_WITH_ACTIVE_TASK",
             "GIT_OPERATION_IN_PROGRESS", "UNRESOLVED_CONFLICTS", "WORKTREE_LOCKED",
             "TASK_BACKGROUND_WORK_RUNNING", "TASK_BACKGROUND_IDENTITY_UNPROVEN":
            false
        default:
            true
        }
    }

    public static func isCodeRisk(_ code: String) -> Bool {
        switch code {
        case "UNCOMMITTED_CHANGES", "UNTRACKED_FILES", "NOT_MERGED_INTO_MAIN", "NOT_DELIVERED_TO_PARENT": true
        default: false
        }
    }

    public static func canForceDelete(riskCodes: [String], branchName: String?) -> Bool {
        branchName?.isEmpty == false && riskCodes.allSatisfy(isCodeRisk)
    }
}

public struct ProjectSessionAutomation: Codable, Hashable, Sendable {
    public var autoCleanupSessions: Bool
    public var autoAdvanceSessions: Bool
    public let revision: Int

    public init(autoCleanupSessions: Bool, autoAdvanceSessions: Bool, revision: Int) {
        self.autoCleanupSessions = autoCleanupSessions
        self.autoAdvanceSessions = autoAdvanceSessions
        self.revision = revision
    }

    public var enabled: Bool { autoCleanupSessions || autoAdvanceSessions }
}

public struct ProjectAutomationDraft: Equatable, Sendable {
    public private(set) var saved: ProjectSessionAutomation?
    public var value: ProjectSessionAutomation

    public init(_ settings: ProjectSessionAutomation?) {
        saved = settings
        value = settings ?? ProjectSessionAutomation(autoCleanupSessions: false, autoAdvanceSessions: false, revision: 0)
    }

    public var change: ProjectSessionAutomation? {
        guard let saved, saved != value else { return nil }
        return value
    }
}

public struct ClientProjectManagement: Decodable, Sendable {
    public struct ProjectDetail: Decodable, Sendable, Equatable {
        public let sessionAutomation: ProjectSessionAutomation
        public let maintenanceBranch: String?
        public let maintenanceBranchIsMain: Bool?
        public let id: String
        public let name: String
        public let description: String
        public let tags: [String]?
        public let status: String
    }
    public struct Actions: Decodable, Sendable, Equatable {
        public let edit: ClientEntityAction
        public let delete: ClientEntityAction
        public let manageAutomation: ClientEntityAction
        public let repairLocalState: ClientEntityAction?
    }
    public let schemaVersion: Int
    public let project: ProjectDetail
    public let actions: Actions
}

public struct ClientProjectLocalState: Decodable, Sendable, Equatable {
    public let schemaVersion: Int?
    public let state: String
    public let scope: String
    public let gitStatus: String?
    public let code: String?
    public var isReady: Bool { state == "ready" }
    public var titleKey: String {
        switch state {
        case "ready": "本地目录已就绪"
        case "missing": "尚未初始化本地目录"
        default: "本地目录需要检查"
        }
    }
}

/// Closed command bodies; the host rejects unknown keys, so each command only
/// carries the fields the matching macOS action edits.
public struct ClientWorkerSessionUpdate: Codable, Sendable, Equatable {
    public var titleSessionId: String?
    public var pinned: Bool?
    public let requestId: String?
    public var title: String?
    public var autoTitleEnabled: Bool?
    public var coordinationEnabled: Bool?
    public var mainRoleId: String?
    public init(requestId: String? = nil) { self.requestId = requestId }
    // Legacy transport names remain stable; business code uses Role.
    enum CodingKeys: String, CodingKey {
        case requestId
        case title
        case autoTitleEnabled, titleSessionId, pinned
        case coordinationEnabled
        case mainRoleId = "mainAgentId"
    }
}
public struct ClientWorkerSessionArchive: Codable, Sendable, Equatable {
    public let requestId: String?
    public let archived: Bool
    public init(requestId: String? = nil, archived: Bool) { self.requestId = requestId; self.archived = archived }
}
public struct ClientWorkerSessionDeletionOptions: Codable, Sendable, Equatable {
    public var stopRunning = false
    public var cancelStartup = false
    public var selection: ClientDeletionSelection?
    public var cancelIntegration = false
    public init() {}
    public func resolves(_ code: String) -> Bool {
        switch code {
        case "SESSION_BUSY": return stopRunning
        case "TASK_BACKGROUND_WORK_RUNNING": return true
        case "START_IN_PROGRESS": return cancelStartup
        case "ACTIVE_WORKTREE_INTEGRATION_JOB": return cancelIntegration
        case "GIT_OPERATION_IN_PROGRESS", "UNRESOLVED_CONFLICTS", "WORKTREE_LOCKED": return true
        default: return false
        }
    }
}

public struct ClientWorkerSessionDeletion: Codable, Sendable, Equatable {
    public let requestId: String
    /// `safe` or `force`.
    public var mode = "safe"
    public var deleteWorktree = true
    /// `delete`, `project` or `retain`.
    public var artifactDisposition = "retain"
    public var acknowledgeDataLoss: Bool?
    public var stopRunning = false
    public var cancelStartup = false
    public var selection: ClientDeletionSelection?
    public var cancelIntegration = false
    public init(requestId: String) { self.requestId = requestId }
}
public struct ClientProjectUpdate: Codable, Sendable, Equatable {
    public var sessionAutomation: ProjectSessionAutomation?
    public let requestId: String?
    public var name: String?
    public var description: String?
    public var profile: String?
    public var tags: [String]?
    public var workspaceId: String?
    public var contributorRoleIds: [String]?

    public init(requestId: String? = nil, name: String? = nil, description: String? = nil) {
        self.requestId = requestId
        self.name = name
        self.description = description
    }

    enum CodingKeys: String, CodingKey {
        case requestId, name, description, profile, tags, workspaceId, sessionAutomation
        case contributorRoleIds = "contributorAgentIds"
    }
}
public struct ClientProjectCreationOptions: Decodable, Sendable {
    public let directoryBrowsing: Bool?
    public let directoryRoots: [String]?
    public let roles: [ClientWorkerSessionCreationOptions.Resource]
    // Legacy transport names remain stable; business code uses Role.
    enum CodingKeys: String, CodingKey {
        case roles = "agents"
        case directoryBrowsing
        case directoryRoots
    }
}
public struct ClientChatCreationOptions: Decodable, Sendable {
    public struct Provider: Decodable, Identifiable, Sendable {
        public let id: String
        public let name: String
        public let available: Bool
        public let supportsModels: Bool?
        public let supportsReasoning: Bool?
        public let supportsServiceTier: Bool?
        public let supportsAccountUsage: Bool?
        public let supportsPermissions: Bool?
    }
    public let permissionDefaults: ComposerPermissionChoice?
    public let schemaVersion: Int
    public let roles: [ClientWorkerSessionCreationOptions.Resource]
    public let providers: [Provider]
    public let defaultProviderId: String?

    public let defaultRoleId: String?

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        schemaVersion = try values.decode(Int.self, forKey: .schemaVersion)
        roles = try values.decode([ClientWorkerSessionCreationOptions.Resource].self, forKey: .roles)
        defaultRoleId = try values.decode(String?.self, forKey: .defaultRoleId)
        try CreationTarget.validate(defaultRoleId, in: roles)
        providers = try values.decode([Provider].self, forKey: .providers)
        defaultProviderId = try values.decodeIfPresent(String.self, forKey: .defaultProviderId)
        permissionDefaults = try values.decodeIfPresent(ComposerPermissionChoice.self, forKey: .permissionDefaults)
    }

    public var preferredProvider: String? {
        providers.first { $0.available && $0.id == defaultProviderId }?.id ?? providers.first(where: \.available)?.id
    }
    // Legacy transport names remain stable; business code uses Role.
    enum CodingKeys: String, CodingKey {
        case schemaVersion
        case roles = "agents"
        case providers
        case defaultProviderId, permissionDefaults, defaultRoleId
    }
}
public struct ClientChatCreation: Encodable, Sendable {
    public let requestId: String
    public let title: String
    public let roleId: String
    public let providerId: String
    public var model: String?
    public let permissions: ComposerPermissionChoice?
    public var initialMessage: ClientCreationMessage?
    public init(requestId: String, title: String, roleId: String, providerId: String, model: String? = nil,
                permissions: ComposerPermissionChoice? = nil, initialMessage: ClientCreationMessage? = nil) {
        self.permissions = permissions
        self.initialMessage = initialMessage
        self.model = model
        self.requestId = requestId; self.title = title; self.roleId = roleId; self.providerId = providerId
    }
    // Legacy transport names remain stable; business code uses Role.
    enum CodingKeys: String, CodingKey {
        case requestId
        case title
        case roleId = "agentId"
        case providerId, model, permissions, initialMessage
    }
}
public struct ClientProjectCreation: Encodable, Sendable {
    public let maintenance: ClientProjectMaintenance?
    public let requestId: String
    public let name: String
    public let description: String?
    public let contributorRoleIds: [String]
    public let directoryPath: String?
    private let id: String?
    private let avatarPath: String?
    private let profile: String?
    private let tags: [String]?
    private let workspaceId: String?

    public init(requestId: String, name: String, description: String, contributorRoleIds: [String],
                directoryPath: String? = nil, maintenance: ClientProjectMaintenance? = nil) {
        self.maintenance = maintenance
        self.requestId = requestId
        self.name = name
        self.description = description
        self.contributorRoleIds = contributorRoleIds
        self.directoryPath = directoryPath
        id = nil
        avatarPath = nil
        profile = nil
        tags = nil
        workspaceId = nil
    }

    // A local workspace ID and an authorized remote directory are distinct inputs.
    public init(localID: String?, name: String, description: String?, contributorRoleIds: [String],
                avatarPath: String?, profile: String, tags: [String], workspaceId: String?,
                requestId: String = UUID().uuidString, maintenance: ClientProjectMaintenance? = nil) {
        self.requestId = requestId
        self.maintenance = maintenance
        directoryPath = nil
        self.name = name
        self.description = description
        self.contributorRoleIds = contributorRoleIds
        id = localID?.isEmpty == false ? localID : nil
        self.avatarPath = avatarPath?.isEmpty == false ? avatarPath : nil
        self.profile = profile
        self.tags = tags.isEmpty ? nil : tags
        self.workspaceId = workspaceId?.isEmpty == false ? workspaceId : nil
    }

    enum CodingKeys: String, CodingKey {
        case requestId, name, description, directoryPath, id, avatarPath, profile, tags, workspaceId
        case contributorRoleIds = "contributorAgentIds"
        case maintenance
    }
}

/// A single POST works with hosts returning either the original receipt or the
/// shared creation envelope. Only the original receipt carries command identity.
public struct ClientCreationReceipt: Decodable {
    public static let accept = "application/json; profile=corptie-creation"
    public let receipt: ClientCommandReceipt

    enum CodingKeys: CodingKey { case receipt }
    public init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        receipt = fields.contains(.receipt) ? try fields.decode(ClientCommandReceipt.self, forKey: .receipt)
            : try ClientCommandReceipt(from: decoder)
    }
}

public struct ClientCreatedProject<Project: Decodable>: Decodable {
    public let project: Project
    enum CodingKeys: CodingKey { case project }

    public init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        project = fields.contains(.project) ? try fields.decode(Project.self, forKey: .project)
            : try Project(from: decoder)
    }
}
public struct ClientProjectDirectory: Decodable, Sendable {
    public struct GitRestriction: Decodable, Sendable {
        public let kind: String
        public let mainPath: String?
    }

    public let path: String
    public let parent: String?
    public let directories: [String]
    /// Older hosts only check the root at project creation time.
    public let gitRestriction: GitRestriction?

    public func canSelect(input: String) -> Bool {
        input == path && gitRestriction == nil
    }

    public static let rootRequiredMessage = "Git 项目只能选择主工作树的根目录。请在目标设备上运行 git worktree list 查看主工作树路径。"
}
public struct ClientEntityRequest: Codable, Sendable, Equatable {
    public let requestId: String
    public init(requestId: String) { self.requestId = requestId }
}

/// `entityResult` on a receipt; which fields are present depends on `kind`.
public struct ClientEntityCommandResult: Codable, Sendable, Equatable {
    public let maintenanceBranch: String?
    public let maintenanceBranchIsMain: Bool?
    public let logicalSessionId: String?
    public let coordinationEnabled: Bool?
    public let ownershipRevision: Int?
    public let resourceVersion: Int?
    public let sessionId: String?
    public let workerSessionId: String?
    public let projectId: String?
    public let title: String?
    public let name: String?
    public let archived: Bool?
    public let status: String?
    public let operationId: String?
    public let state: String?
}

/// A mode belongs to the logical session and its current binding.
public struct ClientSessionSuperMode: Equatable, Sendable {
    public let ownerID: String
    public let sessionID: String
    public let workerSessionID: String?
    public let enabled: Bool
    public let revision: Int

    public init?(capabilities: ClientSessionCapabilities) {
        guard let workspace = capabilities.workspace,
              let owner = try? ClientSessionOwnershipContract.requireLogicalID(capabilities.logicalSessionId),
              let value = workspace.superAgentEnabled, let version = workspace.superAgentRevision, version >= 0,
              !capabilities.sessionId.isEmpty else { return nil }
        ownerID = owner
        sessionID = capabilities.sessionId
        workerSessionID = workspace.workerSessionId
        enabled = value
        revision = version
    }

    public init?(session: ClientSession) {
        guard session.sessionKind == "worker", session.sessionPurpose != .coordinationShadow,
              let owner = try? ClientSessionOwnershipContract.requireLogicalID(session.logicalSessionId),
              let value = session.superAgentEnabled, let version = session.superAgentRevision, version >= 0 else { return nil }
        ownerID = owner
        sessionID = session.id
        workerSessionID = session.workerSessionId
        enabled = value
        revision = version
    }

    public init?(result: ClientEntityCommandResult) {
        guard let owner = try? ClientSessionOwnershipContract.requireLogicalID(result.logicalSessionId),
              let id = result.sessionId, !id.isEmpty, let value = result.coordinationEnabled,
              let version = result.ownershipRevision ?? result.resourceVersion, version >= 0 else { return nil }
        ownerID = owner
        sessionID = id
        workerSessionID = result.workerSessionId
        enabled = value
        revision = version
    }

    /// Only a newer receipt for this exact binding may precede its inventory update.
    public func supersedes(_ other: Self) -> Bool {
        ownerID == other.ownerID && sessionID == other.sessionID && workerSessionID == other.workerSessionID && revision > other.revision
    }

    public func confirms(_ receipt: ClientCommandReceipt, requestID: String, enabled target: Bool) -> Bool {
        guard receipt.schemaVersion == 1, receipt.requestId == requestID,
              receipt.journalKind == ClientWorkerSessionCommand.update.kind, receipt.status == "completed",
              let result = receipt.entityResult, let updated = Self(result: result) else { return false }
        return updated.enabled == target && updated.supersedes(self)
    }
}

public enum ClientWorkerSessionCommand: String, Sendable {
    case update, archive, restart, delete
    public var kind: String { "task_\(rawValue)" }
}
public enum ClientProjectCommand: String, Sendable {
    case update, delete
    case repairLocalState = "repair-local-state"
    public var kind: String { "project_\(rawValue)" }
}

/// A point-in-time system observation, not an assertion of the process's purpose.
public struct ClientDeletionProcess: Codable, Sendable, Equatable, Identifiable {
    public var id: Int { pid }
    public let pid: Int
    public let processName: String?
    public let applicationName: String?
    public let applicationPath: String?
    public let executablePath: String?
    public let workingDirectory: String?
    public let parentPid: Int?
    public let elapsed: String?
    public let state: String?
    public let orphaned: Bool?
    public let purpose: String?
    public let detailError: String?
    public let canStop: Bool?
}

extension ClientWorkerSessionManagement.WorkerSessionDetail {
    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        logicalSessionId = try values.decodeIfPresent(String.self, forKey: .logicalSessionId)
        projectId = try values.decode(String.self, forKey: .projectId)
        title = try values.decode(String.self, forKey: .title)
        lifecycleState = try values.decode(String.self, forKey: .lifecycleState)
        archived = try values.decode(Bool.self, forKey: .archived)
        mainRoleId = try values.decodeIfPresent(String.self, forKey: .mainRoleId)
        deletionStatus = try values.decodeIfPresent(String.self, forKey: .deletionStatus)
    }
}

extension ClientProjectManagement {
    private enum CodingKeys: String, CodingKey {
        case schemaVersion, project, actions
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        schemaVersion = try values.decode(Int.self, forKey: .schemaVersion)
        project = try values.decode(ProjectDetail.self, forKey: .project)
        actions = try values.decode(Actions.self, forKey: .actions)
    }
}

extension ClientEntityCommandResult {
    private enum CodingKeys: String, CodingKey {
        case logicalSessionId, coordinationEnabled, ownershipRevision, resourceVersion
        case sessionId, workerSessionId, projectId, title, name, archived
        case maintenanceBranch, maintenanceBranchIsMain
        case status, operationId, state
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        logicalSessionId = try values.decodeIfPresent(String.self, forKey: .logicalSessionId)
        coordinationEnabled = try values.decodeIfPresent(Bool.self, forKey: .coordinationEnabled)
        ownershipRevision = try values.decodeIfPresent(Int.self, forKey: .ownershipRevision)
        resourceVersion = try values.decodeIfPresent(Int.self, forKey: .resourceVersion)
        sessionId = try values.decodeIfPresent(String.self, forKey: .sessionId)
        workerSessionId = try values.decodeIfPresent(String.self, forKey: .workerSessionId)
        projectId = try values.decodeIfPresent(String.self, forKey: .projectId)
        title = try values.decodeIfPresent(String.self, forKey: .title)
        name = try values.decodeIfPresent(String.self, forKey: .name)
        maintenanceBranch = try values.decodeIfPresent(String.self, forKey: .maintenanceBranch)
        maintenanceBranchIsMain = try values.decodeIfPresent(Bool.self, forKey: .maintenanceBranchIsMain)
        archived = try values.decodeIfPresent(Bool.self, forKey: .archived)
        status = try values.decodeIfPresent(String.self, forKey: .status)
        operationId = try values.decodeIfPresent(String.self, forKey: .operationId)
        state = try values.decodeIfPresent(String.self, forKey: .state)
    }
}
