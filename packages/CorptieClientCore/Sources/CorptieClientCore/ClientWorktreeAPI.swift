import Foundation

public struct ClientWorktreeBusyContext: Decodable, Equatable, Sendable {
    public let worktreeId: String?
    public let sessionId: String?
    public let sessionTitle: String?
    public let reason: String
    public let count: Int?
    public let jobId: String?
    public let status: String?
    public let phase: String?

    public static func failureMessage(code: String, context: Self?, localize: (String) -> String) -> String? {
        guard code == "TASK_HIERARCHY_BUSY" else { return nil }
        let fallback = "A participating workspace has unfinished Session or Git work. Wait for it to finish, then generate a new integration plan."
        guard let context else { return localize(fallback) }
        let name = [context.sessionTitle, context.sessionId, context.worktreeId]
            .compactMap { $0 }.first { !$0.isEmpty } ?? localize("A participating workspace")
        let template: String
        switch context.reason {
        case "ACTIVE_TURN":
            template = "Integration blocked: %@ is still running. Wait for it to finish, then generate a new plan."
        case "WAITING_APPROVAL":
            template = "Integration blocked: %@ is waiting for input or approval. Resolve it, then generate a new plan."
        case "UNSETTLED_DELIVERY":
            if let count = context.count, count > 0 {
                return String(format: localize("Integration blocked: %@ has %@ unfinished message deliveries. Wait for processing to finish, then generate a new plan."), name, String(count))
            }
            template = "Integration blocked: %@ has unfinished message deliveries. Wait for processing to finish, then generate a new plan."
        case "BACKGROUND_OPERATION":
            template = "Integration blocked: %@ has unfinished background work. Wait for it to finish, then generate a new plan."
        case "INTEGRATION_JOB":
            return String(format: localize("Integration blocked by another Git integration job (%@). Review that job before retrying."), context.jobId ?? "—")
        default:
            return localize(fallback)
        }
        return String(format: localize(template), name)
    }
}

public struct ClientManagedRepository: Identifiable, Decodable, Equatable, Sendable {
    public let id: String
    public let path: String
    public let name: String
    public let discoveredAt: String
    public let lastValidatedAt: String
    public let mainPath: String?
    public let availability: String
    public let worktreeCount: Int
}

public struct ClientManagedRepositoryDetail: Decodable, Equatable, Sendable {
    public let repository: ClientManagedRepository
    public let inventory: ClientManagedGitRepository
    public let latestJob: ClientWorktreeJob?
}

public struct ClientManagedGitRepository: Decodable, Equatable, Sendable {
    public var taskHierarchyCapabilities: TaskHierarchyCapabilities? = nil
    public let repositoryId: String
    public let inventoryVersion: String
    public let mainWorktreeId: String
    public let mainPath: String
    public let mainBranch: String?
    public let mainHeadOid: String?
    public let pendingWorktreeCount: Int
    public let worktrees: [ClientManagedWorktree]
}

/// The repository inventory also contains checkouts outside any Corptie project.
/// A one-click integration may also bring unowned branches into the selected project's maintenance branch.
public struct ClientWorktreeProjectBinding: Decodable, Equatable, Sendable {
    public let projectId: String
    public let worktreeId: String?
    public let branchName: String?
    public let revision: Int?
    public let status: String

    public var isReady: Bool {
        status == "ready" && revision != nil && worktreeId?.isEmpty == false && branchName?.isEmpty == false
    }

    public static func allows(source: Self?, sourceProjectID: String? = nil, target: Self?, targetID: String?,
                              operation: ClientWorktreePlanOperation = .merge) -> Bool {
        guard let target else { return source == nil }
        guard target.isReady, operation == .converge || target.worktreeId == targetID else { return false }
        if let source { return source == target }
        return operation == .integrate && sourceProjectID == nil
    }
}

public struct ClientManagedWorktree: Identifiable, Decodable, Equatable, Sendable {
    public var hierarchy: WorktreeHierarchy? = nil
    public var id: String { worktreeId }
    public let worktreeId: String
    public let path: String
    public let isMain: Bool
    public var isProjectMaintenance: Bool? = nil
    public var projectId: String? = nil
    public var projectGitBinding: ClientWorktreeProjectBinding? = nil
    public var isMaintenanceRoot: Bool { isMain || isProjectMaintenance == true }
    public let availability: String
    public let headOid: String?
    public let branchName: String?
    public let isDetached: Bool
    public let isLocked: Bool
    public let lockReason: String?
    public let isPrunable: Bool?
    public let pruneReason: String?
    public let state: String
    public let dirty: Bool?
    public let statusSummary: String?
    public let diffStat: String?
    public let changedFiles: [String]
    public let operationState: String?
    public let conflictFiles: [String]
    public let mergedIntoMain: Bool?
    public let synchronizedWithMain: Bool?
    public let aheadOfMain: Int?
    public let behindMain: Int?
    public let pendingIntegration: Bool
    public let associations: [ClientWorktreeAssociation]
    public let deletionBlocker: ClientWorktreeDeletionBlocker?
    public var gitHubPush: ClientGitHubPushStatus?
    public var cleanupAction: ClientWorktreeCleanupAction? = nil
    public var isStaleRegistration: Bool { cleanupAction?.kind == "remove_stale_registration" }
}

public struct ClientWorktreeCleanupAction: Decodable, Equatable, Sendable {
    public let kind: String
    public let available: Bool
    public let blocker: ClientWorktreeDeletionBlocker?
}

public struct ClientWorktreeAssociation: Decodable, Equatable, Sendable {
    public let logicalSessionId: String
    public let sessionId: String?
    public let title: String?
    public let active: Bool
    public let workerSessionId: String?
    public let taskTitle: String?
}

