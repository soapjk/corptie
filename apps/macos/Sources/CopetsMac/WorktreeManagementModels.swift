import CorptieClientCore
import Foundation

struct ManagedRepository: Identifiable, Decodable, Equatable, Sendable {
    let id: String
    let path: String
    let name: String
    let discoveredAt: String
    let lastValidatedAt: String
    let mainPath: String?
    let availability: String
    let worktreeCount: Int
    var worktreeEntries: [ManagedWorktreeEntry]? = nil
}

struct ManagedWorktreeEntry: Identifiable, Decodable, Equatable, Sendable {
    let worktreeId: String
    let path: String
    let branchName: String?
    var id: String { worktreeId }
}

struct ManagedRepositoryListEnvelope: Decodable, Sendable {
    let repositories: [ManagedRepository]
}

struct ManagedRepositoryDetail: Decodable, Sendable {
    let repository: ManagedRepository
    var inventory: ManagedGitRepository
    let latestJob: WorktreeIntegrationJob?

    private enum CodingKeys: String, CodingKey {
        case repository, inventory, latestJob
    }

}

extension ManagedRepositoryDetail {
    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        repository = try values.decode(ManagedRepository.self, forKey: .repository)
        inventory = try values.decode(ManagedGitRepository.self, forKey: .inventory)
        latestJob = try values.decodeIfPresent(WorktreeIntegrationJob.self, forKey: .latestJob)
    }
}

struct ManagedWorktreeGitHubPushEnvelope: Decodable, Sendable {
    let repositoryId: String
    let worktreeId: String
    let gitHubPush: GitHubPushStatus?
}

struct RepositoryDevelopmentServiceStatus: Decodable, Equatable, Sendable {
    let repositoryId: String
    let toolset: RepositoryToolsetStatus
    let service: RepositoryServiceStatus

    private enum CodingKeys: String, CodingKey {
        case repositoryId, toolset, service
    }

}

extension RepositoryDevelopmentServiceStatus {
    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        repositoryId = try values.decode(String.self, forKey: .repositoryId)
        toolset = try values.decode(RepositoryToolsetStatus.self, forKey: .toolset)
        service = try values.decode(RepositoryServiceStatus.self, forKey: .service)
    }
}

enum WorktreeListLoadState: Equatable {
    case idle
    case loading
    case loaded
    case failed(String)
}

enum WorktreeJobPollingPolicy {
    static let maximumUnchangedPolls = 720

    static func delaySeconds(afterUnchangedPolls count: Int) -> Double {
        min(5.0, 1.0 + Double(max(0, count)) * 0.25)
    }
}

struct WorktreeLoadMetrics: Equatable, Sendable {
    let repositoryId: String
    let repositoryListMilliseconds: Int
    let detailMilliseconds: Int
    let serviceMilliseconds: Int
    let listAvailableMilliseconds: Int
    let cacheHit: Bool
}

struct ManagedLocalBranch: Identifiable, Decodable, Equatable, Sendable {
    var id: String { name }
    let name: String
    let headOid: String
    let worktreePath: String?
    var worktreeId: String? = nil
    let upstream: String?
    let remote: String?
    let ahead: Int?
    let behind: Int?
    let status: String
    let upstreamGone: Bool
    let pendingIntegration: Bool
}

struct ManagedBranchInventory: Decodable, Sendable {
    let branches: [ManagedLocalBranch]
    let remoteBranches: [String]
    let remotes: [String]
    let lastFetchAt: String?
}

struct ManagedGitRepository: Decodable, Sendable {
    var taskHierarchyCapabilities: TaskHierarchyCapabilities? = nil
    let repositoryId: String
    let inventoryVersion: String
    let mainWorktreeId: String
    let mainPath: String
    let mainBranch: String?
    // An initialized Git repository has no HEAD commit until its first commit.
    let mainHeadOid: String?
    let pendingWorktreeCount: Int
    var worktrees: [ManagedWorktree]
    var branches: [ManagedLocalBranch]? = nil
    var remoteBranches: [String]? = nil
    var remotes: [String]? = nil
    var lastFetchAt: String? = nil
    var branchInventoryError: String? = nil

    mutating func applyBranchInventory(_ inventory: ManagedBranchInventory) {
        let checkedOut = Dictionary(grouping: worktrees.filter { !$0.isDetached }, by: \.branchName)
        branches = inventory.branches.map { branch in
            var branch = branch
            if let path = branch.worktreePath {
                branch.worktreeId = checkedOut[branch.name]?.first { $0.path == path }?.worktreeId
                    ?? checkedOut[branch.name]?.first?.worktreeId
            }
            return branch
        }
        remoteBranches = inventory.remoteBranches
        remotes = inventory.remotes
        lastFetchAt = inventory.lastFetchAt
    }
}

struct ManagedWorktree: Identifiable, Decodable, Equatable, Sendable {
    var hierarchy: WorktreeHierarchy? = nil
    var id: String { worktreeId }
    let worktreeId: String
    let path: String
    let isMain: Bool
    var isProjectMaintenance: Bool? = nil
    var isMaintenanceRoot: Bool { isMain || isProjectMaintenance == true }
    let availability: String
    let headOid: String?
    let branchName: String?
    let isDetached: Bool
    let isLocked: Bool
    let lockReason: String?
    let isPrunable: Bool?
    let pruneReason: String?
    let state: String
    let dirty: Bool?
    let statusSummary: String?
    let diffStat: String?
    let changedFiles: [String]
    let operationState: String?
    let conflictFiles: [String]
    let mergedIntoMain: Bool?
    let synchronizedWithMain: Bool?
    let aheadOfMain: Int?
    let behindMain: Int?
    let pendingIntegration: Bool
    let associations: [ManagedWorktreeAssociation]
    let deletionBlocker: ManagedWorktreeDeletionBlocker?
    var cleanupAction: ClientWorktreeCleanupAction? = nil
    var isStaleRegistration: Bool { cleanupAction?.kind == "remove_stale_registration" }
    var gitHubPush: GitHubPushStatus? = nil
}

enum ManagedWorktreeGitHubPushPolicy {
    static func canPush(_ worktree: ManagedWorktree) -> Bool {
        worktree.availability == "available"
            && worktree.gitHubPush?.available == true
            && worktree.gitHubPush?.pending == true
    }

    @MainActor
    static func explanation(for worktree: ManagedWorktree) -> String {
        guard worktree.availability == "available" else {
            return L10n("This Worktree is unavailable and cannot be pushed.")
        }
        guard let push = worktree.gitHubPush else {
            return L10n("Corptie could not inspect the GitHub push configuration for this Worktree.")
        }
        if !push.available {
            return push.error ?? L10n("This Worktree cannot be pushed to GitHub.")
        }
        if !push.pending {
            return L10n("This branch is already up to date with GitHub and has the correct upstream branch.")
        }
        if push.dirty {
            return L10n("Push committed branch changes to GitHub. Uncommitted files are not included.")
        }
        return L10n("Push this local branch to the configured GitHub repository and set its upstream branch if needed.")
    }
}

struct ManagedWorktreeDeletionBlocker: Decodable, Equatable, Sendable {
    let code: String
    let reason: String
}

enum ManagedWorktreeDeletionPolicy {
    static func blocker(for worktree: ManagedWorktree) -> ManagedWorktreeDeletionBlocker? {
        if worktree.hierarchy != nil {
            return .init(code:"TASK_HIERARCHY_DEPENDENCY",reason:"This Worktree belongs to a parent-child integration group and cannot be removed through standalone cleanup.")
        }
        if let deletionBlocker = worktree.deletionBlocker { return deletionBlocker }
        if worktree.isProjectMaintenance == true {
            return .init(code: "PROJECT_MAINTENANCE_WORKTREE", reason: "项目维护工作树不能删除。")
        }
        if worktree.isMain { return .init(code: "MAIN_WORKTREE", reason: "The main Worktree cannot be deleted.") }
        if worktree.isStaleRegistration, worktree.cleanupAction?.available == true { return nil }
        if worktree.availability != "available" { return .init(code: "WORKTREE_UNAVAILABLE", reason: "This Worktree is unavailable and cannot be removed safely.") }
        if worktree.isLocked { return .init(code: "WORKTREE_LOCKED", reason: worktree.lockReason ?? "This Worktree is locked by another operation.") }
        if worktree.isPrunable == true { return .init(code: "WORKTREE_PRUNABLE", reason: worktree.pruneReason ?? "This Worktree has invalid or prunable Git metadata.") }
        if let operation = worktree.operationState { return .init(code: "GIT_OPERATION_IN_PROGRESS", reason: "A \(operation) operation is in progress in this Worktree.") }
        if !worktree.conflictFiles.isEmpty { return .init(code: "UNRESOLVED_CONFLICTS", reason: "This Worktree contains unresolved conflicts.") }
        if worktree.dirty != false {
            return .init(
                code: "UNCOMMITTED_CHANGES",
                reason: worktree.dirty == true
                    ? "This Worktree has uncommitted changes. Commit or discard them before deleting it."
                    : "Corptie could not verify that this Worktree has no uncommitted changes."
            )
        }
        if worktree.mergedIntoMain != true { return .init(code: "NOT_MERGED_INTO_MAIN", reason: "This Worktree has commits that are not merged into main.") }
        if worktree.isDetached || worktree.branchName == nil { return .init(code: "WORKTREE_BRANCH_AMBIGUOUS", reason: "The branch for this Worktree cannot be determined safely.") }
        let taskAssociations = worktree.associations.filter { $0.taskId != nil }
        if !taskAssociations.isEmpty {
            let labels = associationLabels(taskAssociations, title: \ManagedWorktreeAssociation.taskTitle, id: \ManagedWorktreeAssociation.taskId)
            return .init(
                code: "TASK_ASSOCIATED",
                reason: "This Worktree is still associated with CorptieTask\(labels.count == 1 ? "" : "s") \(labels.joined(separator: ", ")). Complete or move \(labels.count == 1 ? "it" : "them") before deleting the Worktree."
            )
        }
        if !worktree.associations.isEmpty {
            let labels = associationLabels(worktree.associations, title: \ManagedWorktreeAssociation.title, id: \ManagedWorktreeAssociation.sessionId)
            return .init(
                code: "WORKTREE_IN_USE",
                reason: "This Worktree is still used by Session\(labels.count == 1 ? "" : "s") \(labels.joined(separator: ", ")). Switch or remove \(labels.count == 1 ? "it" : "them") before deleting the Worktree."
            )
        }
        return nil
    }