public struct ClientWorktreeDeletionBlocker: Decodable, Equatable, Sendable {
    public let code: String
    public let reason: String
}

public struct ClientGitHubPushStatus: Decodable, Equatable, Sendable {
    public let available: Bool
    public let pending: Bool
    public let dirty: Bool
    public let unpushedCommitCount: Int
    public let branch: String?
    public let destinationUrl: String?
    public let error: String?
}

public struct ClientGitHubPushResult: Decodable, Equatable, Sendable {
    public let pushed: Bool
    public let committed: Bool
    public let commitMessage: String?
    public let headOid: String
    public let branch: String
    public let destinationUrl: String
}

public struct ClientDevelopmentServiceStatus: Decodable, Equatable, Sendable {
    public let repositoryId: String
    public let toolset: ClientRepositoryToolsetStatus
    public let service: ClientRepositoryServiceStatus
}

public struct ClientRepositoryToolsetStatus: Decodable, Equatable, Sendable {
    public let installed: Bool
    public let configured: Bool
    public let manifestConfigured: Bool
    public let compatible: Bool
    public let requiresUpdate: Bool
    public let schemaVersion: Int?
    public let mainPath: String
    public let toolsetPath: String
    public let profiles: [ClientRepositoryServiceProfile]
    public let selectedProfile: String
}

public struct ClientRepositoryServiceProfile: Identifiable, Decodable, Equatable, Sendable {
    public let id: String
    public let label: String
    public let description: String
}

public struct ClientRepositoryServiceStatus: Decodable, Equatable, Sendable {
    public let state: String
    public let configurationError: String?
    public let freshness: String
    public let running: Bool?
    public let healthy: Bool?
    public let mainHeadOid: String?
    public let runningRevision: String?
    public let runningBranch: String?
    public let runningCommitTime: String?
    public let dirty: Bool?
    public let startedAt: String?
    public let worktreePath: String?
    public let desiredProfile: String?
    public let runningProfile: String?
    public let artifactId: String?
    public let sourceFingerprint: String?
    public let verified: Bool?
    public let verificationDetail: String?
}

public struct ClientGitCommitProtectionStatus: Decodable, Equatable, Sendable {
    public var protectedPathsDigest: String? = nil
    public let repositoryRoot: String
    public let protectedPaths: [String]
    public let localSymlinkPaths: [String]?
    public let suggestedIgnorePatterns: [String]
    public let warningEnabled: Bool
    public let requiresDecision: Bool
}

public struct ClientWorktreeCommitPolicyBlocker: Decodable, Equatable, Sendable {
    public let id: String
    public let version: Int
    public let worktreeId: String
    public let files: [ClientWorktreeCommitPolicyFile]
}

public struct ClientWorktreeCommitPolicyFile: Identifiable, Decodable, Equatable, Sendable {
    public var id: String { path }
    public let path: String
    public let supportedActions: [String]
    public let appliedAction: String?
}

public struct ClientWorktreeCommitPolicyResidue: Decodable, Equatable, Sendable {
    public let id: String
    public let paths: [String]
    public let supportedActions: [String]
}

public struct ClientWorktreeMarkdownDecision: Encodable, Sendable {
    public let path: String
    public let action: String
    public init(path: String, action: String) { self.path = path; self.action = action }
}

public struct ClientWorktreeRollbackPreview: Decodable, Equatable, Sendable {
    public let id: String
    public let jobId: String
    public let targets: [ClientWorktreeRollbackTarget]
}

public struct ClientWorktreeRollbackTarget: Identifiable, Decodable, Equatable, Sendable {
    public var id: String { worktreeId }
    public let worktreeId: String
    public let path: String
    public let branchName: String?
    public let baselineHead: String
    public let currentHead: String
    public let operation: String?
    public let changedFiles: [String]
    public let ownedCommits: [String]
    public let additionalCommits: [String]
    public let restoresLocalChanges: Bool?
    public let blockingPaths: [String]?
    public let requiresPreservation: Bool
    public let published: Bool
    public let mode: String
}

/// A snapshot returned by cancel-preview. Missing previews are never approvals.
public enum ClientWorktreeRollbackState: Equatable, Sendable {
    case stopping
    case reviewing(ClientWorktreeRollbackPreview, canResume: Bool)
    case rollingBack
    case blocked(String)
    case finished

    public init(reported: String?, status: String, phase: String, preview: ClientWorktreeRollbackPreview?,
                canResume: Bool, diagnostic: String?) {
        if status == "completed" || status == "canceled" {
            self = .finished
            return
        }
        switch (reported, phase) {
        case ("reviewing", "rollback_review"), (nil, "rollback_review"):
            if status == "paused", let preview {
                self = .reviewing(preview, canResume: canResume)
                return
            }
        case ("stopping", _), (nil, "rollback_stopping"):
            self = .stopping
            return
        case ("rolling_back", _), (nil, "rollback_running"):
            self = .rollingBack
            return
        default:
            break
        }
        self = .blocked(diagnostic ?? "当前没有可确认的回滚范围，请重新检查。")
    }
}

public struct ClientWorktreeRollbackEnvelope: Decodable, Sendable {
    public let rollbackState: String?
    public let job: ClientWorktreeJob
    public let rollback: ClientWorktreeRollbackPreview?
}

public struct ClientWorktreeJob: Identifiable, Decodable, Equatable, Sendable {
    public struct MergeText: Decodable, Equatable, Sendable {
        public let parent: String
        public let source: String
        public let merged: String?
    }
    public var mergeText: MergeText? = nil
    public struct CollisionReview: Decodable, Equatable, Sendable {
        public var fingerprint: String? = nil
        public let targetPath: String
        public let source: String
        public let identicalCount: Int
        public var offset: Int? = nil
        public var total: Int? = nil
        public var selectedCount: Int? = nil
        public var draftRevision: Int? = nil
        public var selections: [String: String]? = nil
        public let differentFiles: [String]
    }
    public var collisionReview: CollisionReview? = nil
    public var commitPolicyBlocker: ClientWorktreeCommitPolicyBlocker? = nil
    public var commitPolicyResidue: ClientWorktreeCommitPolicyResidue? = nil
    public var graphExecution: ClientWorktreeGraphExecution? = nil
    public var availableActions: [String]? = nil
    public var recovery: ClientWorktreeRecovery? = nil
    public var diagnosticText: String? = nil
    public var errorSummary: String? = nil
    public var completionEvidence: ClientWorktreeCompletionEvidence? = nil
    public let notification: OperationJobSnapshot?
    public let id: String
    public let repositoryId: String
    public let status: String
    public let phase: String
    public let planFingerprint: String
    public let error: String?
    public let createdAt: String
    public let updatedAt: String
    public let confirmedAt: String?
    public let completedAt: String?
    public let plan: ClientWorktreePlan
    public let currentWorktreeId: String?
    public let progress: ClientWorktreeProgress
    public let conflictResolution: ClientWorktreeConflictResolution?
    public let conflictAutomation: ClientWorktreeConflictAutomation?

    public var shouldPoll: Bool {
        if ["completed", "canceled"].contains(status) { return false }
        return ["queued", "running", "cancellation_requested", "replanning"].contains(status)
            || conflictResolution?.status == "running"
    }
    public var canStopKeepingMerges: Bool {
        canCancel && status != "awaiting_confirmation" && plan.operationType != "sync"
            && phase != "rollback_running" && phase != "rollback_stopping"
    }
    public var canCancel: Bool {
        supports("cancel")
    }
    public func supports(_ action: String) -> Bool { availableActions?.contains(action) == true }
    public var hasMergeConflict: Bool {
        status == "paused" && plan.operationType != "sync"
            && plan.items.contains { $0.worktreeId == currentWorktreeId && $0.mergeStatus == "conflict" }
    }
}

public struct ClientWorktreeRecovery: Decodable, Equatable, Sendable {
    public let kind: String?
    public let message: String
}

public struct ClientWorktreeCompletionEvidence: Decodable, Equatable, Sendable {
    public let schemaVersion: Int
    public let verifiedAt: String
    public let repositoryId: String
    public let mainWorktreeId: String
    public let branchName: String?
    public let mainHead: String
    public let verifiedHeads: [String]
}

public struct ClientWorktreeGraphExecution: Decodable, Equatable, Sendable {
    public struct Step: Decodable, Equatable, Sendable {
        public let kind: String
        public let rootWorkerSessionId: String?
        public var rootLogicalSessionId: String? = nil
    }
    public let index: Int
    public let steps: [Step]
    public let acceptanceSessionId: String?
    public var acceptanceLogicalSessionID: String? {
        guard steps.indices.contains(index), steps[index].kind == "acceptance" else { return nil }
        return steps[index].rootLogicalSessionId
    }
    public var acceptanceWorkerSessionID: String? {
        guard steps.indices.contains(index), steps[index].kind == "acceptance" else { return nil }
        return steps[index].rootWorkerSessionId
    }
}

public struct ClientWorktreePlan: Decodable, Equatable, Sendable {
    public struct Orchestration: Decodable, Equatable, Sendable {
        public struct Step: Decodable, Equatable, Sendable {
            public let label: String

            private enum CodingKeys: String, CodingKey {
                case label, kind, sourceBranchNames, targetBranchName
            }

            public init(from decoder: Decoder) throws {
                let fields = try decoder.container(keyedBy: CodingKeys.self)
                if let suppliedLabel = try fields.decodeIfPresent(String.self, forKey: .label) {
                    label = suppliedLabel
                    return
                }
                let kind = try fields.decode(String.self, forKey: .kind)
                let target = try fields.decode(String.self, forKey: .targetBranchName)
                if kind == "acceptance" {
                    label = "验收已集成的父分支：\(target)"
                } else {
                    let sources = try fields.decode([String].self, forKey: .sourceBranchNames)
                    label = "\(sources.joined(separator: ", ")) → \(target)"
                }
            }
        }
        public let steps: [Step]
    }
    public var orchestration: Orchestration? = nil
    public var taskScope: TaskHierarchyScope? = nil
    public var syncStrategy: String? = nil
    public let repositoryId: String
    public let operationType: String?
    public let syncMode: String?
    public let targetWorktreeId: String?
    public let targetBranchName: String?
    public let sourceWorktreeIds: [String]?
    public let executionPath: String?
    public let mainWorktreeId: String
    public let mainPath: String
    public let mainHeadBefore: String?
    public let inventoryVersion: String
    public let mergeOrder: [String]
    public let blockingRisks: [ClientWorktreeRisk]
    public let items: [ClientWorktreePlanItem]
}

public struct ClientWorktreePlanItem: Identifiable, Decodable, Equatable, Sendable {
    public var id: String { worktreeId }
    public let ordinal: Int
    public let worktreeId: String
    public let path: String
    public let branchName: String?
    public let isMain: Bool
    public let actualIsMain: Bool?
    public let isTarget: Bool?
    public let availability: String
    public let statusSummary: String
    public let changedFiles: [String]
    public let dirty: Bool
    public let aheadOfMain: Int?
    public let behindMain: Int?
    public let mergedIntoMain: Bool?
    public let associations: [ClientWorktreeAssociation]
    public let risks: [ClientWorktreeRisk]
    public let commitProtection: ClientGitCommitProtectionStatus?
    public let commitMessage: String?
    public let commitStatus: String
    public let mergeStatus: String
    public let convergenceStatus: String?
    public let conflictFiles: [String]
    public let error: String?
}