    static func eligibleWorktrees(from worktrees: [ManagedWorktree]) -> [ManagedWorktree] {
        worktrees.filter { !$0.isStaleRegistration && blocker(for: $0) == nil }
    }

    private static func associationLabels(
        _ associations: [ManagedWorktreeAssociation],
        title: KeyPath<ManagedWorktreeAssociation, String?>,
        id: KeyPath<ManagedWorktreeAssociation, String?>
    ) -> [String] {
        Array(Set(associations.map { association in
            let associationId = association[keyPath: id] ?? association.logicalSessionId
            if let title = association[keyPath: title] {
                return "“\(title)” (\(associationId))"
            }
            return associationId
        })).sorted()
    }
}

struct WorktreeDeletionResultEnvelope: Decodable, Sendable {
    let result: WorktreeDeletionResult
}

struct WorktreeCleanupResultEnvelope: Decodable, Sendable {
    let result: WorktreeCleanupResult
}

struct WorktreeDeletionResult: Decodable, Equatable, Sendable, Identifiable {
    var id: String { worktreeId }
    let worktreeId: String
    let branchName: String?
    let path: String
    let status: String
    let code: String?
    let reason: String?
}

struct WorktreeCleanupCounts: Decodable, Equatable, Sendable {
    let removed: Int
    let skipped: Int
    let failed: Int
}

struct WorktreeCleanupResult: Decodable, Equatable, Sendable, Identifiable {
    var id: String { "\(counts.removed):\(counts.skipped):\(counts.failed):\(removed.map(\.worktreeId).joined(separator: ","))" }
    let removed: [WorktreeDeletionResult]
    let skipped: [WorktreeDeletionResult]
    let failed: [WorktreeDeletionResult]
    let counts: WorktreeCleanupCounts
}

struct WorktreeCleanupProgress: Equatable, Sendable {
    let total: Int
    let currentIndex: Int
    let completed: Int
    let branchName: String
    let path: String
    let command: String

    var fraction: Double {
        guard total > 0 else { return 0 }
        return Double(completed) / Double(total)
    }

    static func deleting(
        _ worktree: ManagedWorktree,
        mainPath: String,
        currentIndex: Int,
        total: Int
    ) -> WorktreeCleanupProgress {
        let remove = "git -C \(shellQuote(mainPath)) worktree remove \(shellQuote(worktree.path))"
        let deleteBranch = worktree.branchName.map {
            "git -C \(shellQuote(mainPath)) branch -d \(shellQuote($0))"
        }
        return WorktreeCleanupProgress(
            total: total,
            currentIndex: currentIndex,
            completed: max(0, currentIndex - 1),
            branchName: worktree.branchName ?? worktree.path,
            path: worktree.path,
            command: [remove, deleteBranch].compactMap { $0 }.joined(separator: " && ")
        )
    }

    private static func shellQuote(_ value: String) -> String {
        "'\(value.replacingOccurrences(of: "'", with: "'\\''"))'"
    }
}

struct ManagedWorktreeAssociation: Decodable, Equatable, Sendable {
    let logicalSessionId: String
    let sessionId: String?
    let title: String?
    let active: Bool
    let taskId: String?
    let taskTitle: String?
}

struct WorktreeIntegrationJobEnvelope: Decodable, Sendable {
    let job: WorktreeIntegrationJob
}