public struct ClientWorktreeRisk: Decodable, Equatable, Sendable {
    public let worktreeId: String?
    public let code: String
    public let message: String
}

public struct ClientWorktreeProgress: Decodable, Equatable, Sendable {
    public let completed: Int
    public let total: Int
    public let fraction: Double
}

public struct ClientWorktreeConflictResolution: Decodable, Equatable, Sendable {
    public var decisionNotice: ClientUserDecisionNotice?
    public let status: String
    public let worktreeId: String?
    public let workerSessionId: String?
    public let sessionId: String?
    public let roleId: String?
    public let agentName: String?
    public let sessionStatus: String?
    // Legacy transport names remain stable; business code uses Role.
    enum CodingKeys: String, CodingKey {
        case decisionNotice
        case status
        case worktreeId
        case workerSessionId
        case sessionId
        case roleId = "agentId"
        case agentName
        case sessionStatus
    }
}

/// Legacy Jobs can contain numeric process exit codes. Keep that transport
/// variation from making the entire repository or live event unreadable.
public struct ClientWorktreeFailureCode: Decodable, Equatable, Sendable {
    public let value: String
    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if let text = try? container.decode(String.self) {
            value = Int(text).map { "PROCESS_EXIT_\($0)" } ?? text
        } else {
            value = "PROCESS_EXIT_\(try container.decode(Int.self))"
        }
    }
}

public struct ClientWorktreeConflictCleanup: Decodable, Equatable, Sendable {
    public let state: String
    public let operationId: String?
    public let preserved: Bool?
    public let reason: String?

    public var didDelete: Bool {
        state == "completed" && preserved != true && operationId?.isEmpty == false
    }

    public var statusTitle: String {
        if didDelete { return "已合入，冲突处理会话已回收" }
        if preserved == true { return "已合入，冲突处理会话已保留" }
        if let reason, !reason.isEmpty { return "已合入，等待回收。\(reason)" }
        return "已合入，等待回收"
    }
}

public struct ClientWorktreeConflictAutomation: Decodable, Equatable, Sendable {
    public let cleanup: ClientWorktreeConflictCleanup?
    public let status: String
    public let scopeWorktreeIds: [String]
    public let completedWorktreeIds: [String]
    public let workerSessionId: String?
    public let sessionId: String?
    public let sessionName: String?
    public let roleId: String?
    public let agentName: String?
    public let currentWorktreeId: String?
    public let blockedWorktreeId: String?
    public let conflictFiles: [String]
    private let rawFailureCode: ClientWorktreeFailureCode?
    public var failureCode: String? { rawFailureCode?.value }
    public let failureReason: String?
    // Legacy transport names remain stable; business code uses Role.
    enum CodingKeys: String, CodingKey {
        case status
        case cleanup
        case scopeWorktreeIds
        case completedWorktreeIds
        case workerSessionId
        case sessionId
        case sessionName
        case roleId = "agentId"
        case agentName
        case currentWorktreeId
        case blockedWorktreeId
        case conflictFiles
        case rawFailureCode = "failureCode"
        case failureReason
    }
}

public struct ClientWorktreeCommitDecision: Encodable, Equatable, Sendable {
    public let worktreeId: String
    public let decision: String
    public var candidateFingerprint: String?
    public var protectedPathsDigest: String?
    public let neverRemind: Bool
    public init(worktreeId: String, decision: String, neverRemind: Bool,
                candidateFingerprint: String? = nil, protectedPathsDigest: String? = nil) {
        self.worktreeId = worktreeId
        self.decision = decision
        self.neverRemind = neverRemind
        self.candidateFingerprint = candidateFingerprint
        self.protectedPathsDigest = protectedPathsDigest
    }
}

/// Request values deliberately differ from the operation names in a returned plan.
public enum ClientWorktreePlanOperation: String, CaseIterable, Sendable {
    case merge = "batch_merge"
    case synchronize = "one_way_sync"
    case converge
    case integrate
}

public struct ClientWorktreePlanRequest: Encodable, Sendable {
    public let taskScope: TaskHierarchyScope?
    public let syncStrategy: String?
    public let operationType: ClientWorktreePlanOperation
    public let sourceWorktreeIds: [String]
    public let targetWorktreeId: String
    /// Both clients resolve the target first, then the selected sources in branch order.
    @MainActor public static func branchIntegration(target: String, sources: [String],
        resolveWorktree: (String) async throws -> String) async throws -> Self {
        guard !sources.isEmpty else { throw ClientServiceFailure(statusCode: 400, code: "SOURCE_WORKTREE_REQUIRED") }
        guard !sources.contains(target) else { throw ClientServiceFailure(statusCode: 400, code: "SOURCE_EQUALS_TARGET") }
        let destination = try await resolveWorktree(target)
        var ids: [String] = []
        for branch in Set(sources).sorted() {
            try Task.checkCancellation()
            ids.append(try await resolveWorktree(branch))
        }
        return try Self(operation: .integrate, sources: ids, target: destination)
    }