struct WorktreeIntegrationCandidateEnvelope: Decodable, Sendable {
    let candidate: WorktreeIntegrationCandidate

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        if container.contains(.candidate) {
            candidate = try container.decode(WorktreeIntegrationCandidate.self, forKey: .candidate)
        } else {
            candidate = try WorktreeIntegrationCandidate(from: decoder)
        }
    }

    private enum CodingKeys: String, CodingKey { case candidate }
}

struct WorktreeIntegrationCandidate: Identifiable, Decodable, Equatable, Sendable {
    let id: String
    let repositoryId: String
    let planFingerprint: String
    let fingerprint: String
    let fingerprintVersion: Int?
    let operationType: String?
    let sourceWorktreeIds: [String]?
    let targetWorktreeId: String?
    let generatedAt: String
    let expiresAt: String
    let ttlMs: Int
    let plan: WorktreeIntegrationPlan
    let progress: WorktreeIntegrationProgress
    let noWorkRequired: Bool
    var notices: [WorktreeDeliveryNotice]? = nil

    var reviewIdentity: String { "\(id):\(planFingerprint)" }
}

struct WorktreeDeliveryNotice: Decodable, Equatable, Sendable, Identifiable {
    let taskId: String
    let taskTitle: String?
    let reason: String
    var id: String { taskId }
}

struct WorktreeDeliveryDiagnosis: Decodable, Equatable, Sendable {
    let taskId: String
    let parentTaskId: String?
    let worktreeId: String?
    let taskTitle: String?
    let sessionId: String?
    let reason: String
    let recovery: String?
}

struct WorktreeIntegrationCandidateReviewState: Equatable, Sendable {
    let candidate: WorktreeIntegrationCandidate?
    let refreshDiff: WorktreeIntegrationCandidateDiff?
    let preparationError: String?
    let wasRefreshed: Bool
    var diagnosis: WorktreeDeliveryDiagnosis? = nil

    static let empty = WorktreeIntegrationCandidateReviewState(
        candidate: nil,
        refreshDiff: nil,
        preparationError: nil,
        wasRefreshed: false
    )
}

struct WorktreeIntegrationCandidateDiff: Decodable, Equatable, Sendable {
    let addedWorktreeIds: [String]
    let removedWorktreeIds: [String]
    let changedWorktrees: [WorktreeIntegrationCandidateChangedWorktree]
    let risks: WorktreeIntegrationCandidateRiskDiff
    let mergeOrder: WorktreeIntegrationCandidateMergeOrderDiff
    let contextChanges: [WorktreeIntegrationCandidateFieldChange]?
    let reason: String?
    let changed: Bool

    var isEmpty: Bool { !changed }
}

struct WorktreeIntegrationCandidateChangedWorktree: Identifiable, Decodable, Equatable, Sendable {
    let worktreeId: String
    let changes: [WorktreeIntegrationCandidateFieldChange]

    var id: String { worktreeId }
}

struct WorktreeIntegrationCandidateFieldChange: Decodable, Equatable, Sendable {
    let field: String

    private enum CodingKeys: String, CodingKey { case field }
}

struct WorktreeIntegrationCandidateRiskDiff: Decodable, Equatable, Sendable {
    let changed: Bool
    let before: [WorktreeIntegrationRisk]
    let after: [WorktreeIntegrationRisk]
}

struct WorktreeIntegrationCandidateMergeOrderDiff: Decodable, Equatable, Sendable {
    let changed: Bool
    let before: [String]
    let after: [String]
}

struct WorktreeIntegrationStartRequest: Sendable {
    var taskScope: TaskHierarchyScope? = nil
    var syncStrategy: String? = nil
    let candidateId: String
    let candidateFingerprint: String
    let operationType: String?
    let sourceWorktreeIds: [String]?
    let targetWorktreeId: String?
    let idempotencyKey: String
    let commitProtectionDecisions: [WorktreeCommitProtectionDecision]

    var payloadIdentity: String {
        let data = try? JSONSerialization.data(withJSONObject: payloadBody, options: [.sortedKeys])
        return data.map { String(decoding: $0, as: UTF8.self) } ?? candidateId
    }

    var body: [String: Any] {
        var body = payloadBody
        body["idempotencyKey"] = idempotencyKey
        return body
    }