    public static func hierarchy(_ hierarchy: WorktreeHierarchy, action: String, receiptID: String?,
                                 worktreeID: String, children: (String) -> [String]) throws -> Self {
        guard let target = hierarchy.integrationTarget(for: action, worktreeID: worktreeID) else {
            throw ClientServiceFailure(statusCode: 409, code: "WORKTREE_BINDING_CHANGED")
        }
        let own = action == "merge_own_children" || action == "sync_own_children"
        let normalized = action.replacingOccurrences(of: "_own_", with: "_")
        let usesChildren = normalized == "merge_children" || normalized == "sync_children"
        let sync = normalized == "sync_children" || normalized == "sync_main"
        let sources = usesChildren && (own || hierarchy.role != "child")
            ? children(own ? hierarchy.workerSessionId : hierarchy.rootWorkerSessionId) : [worktreeID]
        return try Self(operation: sync ? .synchronize : .merge, sources: sources, target: target,
                        taskScope: hierarchy.scope(action, receiptId: receiptID),
                        syncStrategy: action == "sync_main" ? "merge" : nil)
    }

    public init(operation: ClientWorktreePlanOperation, sources: [String], target: String, taskScope: TaskHierarchyScope? = nil, syncStrategy: String? = nil) throws {
        self.taskScope=taskScope; self.syncStrategy=syncStrategy
        guard !target.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw ClientServiceFailure(statusCode: 400, code: "TARGET_WORKTREE_REQUIRED")
        }
        var seen = Set<String>()
        let ordered = sources.filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && seen.insert($0).inserted }
        guard ordered.contains(where: { $0 != target }) else {
            throw ClientServiceFailure(statusCode: 400, code: "SOURCE_WORKTREE_REQUIRED")
        }
        guard operation == .converge || !ordered.contains(target) else {
            throw ClientServiceFailure(statusCode: 400, code: "SOURCE_EQUALS_TARGET")
        }
        operationType = operation
        sourceWorktreeIds = operation == .converge && !ordered.contains(target) ? [target] + ordered : ordered
        targetWorktreeId = target
    }
}

extension ClientWorktreePlanOperation: Encodable {}

public struct ClientIntegrationBranch: Identifiable, Decodable, Equatable, Sendable {
    public struct MainComparison: Decodable, Equatable, Sendable {
        public let target: String
        public let targetHeadOid: String
        public let ahead: Int
        public let behind: Int
    }

    public var id: String { name }
    public let name: String
    public let headOid: String
    public var worktreeId: String?
    public let worktreePath: String?
    public let upstream: String?
    public let remote: String?
    // These two counts refer only to the upstream tracking ref.
    public let ahead: Int?
    public let behind: Int?
    public let status: String
    public let upstreamGone: Bool
    public let pendingIntegration: Bool
    public let mainComparison: MainComparison?
    private let canDeleteMerged: Bool?

    public var isUnattached: Bool { worktreeId == nil && worktreePath == nil }

    public var isCleanupCandidate: Bool {
        guard isUnattached, canDeleteMerged == true, let comparison = mainComparison else { return false }
        return comparison.target != name && comparison.ahead == 0 && comparison.behind >= 0
            && !comparison.targetHeadOid.isEmpty && !headOid.isEmpty && !pendingIntegration
    }
}

/// Freeze the exact refs displayed in a single review, including the local
/// comparison target. An older server cannot implicitly enable deletion.
public struct ClientBranchCleanupRequest: Encodable, Sendable {
    public struct Tip: Encodable, Equatable, Sendable {
        public let name: String
        public let headOid: String
    }

    public let action = "delete_merged"
    public let target: Tip
    public let branches: [Tip]

    public init?(_ selection: [ClientIntegrationBranch]) {
        guard let comparison = selection.first?.mainComparison,
              Set(selection.map(\.name)).count == selection.count,
              selection.allSatisfy({ $0.isCleanupCandidate && $0.mainComparison?.target == comparison.target
                && $0.mainComparison?.targetHeadOid == comparison.targetHeadOid }) else { return nil }
        target = Tip(name: comparison.target, headOid: comparison.targetHeadOid)
        branches = selection.map { Tip(name: $0.name, headOid: $0.headOid) }
    }
}

public struct ClientBranchCleanupResult: Decodable, Sendable {
    public let deleted: [String]
    public let retainedSettings: [String]
}

public struct ClientBranchComparison: Decodable, Sendable {
    public init(name: String, ahead: Int, behind: Int, isProjectMaintenance: Bool = false) {
        self.name = name
        self.ahead = ahead
        self.behind = behind
        self.isProjectMaintenance = isProjectMaintenance
    }

    public func isMergeSource(for target: String, dirty: Bool, isProjectMaintenance: Bool) -> Bool {
        self.isProjectMaintenance != true && !isProjectMaintenance && name != target && (ahead > 0 || dirty)
    }

    public let name: String
    public let ahead: Int
    public let behind: Int
    public let isProjectMaintenance: Bool?
}

public struct ClientWorktreeDeliveryDiagnosis: Decodable, Equatable, Sendable {
    public let workerSessionId: String
    public let parentWorkerSessionId: String?
    public let worktreeId: String?
    public let taskTitle: String?
    public let sessionId: String?
    public let reason: String
    public let recovery: String?
}

public struct ClientWorktreeCandidateDiff: Decodable, Equatable, Sendable {
    public struct FieldChange: Decodable, Equatable, Sendable {
        public let field: String
    }
    public struct ChangedWorktree: Identifiable, Decodable, Equatable, Sendable {
        public let worktreeId: String
        public let changes: [FieldChange]
        public var id: String { worktreeId }
    }
    public struct Risks: Decodable, Equatable, Sendable {
        public let changed: Bool
        public let before: [ClientWorktreeRisk]
        public let after: [ClientWorktreeRisk]
    }
    public struct MergeOrder: Decodable, Equatable, Sendable {
        public let changed: Bool
        public let before: [String]
        public let after: [String]
    }
    public let addedWorktreeIds: [String]
    public let removedWorktreeIds: [String]
    public let changedWorktrees: [ChangedWorktree]
    public let risks: Risks
    public let mergeOrder: MergeOrder
    public let contextChanges: [FieldChange]?
    public let reason: String?
    public let changed: Bool
    public var isEmpty: Bool { !changed }
}