    private var payloadBody: [String: Any] {
        var body: [String: Any] = [
            "candidateId": candidateId,
            "candidateFingerprint": candidateFingerprint,
            "commitProtectionDecisions": commitProtectionDecisions
                .sorted { $0.worktreeId < $1.worktreeId }
                .map(\.body)
        ]
        if let operationType { body["operationType"] = operationType }
        if let sourceWorktreeIds { body["sourceWorktreeIds"] = sourceWorktreeIds }
        if let targetWorktreeId { body["targetWorktreeId"] = targetWorktreeId }
        if let taskScope, let data=try? JSONEncoder().encode(taskScope), let object=try? JSONSerialization.jsonObject(with:data) { body["taskScope"]=object }
        if let syncStrategy { body["syncStrategy"]=syncStrategy }
        return body
    }
}

struct WorktreeIntegrationStartEnvelope: Decodable, Sendable {
    let job: WorktreeIntegrationJob
}

struct WorktreeGitOperationResultEnvelope: Decodable, Sendable {
    let result: WorktreeGitOperationResult
}

struct WorktreeGitOperationResult: Decodable, Sendable {
    let action: String
    let operation: String
    let headBefore: String
    let headAfter: String
    let remainingOperation: String?
}

struct WorktreeIntegrationJob: Identifiable, Decodable, Equatable, Sendable {
    var graphExecution: WorktreeIntegrationGraphExecution? = nil
    let notification: OperationJobSnapshot?
    let id: String
    let repositoryId: String
    let status: String
    let phase: String
    let planFingerprint: String
    let error: String?
    let createdAt: String
    let updatedAt: String
    let confirmedAt: String?
    let completedAt: String?
    let plan: WorktreeIntegrationPlan
    let currentWorktreeId: String?
    let progress: WorktreeIntegrationProgress
    let audit: [WorktreeIntegrationAuditEvent]
    let conflictResolution: WorktreeConflictResolution?
    let conflictAutomation: WorktreeConflictAutomation?
    let commitProtectionDecisions: [String: WorktreePersistedCommitProtectionDecision]?
    let commitPolicyBlocker: WorktreeCommitPolicyBlocker?
    let commitPolicyResidue: WorktreeCommitPolicyResidue?
    let stagedTreeBlocker: WorktreeStagedTreeBlocker?
    let integrationPostconditionBlocker: WorktreeIntegrationPostconditionBlocker?
    let availableActions: [String]?
    var diagnosticText: String? = nil
    var errorSummary: String? = nil
    var completionEvidence: ClientWorktreeCompletionEvidence? = nil
    let recovery: WorktreeIntegrationRecovery?

    func supports(_ action: String) -> Bool {
        availableActions?.contains(action) == true
    }

    var currentConflictResolution: WorktreeConflictResolution? {
        guard let currentWorktreeId,
              conflictResolution?.worktreeId == currentWorktreeId else { return nil }
        return conflictResolution
    }

    func pendingConflictDecision(for sessionId: String) -> ClientUserDecisionNotice? {
        guard status == "paused", phase == "conflict_waiting_for_user",
              let resolution = currentConflictResolution,
              resolution.sessionId == sessionId,
              let notice = resolution.decisionNotice, notice.sessionId == sessionId,
              notice.resolved != true, let messageId = notice.messageId, !messageId.isEmpty,
              messageId != notice.id else { return nil }
        return notice
    }

    var isActive: Bool { ["queued", "running", "cancellation_requested", "replanning"].contains(status) }
    var isStartingConflictAgent: Bool {
        status == "paused"
            && conflictAutomation?.status == "running"
            && currentConflictResolution == nil
            && hasMergeConflict
    }
    var shouldPoll: Bool {
        if ["completed", "canceled"].contains(status) { return false }
        return isActive || isStartingConflictAgent || currentConflictResolution?.status == "running"
    }
    var requiresPlanRegeneration: Bool {
        if supports("repreflight") { return true }
        let code = audit.last(where: { $0.code != nil })?.code
        return WorktreeIntegrationRecoveryPolicy.requiresRepreflight(status: status, phase: phase, auditCode: code)
    }
    var canCancel: Bool {
        supports("cancel")
    }
    var hasMergeConflict: Bool {
        status == "paused" && plan.operationType != "sync"
            && plan.items.contains { $0.worktreeId == currentWorktreeId && $0.mergeStatus == "conflict" }
    }
    var isWaitingForCommitPolicyDecision: Bool {
        status == "paused" && phase == "awaiting_commit_policy_resolution" && commitPolicyBlocker != nil
    }
    var hasLegacyCommitPolicyFailure: Bool {
        status == "paused"
            && commitPolicyBlocker == nil
            && error?.contains("GIT_ARTIFACT_POLICY_REJECTED") == true
            && error?.contains("GIT_MARKDOWN_PROMOTION_REQUIRED") == true
    }
    var canHandleCommitPolicy: Bool {
        isWaitingForCommitPolicyDecision || hasLegacyCommitPolicyFailure
    }
    var canResolveCommitPolicyResidue: Bool {
        status == "paused"
            && commitPolicyResidue != nil
            && supports("resolve_commit_policy_residue")
    }
}