public struct ClientWorktreeStartRequest: Encodable, Equatable, Sendable {
    public let candidateId: String
    public let candidateFingerprint: String
    public let operationType: String?
    public let sourceWorktreeIds: [String]?
    public let targetWorktreeId: String?
    public let taskScope: TaskHierarchyScope?
    public let syncStrategy: String?
    public let commitProtectionDecisions: [ClientWorktreeCommitDecision]
    public private(set) var idempotencyKey: String

    public init(candidateId: String, candidateFingerprint: String, operationType: String?,
                sourceWorktreeIds: [String]?, targetWorktreeId: String?, taskScope: TaskHierarchyScope?,
                syncStrategy: String?, decisions: [ClientWorktreeCommitDecision], retrying previous: Self? = nil,
                idempotencyKey: String? = nil) {
        self.candidateId = candidateId
        self.candidateFingerprint = candidateFingerprint
        self.operationType = operationType
        self.sourceWorktreeIds = sourceWorktreeIds
        self.targetWorktreeId = targetWorktreeId
        self.taskScope = taskScope
        self.syncStrategy = syncStrategy
        self.commitProtectionDecisions = decisions
        self.idempotencyKey = idempotencyKey ?? previous?.idempotencyKey ?? UUID().uuidString
        // Only an unchanged confirmation may reuse the previous submission.
        if idempotencyKey == nil, let previous, previous != self {
            self.idempotencyKey = UUID().uuidString
        }
    }
}

public struct ClientIntegrationCandidate: Decodable, Identifiable, Equatable, Sendable {
    public let id: String
    public let repositoryId: String
    public let planFingerprint: String
    public let operationType: String?
    public let sourceWorktreeIds: [String]
    public let targetWorktreeId: String?
    public let plan: ClientWorktreePlan
    public let noWorkRequired: Bool
    public func startRequest(decisions: [ClientWorktreeCommitDecision], retrying previous: ClientWorktreeStartRequest? = nil,
                             idempotencyKey: String? = nil) -> ClientWorktreeStartRequest {
        let bound = decisions.map { decision in
            var result = decision
            result.candidateFingerprint = planFingerprint
            result.protectedPathsDigest = plan.items.first { $0.worktreeId == decision.worktreeId }?.commitProtection?.protectedPathsDigest
            return result
        }
        return ClientWorktreeStartRequest(candidateId: id, candidateFingerprint: planFingerprint, operationType: operationType,
            sourceWorktreeIds: sourceWorktreeIds, targetWorktreeId: targetWorktreeId,
            taskScope: plan.taskScope, syncStrategy: plan.syncStrategy, decisions: bound,
            retrying: previous, idempotencyKey: idempotencyKey)
    }
}

public struct ClientWorktreeAPI: Sendable {
    private let transport: BackendTransport
    private let decoder = JSONDecoder()
    public init(transport: BackendTransport) { self.transport = transport }

    public func repository(_ id: String, forceFresh: Bool = false) async throws -> ClientManagedRepositoryDetail {
        try await get(["client", "v1", "worktrees", "repositories", id],
                      query: forceFresh ? [URLQueryItem(name: "forceFresh", value: "true")] : [])
    }

    public func localState(repositoryId: String, worktreeId: String, repair: Bool = false) async throws -> ClientProjectLocalState {
        let path = ["client", "v1", "worktrees", "repositories", repositoryId, "worktrees", worktreeId, "local-state"]
        if repair { return try await post(path, [String: String]()) }
        return try await get(path)
    }

    public func pushStatus(repositoryId: String, worktreeId: String) async throws -> ClientGitHubPushStatus {
        let envelope: PushStatusEnvelope = try await get(["client", "v1", "worktrees", "repositories", repositoryId,
                                                          "worktrees", worktreeId, "github-push-status"])
        return envelope.gitHubPush ?? ClientGitHubPushStatus(available: false, pending: false, dirty: false,
                                                              unpushedCommitCount: 0, branch: nil,
                                                              destinationUrl: nil, error: nil)
    }

    public func developmentService(_ repositoryId: String) async throws -> ClientDevelopmentServiceStatus {
        try await get(["client", "v1", "worktrees", "repositories", repositoryId, "development-service"])
    }

    public func branches(_ repository: String) async throws -> [ClientIntegrationBranch] {
        struct Inventory: Decodable { let branches: [ClientIntegrationBranch] }
        let result: Inventory = try await get(["client", "v1", "worktrees", "repositories", repository, "branches"])
        return result.branches
    }

    public func compareBranches(_ repository: String, target: String) async throws -> [ClientBranchComparison] {
        try await get(["client", "v1", "worktrees", "repositories", repository, "branches"],
                      query: [URLQueryItem(name: "comparisonTarget", value: target)])
    }

    public func checkout(_ branch: String, repository: String) async throws -> String {
        struct Checkout: Decodable { let worktreeId: String }
        let result: Checkout = try await post(["client", "v1", "worktrees", "repositories", repository, "branches"],
                                              ["action": "checkout", "branch": branch])
        return result.worktreeId
    }