struct WorktreeStagedTreeBlocker: Decodable, Equatable, Sendable {
    let worktreeId: String?
    let branchName: String?
    let violations: [WorktreeStagedTreeViolation]
}

struct WorktreeIntegrationPostconditionBlocker: Decodable, Equatable, Sendable {
    let worktreeId: String?
    let branchName: String?
    let changedFiles: [String]
    let statusSummary: String
}

struct WorktreeStagedTreeViolation: Identifiable, Decodable, Equatable, Sendable {
    var id: String { "\(code):\(path)" }
    let code: String
    let path: String
    let mode: String?
    let target: String?
}

struct WorktreeIntegrationRecovery: Decodable, Equatable, Sendable {
    let kind: String?
    let message: String
}

struct WorktreeCommitPolicyBlocker: Identifiable, Decodable, Equatable, Sendable {
    let id: String
    let version: Int
    let worktreeId: String
    let branchName: String?
    let checkedAt: String
    let files: [WorktreeCommitPolicyFile]
    var artifactOwners: [WorktreeCommitArtifactOwner]? = nil
}

struct WorktreeCommitArtifactOwner: Identifiable, Decodable, Equatable, Sendable {
    let projectId: String
    let title: String
    var id: String { projectId }

    private enum CodingKeys: String, CodingKey {
        case projectId, title
    }

}

extension WorktreeCommitArtifactOwner {
    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        projectId = try values.decode(String.self, forKey: .projectId)
        title = try values.decode(String.self, forKey: .title)
    }
}

struct WorktreeCommitPolicyFile: Identifiable, Decodable, Equatable, Sendable {
    var id: String { path }
    let path: String
    let contentHash: String
    let byteLength: Int
    let code: String
    let supportedActions: [String]
    let appliedAction: String?
    let artifactId: String?
}

struct WorktreeCommitPolicyResidue: Identifiable, Decodable, Equatable, Sendable {
    let id: String
    let worktreeId: String
    let branchName: String?
    let paths: [String]
    let supportedActions: [String]
}

enum WorktreeCommitPolicyResidueAction: String, CaseIterable, Identifiable, Sendable {
    case keepIgnore = "keep_ignore"
    case track

    var id: String { rawValue }

    @MainActor var title: String {
        switch self {
        case .keepIgnore: L10n("Keep Ignored")
        case .track: L10n("Allow Git Tracking Current Version")
        }
    }
}

enum WorktreeCommitPolicyAction: String, CaseIterable, Identifiable, Sendable {
    case ignore
    case delete
    case artifact
    case track

    var id: String { rawValue }

    @MainActor var title: String {
        switch self {
        case .ignore: L10n("Add to Ignore")
        case .delete: L10n("Delete File")
        case .artifact: L10n("Convert to Artifact")
        case .track: L10n("Allow Git Tracking Current Version")
        }
    }
}

struct WorktreeConflictAutomation: Decodable, Equatable, Sendable {
    let status: String
    let scopeWorktreeIds: [String]
    let completedWorktreeIds: [String]
    let taskId: String?
    let sessionId: String?
    let sessionName: String?
    let roleId: String?
    let agentName: String?
    let workspaceId: String?
    let workspacePath: String?
    let currentWorktreeId: String?
    let blockedWorktreeId: String?
    let conflictFiles: [String]
    private let rawFailureCode: ClientWorktreeFailureCode?
    var failureCode: String? { rawFailureCode?.value }
    let failureReason: String?
    let startedAt: String?
    let completedAt: String?
    // Legacy transport names remain stable; business code uses Role.
    enum CodingKeys: String, CodingKey {
        case status
        case scopeWorktreeIds
        case completedWorktreeIds
        case taskId
        case sessionId
        case sessionName
        case roleId = "agentId"
        case agentName
        case workspaceId
        case workspacePath
        case currentWorktreeId
        case blockedWorktreeId
        case conflictFiles
        case rawFailureCode = "failureCode"
        case failureReason
        case startedAt
        case completedAt
    }
}

enum WorktreeIntegrationRecoveryPolicy {
    private static let stateDriftCodes: Set<String> = [
        "PLAN_STALE", "MAIN_HEAD_CHANGED", "MAIN_DIRTY",
        "WORKTREE_HEAD_CHANGED", "WORKTREE_CHANGES_CHANGED", "UNRELATED_MERGE_IN_PROGRESS"
    ]

    static func requiresRepreflight(status: String, phase: String, auditCode: String?) -> Bool {
        phase == "plan_stale" || (status == "paused" && auditCode.map(stateDriftCodes.contains) == true)
    }
}

struct WorktreeConflictResolution: Decodable, Equatable, Sendable {
    var decisionNotice: ClientUserDecisionNotice?
    let status: String
    let worktreeId: String?
    let conflictKey: String?
    let workspace: WorktreeConflictResolutionWorkspace
    let taskId: String?
    let sessionId: String?
    let roleId: String?
    let agentName: String?
    let sessionStatus: String?
    // Legacy transport names remain stable; business code uses Role.
    enum CodingKeys: String, CodingKey {
        case status
        case worktreeId
        case conflictKey
        case decisionNotice
        case workspace
        case taskId
        case sessionId
        case roleId = "agentId"
        case agentName
        case sessionStatus
    }
}

struct WorktreeConflictResolutionWorkspace: Decodable, Equatable, Sendable {
    let worktreeId: String
    let path: String
    let branchName: String?
    let headOid: String?
}

struct WorktreeIntegrationPlan: Decodable, Equatable, Sendable {
    var orchestration: WorktreeIntegrationGraph? = nil
    var taskScope: TaskHierarchyScope? = nil
    var syncStrategy: String? = nil
    let repositoryId: String
    let operationType: String?
    let syncMode: String?
    let targetWorktreeId: String?
    let targetBranchName: String?
    let sourceWorktreeIds: [String]?
    let executionPath: String?
    let mainWorktreeId: String
    let mainPath: String
    let mainHeadBefore: String?
    let inventoryVersion: String
    let mergeOrder: [String]
    let blockingRisks: [WorktreeIntegrationRisk]
    let items: [WorktreeIntegrationItem]

    var preflightState: WorktreeIntegrationPreflightState {
        WorktreeIntegrationPreflightState(risks: blockingRisks)
    }
}

struct WorktreeIntegrationGraph: Decodable, Equatable, Sendable {
    let version: Int
    let requestedWorktreeIds: [String]
    let includedWorktreeIds: [String]
    let addedWorktreeIds: [String]
    let steps: [WorktreeIntegrationGraphStep]
}

struct WorktreeIntegrationGraphStep: Identifiable, Decodable, Equatable, Sendable {
    let id: String
    let kind: String
    let rootTaskId: String?
    var rootLogicalSessionId: String? = nil
    let sourceWorktreeIds: [String]
    let targetWorktreeId: String
    let sourceBranchNames: [String]
    let targetBranchName: String
    let status: String?
    let reason: String?

    @MainActor var label: String {
        kind == "acceptance"
            ? L10nFormat("Verify integrated parent: %@", targetBranchName)
            : "\(sourceBranchNames.joined(separator: ", ")) → \(targetBranchName)"
    }
}

struct WorktreeIntegrationGraphExecution: Decodable, Equatable, Sendable {
    let phase: String
    let index: Int
    let acceptanceSessionId: String?
    let steps: [WorktreeIntegrationGraphStep]
}

enum WorktreeIntegrationPreflightState: Equatable, Sendable {
    case ready
    case taskConflict
    case mainUncommittedChanges
    case taskConflictAndMainUncommittedChanges
    case otherBlockingRisks

    init(risks: [WorktreeIntegrationRisk]) {
        let hasMainChanges = risks.contains { $0.code == "MAIN_UNCOMMITTED_CHANGES" }
        let hasTaskConflict = risks.contains { $0.code == "UNRESOLVED_CONFLICTS" && $0.worktreeId != nil }
        let hasOther = risks.contains { risk in
            risk.code != "MAIN_UNCOMMITTED_CHANGES"
                && !(risk.code == "UNRESOLVED_CONFLICTS" && risk.worktreeId != nil)
        }
        switch (hasMainChanges, hasTaskConflict, hasOther) {
        case (false, false, false): self = .ready
        case (true, true, _): self = .taskConflictAndMainUncommittedChanges
        case (true, false, false): self = .mainUncommittedChanges
        case (false, true, false): self = .taskConflict
        default: self = .otherBlockingRisks
        }
    }
}

struct WorktreeIntegrationItem: Identifiable, Decodable, Equatable, Sendable {
    var id: String { worktreeId }
    let ordinal: Int
    let worktreeId: String
    let path: String
    let branchName: String?
    let isMain: Bool
    let actualIsMain: Bool?
    let isTarget: Bool?
    let availability: String
    let sourceHeadBefore: String?
    let statusSummary: String
    let changedFiles: [String]
    let dirty: Bool
    let aheadOfMain: Int?
    let behindMain: Int?
    let mergedIntoMain: Bool?
    let associations: [ManagedWorktreeAssociation]
    let risks: [WorktreeIntegrationRisk]
    let commitProtection: WorktreeIntegrationCommitProtectionStatus?
    let commitMessage: String?
    let commitStatus: String
    let commitHead: String?
    let mergeStatus: String
    let mergeMainHead: String?
    let convergenceStatus: String?
    let conflictFiles: [String]
    let error: String?
}