    public func deleteMergedBranches(_ request: ClientBranchCleanupRequest, repository: String) async throws -> ClientBranchCleanupResult {
        try await post(["client", "v1", "worktrees", "repositories", repository, "branches"], request)
    }

    public func candidate(repository: String, request: ClientWorktreePlanRequest) async throws -> ClientIntegrationCandidate {
        struct Envelope: Decodable { let candidate: ClientIntegrationCandidate }
        let response: Envelope = try await post(["client", "v1", "worktrees", "repositories", repository, "integration-candidates"], request)
        guard response.candidate.repositoryId == repository else { throw ClientConnectionError.invalidResponse }
        return response.candidate
    }

    public func start(_ candidate: ClientIntegrationCandidate, decisions: [ClientWorktreeCommitDecision],
                      idempotencyKey: String) async throws -> ClientWorktreeJob {
        try await start(repository: candidate.repositoryId,
                        request: candidate.startRequest(decisions: decisions, idempotencyKey: idempotencyKey))
    }

    public func start(repository: String, request: ClientWorktreeStartRequest) async throws -> ClientWorktreeJob {
        let response: JobEnvelope = try await post(["client", "v1", "worktrees", "repositories", repository, "integration-jobs"], request)
        return response.job
    }

    public func preparePlan(repositoryId: String, operationType: ClientWorktreePlanOperation? = nil,
                            sources: [String]? = nil, target: String? = nil, taskScope: TaskHierarchyScope? = nil, syncStrategy: String? = nil) async throws -> ClientWorktreeJob {
        let body = try operationType.map { try ClientWorktreePlanRequest(operation: $0, sources: sources ?? [], target: target ?? "", taskScope:taskScope,syncStrategy:syncStrategy) }
        let envelope: JobEnvelope = try await post(["client", "v1", "worktrees", "repositories", repositoryId,
                                                    "integration-plans"],
                                                    body.map(ClientWorktreePlanBody.explicit) ?? .automatic)
        return envelope.job
    }

    public func job(_ id: String) async throws -> ClientWorktreeJob {
        let envelope: JobEnvelope = try await get(["client", "v1", "worktrees", "jobs", id])
        return envelope.job
    }

    public func confirm(job: ClientWorktreeJob, decisions: [ClientWorktreeCommitDecision]) async throws -> ClientWorktreeJob {
        struct Body: Encodable { let confirmed: Bool; let planFingerprint: String; let commitProtectionDecisions: [ClientWorktreeCommitDecision] }
        return try await jobAction(job.id, "confirm", Body(confirmed: true, planFingerprint: job.planFingerprint,
                                                            commitProtectionDecisions: decisions))
    }

    public func cancel(jobId: String, replan: Bool = false) async throws -> ClientWorktreeJob {
        struct Body: Encodable { let replan: Bool }
        return try await jobAction(jobId, "cancel", Body(replan: replan))
    }

    public func prepareCommitPolicy(jobId: String) async throws -> ClientWorktreeJob {
        try await jobAction(jobId, "commit-policy-prepare", EmptyBody())
    }

    public func prepareRollback(jobId: String) async throws -> ClientWorktreeRollbackEnvelope {
        try await post(["client", "v1", "worktrees", "jobs", jobId, "actions", "cancel-preview"], EmptyBody())
    }

    public func resumeRollbackReview(jobId: String) async throws -> ClientWorktreeJob {
        try await jobAction(jobId, "resume", EmptyBody())
    }

    public func rollback(jobId: String, reviewId: String, discardChanges: Bool,
                          includeAdditionalCommits: Bool) async throws -> ClientWorktreeJob {
        struct Body: Encodable {
            let confirmed = true
            let reviewId: String
            let discardChanges: Bool
            let includeAdditionalCommits: Bool
        }
        return try await jobAction(jobId, "rollback", Body(reviewId: reviewId, discardChanges: discardChanges,
            includeAdditionalCommits: includeAdditionalCommits))
    }

    public func resolveCommitPolicy(jobId: String, blocker: ClientWorktreeCommitPolicyBlocker,
                                    decisions: [ClientWorktreeMarkdownDecision]) async throws -> ClientWorktreeJob {
        struct Body: Encodable { let blockerId: String; let version: Int; let decisions: [ClientWorktreeMarkdownDecision] }
        return try await jobAction(jobId, "commit-policy-decisions",
            Body(blockerId: blocker.id, version: blocker.version, decisions: decisions))
    }

    public func resolveCommitPolicyResidue(jobId: String,
                                           decisions: [ClientWorktreeMarkdownDecision]) async throws -> ClientWorktreeJob {
        struct Body: Encodable { let decisions: [ClientWorktreeMarkdownDecision] }
        return try await jobAction(jobId, "commit-policy-residue", Body(decisions: decisions))
    }

    public func deletionNotification(operationId: String) async throws -> OperationJobSnapshot {
        struct Envelope: Decodable { let notification: OperationJobSnapshot }
        let response: Envelope = try await get(["client", "v1", "worker-session-deletion-operations", operationId])
        return response.notification
    }

    public func retry(jobId: String) async throws -> ClientWorktreeJob {
        try await jobAction(jobId, "retry", EmptyBody())
    }

    public func resolveConflict(jobId: String) async throws -> ClientWorktreeJob {
        try await jobAction(jobId, "resolve-conflict", EmptyBody())
    }

    public func delete(repositoryId: String, worktreeId: String, registrationOnly: Bool = false) async throws {
        struct Body: Encodable { let action: String }
        let _: EmptyResponse = try await post(["client", "v1", "worktrees", "repositories", repositoryId,
                                               "worktrees", worktreeId, "delete"], Body(action: registrationOnly ? "remove_stale_registration" : "remove_worktree"))
    }