struct WorktreeIntegrationCommitProtectionStatus: Decodable, Equatable, Sendable {
    let repositoryRoot: String
    let protectedPaths: [String]
    let protectedPathsDigest: String?
    let localSymlinkPaths: [String]?
    let suggestedIgnorePatterns: [String]
    let warningEnabled: Bool
    let requiresDecision: Bool
}

struct WorktreeCommitProtectionDecision: Equatable, Sendable {
    let worktreeId: String
    let decision: String
    let neverRemind: Bool
    let candidateFingerprint: String?
    let protectedPathsDigest: String?

    var body: [String: Any] {
        var body: [String: Any] = [
            "worktreeId": worktreeId,
            "decision": decision,
            "neverRemind": neverRemind
        ]
        if let candidateFingerprint { body["candidateFingerprint"] = candidateFingerprint }
        if let protectedPathsDigest { body["protectedPathsDigest"] = protectedPathsDigest }
        return body
    }
}

struct WorktreePersistedCommitProtectionDecision: Decodable, Equatable, Sendable {
    let decision: String
    let neverRemind: Bool
}

struct WorktreeIntegrationRisk: Decodable, Equatable, Sendable {
    let worktreeId: String?
    let code: String
    let message: String
}

struct WorktreeIntegrationProgress: Decodable, Equatable, Sendable {
    let completed: Int
    let total: Int
    let fraction: Double
}

struct WorktreeIntegrationAuditEvent: Decodable, Equatable, Sendable {
    let at: String
    let event: String
    let worktreeId: String?
    let code: String?
}

struct WorktreeManagementSelection: Equatable {
    var repositoryId: String?
    var worktreeId: String?

    mutating func reconcile(repositories: [ManagedRepository], worktrees: [ManagedWorktree] = []) {
        if !repositories.contains(where: { $0.id == repositoryId }) {
            repositoryId = repositories.first?.id
            worktreeId = nil
        }
        if !worktrees.contains(where: { $0.worktreeId == worktreeId }) {
            worktreeId = worktrees.first(where: \.isMain)?.worktreeId ?? worktrees.first?.worktreeId
        }
    }

    mutating func select(
        target: WorktreeNavigationTarget,
        worktrees: [ManagedWorktree]
    ) -> Bool {
        if let worktreeId = target.worktreeId,
           let worktree = worktrees.first(where: { $0.worktreeId == worktreeId }) {
            self.worktreeId = worktree.worktreeId
            return true
        }
        if let worktreePath = target.worktreePath {
            let normalized = URL(fileURLWithPath: worktreePath).standardizedFileURL.path
            if let worktree = worktrees.first(where: {
                URL(fileURLWithPath: $0.path).standardizedFileURL.path == normalized
            }) {
                self.worktreeId = worktree.worktreeId
                return true
            }
            return false
        }
        return target.worktreeId == nil
    }
}

struct IndividualWorktreeOperationPreparation: Equatable, Sendable {
    let protection: GitCommitProtectionStatus?
    var reviewId: String? = nil
    var commitPolicyBlocker: WorktreeCommitPolicyBlocker? = nil
}

struct WorktreeCommitPreparation: Decodable, Sendable {
    let value: IndividualWorktreeOperationPreparation
    private enum CodingKeys: String, CodingKey { case schemaVersion, protection, reviewId, commitPolicyBlocker }
    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        if try container.decodeIfPresent(Int.self, forKey: .schemaVersion) == 2 {
            value = IndividualWorktreeOperationPreparation(
                protection: try container.decodeIfPresent(GitCommitProtectionStatus.self, forKey: .protection),
                reviewId: try container.decodeIfPresent(String.self, forKey: .reviewId),
                commitPolicyBlocker: try container.decodeIfPresent(WorktreeCommitPolicyBlocker.self, forKey: .commitPolicyBlocker))
        } else {
            value = IndividualWorktreeOperationPreparation(protection: try GitCommitProtectionStatus(from: decoder))
        }
    }
}

struct WorktreeCommitResult: Decodable, Sendable {
    let committed: Bool?
    let noChanges: Bool?
    let headOid: String?
}

enum IndividualWorktreeCommitOutcome: Sendable {
    case completed
    case blocked(WorktreeCommitPolicyBlocker, reviewId: String?, message: String, requiresReview: Bool)
    case failed(String, requiresReview: Bool)
}