    public func workspaceAction(repositoryId: String, worktreeId: String, action: String,
                                commitMessage: String? = nil, privateFilesDecision: String? = nil,
                                neverRemindPrivateFiles: Bool = false, synchronizeSource: Bool? = nil, expectedBranchName: String? = nil) async throws {
        struct Body: Encodable {
            let commitMessage: String?; let privateFilesDecision: String?
            let expectedBranchName: String?
            let neverRemindPrivateFiles: Bool; let synchronizeSource: Bool?
        }
        let _: EmptyResponse = try await post(["client", "v1", "worktrees", "repositories", repositoryId,
                                               "workspaces", worktreeId, "actions", action],
                                              Body(commitMessage: commitMessage,
                                                   privateFilesDecision: privateFilesDecision,
                                                   expectedBranchName: expectedBranchName,
                                                   neverRemindPrivateFiles: neverRemindPrivateFiles,
                                                   synchronizeSource: synchronizeSource))
    }

    public func recoverGitOperation(repositoryId: String, worktree: ClientManagedWorktree,
                                    action: String) async throws {
        struct Body: Encodable { let action: String; let expectedOperation: String?; let expectedHead: String? }
        let _: EmptyResponse = try await post(["client", "v1", "worktrees", "repositories", repositoryId,
            "workspaces", worktree.worktreeId, "actions", "git-operation"],
            Body(action: action, expectedOperation: worktree.operationState, expectedHead: worktree.headOid))
    }

    public func push(repositoryId: String, worktreeId: String) async throws -> ClientGitHubPushResult {
        let envelope: ResultEnvelope<ClientGitHubPushResult> = try await actionResult(
            repositoryId: repositoryId, worktreeId: worktreeId, action: "push", body: EmptyBody())
        guard envelope.result.pushed else { throw ClientConnectionError.invalidResponse }
        return envelope.result
    }

    public func commitPreparation(repositoryId: String, worktreeId: String) async throws -> ClientGitCommitProtectionStatus {
        let envelope: ResultEnvelope<ClientGitCommitProtectionStatus> = try await actionResult(
            repositoryId: repositoryId, worktreeId: worktreeId, action: "commit-prepare", body: EmptyBody())
        return envelope.result
    }

    public func commitMessage(repositoryId: String, worktreeId: String) async throws -> String {
        let envelope: ResultEnvelope<CommitMessageResult> = try await actionResult(
            repositoryId: repositoryId, worktreeId: worktreeId, action: "commit-message", body: EmptyBody())
        return envelope.result.commitMessage
    }

    public func developmentServiceAction(repositoryId: String, action: String, profileId: String? = nil) async throws {
        struct Body: Encodable { let profileId: String? }
        let _: EmptyResponse = try await post(["client", "v1", "worktrees", "repositories", repositoryId,
                                               "development-service", "actions", action], Body(profileId: profileId))
    }

    private func jobAction<B: Encodable>(_ id: String, _ action: String, _ body: B) async throws -> ClientWorktreeJob {
        let envelope: JobEnvelope = try await post(["client", "v1", "worktrees", "jobs", id, "actions", action], body)
        return envelope.job
    }

    private func actionResult<R: Decodable, B: Encodable>(repositoryId: String, worktreeId: String,
                                                           action: String, body: B) async throws -> ResultEnvelope<R> {
        try await post(["client", "v1", "worktrees", "repositories", repositoryId,
                        "workspaces", worktreeId, "actions", action], body)
    }

    private func get<R: Decodable>(_ path: [String], query: [URLQueryItem] = []) async throws -> R {
        let (data, _) = try await transport.data(for: transport.endpoint.request(path: path, query: query))
        return try decoder.decode(R.self, from: data)
    }

    private func post<R: Decodable, B: Encodable>(_ path: [String], _ body: B) async throws -> R {
        var request = try transport.endpoint.request(path: path)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(body)
        let (data, _) = try await transport.data(for: request)
        return try decoder.decode(R.self, from: data)
    }
}

private struct EmptyBody: Encodable {}
public enum ClientWorktreePlanBody: Encodable, Sendable {
    case automatic, explicit(ClientWorktreePlanRequest)
    public func encode(to encoder: Encoder) throws {
        switch self {
        case .automatic: try EmptyBody().encode(to: encoder)
        case .explicit(let request): try request.encode(to: encoder)
        }
    }
}
private struct EmptyResponse: Decodable {}
private struct JobEnvelope: Decodable { let job: ClientWorktreeJob }
private struct ResultEnvelope<Result: Decodable>: Decodable { let result: Result }
private struct CommitMessageResult: Decodable { let commitMessage: String }
private struct PushStatusEnvelope: Decodable { let gitHubPush: ClientGitHubPushStatus? }

extension ClientManagedRepositoryDetail {
    private enum CodingKeys: String, CodingKey {
        case repository, inventory, latestJob
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        repository = try values.decode(ClientManagedRepository.self, forKey: .repository)
        inventory = try values.decode(ClientManagedGitRepository.self, forKey: .inventory)
        latestJob = try values.decodeIfPresent(ClientWorktreeJob.self, forKey: .latestJob)
    }
}

extension ClientDevelopmentServiceStatus {
    private enum CodingKeys: String, CodingKey {
        case repositoryId, toolset, service
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        repositoryId = try values.decode(String.self, forKey: .repositoryId)
        toolset = try values.decode(ClientRepositoryToolsetStatus.self, forKey: .toolset)
        service = try values.decode(ClientRepositoryServiceStatus.self, forKey: .service)
    }
}
