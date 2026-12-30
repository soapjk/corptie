import Foundation
import CorptieClientCore
import OSLog
import Observation

// Job events can arrive many times per second. Only views reading this
// snapshot should redraw on progress, including the active review sheets.
@MainActor @Observable
private final class WorktreeJobState {
    var snapshot: WorktreeIntegrationJob?
}

@MainActor
final class WorktreeManagementClient: ObservableObject {
    static let shared = WorktreeManagementClient()

    @Published private(set) var repositories: [ManagedRepository] = []
    @Published private(set) var detail: ManagedRepositoryDetail?
    @Published private(set) var repositoryStatus: RepositoryDevelopmentServiceStatus?
    private let jobState = WorktreeJobState()
    @Published private(set) var visibleJobID: String?
    private(set) var job: WorktreeIntegrationJob? {
        get { jobState.snapshot }
        set {
            jobState.snapshot = newValue
            let id = visibleJob?.id
            if visibleJobID != id { visibleJobID = id }
        }
    }
    var visibleJob: WorktreeIntegrationJob? {
        guard let job, !["completed", "canceled"].contains(job.status) else { return nil }
        return job
    }
    // Candidate review changes only at direct prepare/confirm boundaries; it is never polled.
    @Published private(set) var candidateReview = WorktreeIntegrationCandidateReviewState.empty
    @Published private(set) var individualPreparationError: String?
    @Published var selection = WorktreeManagementSelection()
    @Published private(set) var isLoading = false
    @Published private(set) var isMutating = false
    @Published private(set) var isPreparingPlan = false
    @Published private(set) var errorMessage: String?
    @Published private(set) var listLoadState: WorktreeListLoadState = .idle
    @Published private(set) var lastLoadMetrics: WorktreeLoadMetrics?
    @Published private(set) var cleanupResult: WorktreeCleanupResult?
    @Published private(set) var cleanupProgress: WorktreeCleanupProgress?
    @Published private(set) var operationNotice: String?
    @Published private(set) var operationNoticeTitle = "Worktree operation completed"
    @Published private(set) var pushingWorktreeIds: Set<String> = []
    @Published private(set) var inspectingGitHubPushWorktreeIds: Set<String> = []

    let remote: BackendTransport?
    var accessIsCurrent: (@MainActor () -> Bool)?
    private var listGeneration = 0
    private let baseURL: URL
    private let session: URLSession
    private let cacheLifetime: TimeInterval
    private let automaticRefreshInterval: TimeInterval
    private let now: () -> Date
    private var detailGeneration = 0
    private var planPreparationId: UUID?
    private var lastBranchSelection: (project: ManagedGitRepository, sources: [String], target: String)?
    private var lastCandidatePreparationBody: ClientWorktreePlanBody?
    private var pendingStart: ClientWorktreeStartRequest?
    private var detailCache: [String: CachedRepositoryDetail] = [:]
    private var repositoryListMilliseconds = 0
    private var lastAutomaticRefreshAt: Date?
    private var gitHubPushInspectionTask: Task<Void, Never>?
    private var eventRecoveryInFlight = false
    private let logger = Logger(subsystem: "com.corptie.mac", category: "WorktreeLoad")
    private let decoder: JSONDecoder = {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        return decoder
    }()

    init(
        remote: BackendTransport? = nil,
        baseURL: URL = CorptieAppEnvironment.backendBaseURL,
        session: URLSession = .shared,
        cacheLifetime: TimeInterval = 15,
        automaticRefreshInterval: TimeInterval = 60,
        now: @escaping () -> Date = Date.init
    ) {
        self.remote = remote
        self.baseURL = baseURL
        self.session = session
        self.cacheLifetime = cacheLifetime
        self.automaticRefreshInterval = automaticRefreshInterval
        self.now = now
    }

    var selectedWorktree: ManagedWorktree? {
        detail?.inventory.worktrees.first { $0.worktreeId == selection.worktreeId }
    }

    var candidate: WorktreeIntegrationCandidate? { candidateReview.candidate }
    var candidateRefreshDiff: WorktreeIntegrationCandidateDiff? { candidateReview.refreshDiff }
    var candidatePreparationError: String? { candidateReview.preparationError }
    var canRetryCandidatePreparation: Bool { lastBranchSelection != nil || lastCandidatePreparationBody != nil }

    func complete(_ event: OperationNotificationEvent) {
        guard let scope = remote?.workspaceScope else {
            OperationNotificationManager.shared.complete(event)
            return
        }
        let directory = AppStateStore.shared.deviceProjects
        if let host = directory.creationHost(scope.key) { directory.complete(event, on: host) }
    }

    func activate() async {
        guard !isLoading else { return }
        let hasVisibleContent = !repositories.isEmpty
        if hasVisibleContent,
           let lastAutomaticRefreshAt,
           now().timeIntervalSince(lastAutomaticRefreshAt) < automaticRefreshInterval {
            return
        }
        await loadRepositories(presentsLoadingState: !hasVisibleContent)
    }

    func loadRepositories(
        forceSelectedReload: Bool = false,
        presentsLoadingState: Bool = true,
        listOnly: Bool = false
    ) async {
        guard !(isMutating && candidate != nil) else { return }
        listGeneration += 1
        let generation = listGeneration
        let startedAt = now()
        if presentsLoadingState { isLoading = true }
        defer { if presentsLoadingState { isLoading = false } }
        do {
            let envelope: ManagedRepositoryListEnvelope = try await get("worktree-management/repositories")
            guard !Task.isCancelled, generation == listGeneration, accessIsCurrent?() != false else { return }
            repositoryListMilliseconds = milliseconds(since: startedAt)
            repositories = envelope.repositories
            if listOnly {
                errorMessage = nil
                return
            }
            let previousRepositoryId = selection.repositoryId
            if !repositories.contains(where: { $0.id == previousRepositoryId }) {
                selection.reconcile(repositories: repositories)
            }
            if selection.repositoryId != previousRepositoryId { discardCandidateReview() }
            errorMessage = nil
            if let repositoryId = selection.repositoryId {
                await loadRepository(
                    repositoryId,
                    force: forceSelectedReload,
                    presentsLoadingState: presentsLoadingState
                )
            } else {
                detail = nil
                repositoryStatus = nil
                job = nil
                listLoadState = .idle
            }
            if listLoadState == .loaded || repositories.isEmpty { lastAutomaticRefreshAt = now() }
            else { lastAutomaticRefreshAt = nil }
        } catch {
            guard generation == listGeneration, !Task.isCancelled else { return }
            ClientFailureDiagnostics.log(error, operation: "WorktreeManagementClient.loadRepositories")
            guard !Self.isCancellation(error) else { return }
            errorMessage = error.localizedDescription
            if detail == nil { listLoadState = .failed(error.localizedDescription) }
        }
    }

    func selectRepository(_ id: String?) async {
        guard !isMutating, selection.repositoryId != id || (detail == nil && !isLoading) else { return }
        gitHubPushInspectionTask?.cancel()
        discardCandidateReview()
        selection.repositoryId = id
        selection.worktreeId = nil
        detail = nil
        repositoryStatus = nil
        job = nil
        listLoadState = id == nil ? .idle : .loading
        guard let id else { return }
        await loadRepository(id)
    }

    func selectWorktree(_ id: String?) {
        guard selection.worktreeId != id else { return }
        selection.worktreeId = id
        scheduleGitHubPushInspection()
    }

    func refreshSelected() async {
        guard let repositoryId = selection.repositoryId else {
            await loadRepositories()
            return
        }
        await loadRepository(repositoryId, force: true)
    }

    // Paired hosts signal that a snapshot changed. Check the current selection
    // after debouncing so a late event cannot refresh a different repository.
    func receiveRemoteUpdate(scope: ClientWorkspaceScope, repositoryID: String?) async {
        guard remote?.workspaceScope == scope, accessIsCurrent?() != false, !isLoading, !isMutating else { return }
        guard let repositoryID else {
            await loadRepositories(forceSelectedReload: true, presentsLoadingState: false)
            return
        }
        guard selection.repositoryId == repositoryID else { return }
        if job?.shouldPoll == true { await pollJob() }
        else { await refreshSelected() }
    }

    func receiveBranchChange(repositoryID: String) async {
        detailCache.removeValue(forKey: repositoryID)
        guard selection.repositoryId == repositoryID, detail != nil else { return }
        await loadRepository(repositoryID, force: true, presentsLoadingState: false)
    }

    /// The existing event stream owns live updates, including paused Jobs.
    /// Decode once off the UI thread and reuse the result for notifications.
    func receiveJobEvent(_ data: String) async -> Bool {
        let next = await Task.detached(priority: .utility) {
            struct Envelope: Decodable { let payload: WorktreeIntegrationJobEnvelope }
            guard let bytes = data.data(using: .utf8) else { return nil as WorktreeIntegrationJob? }
            let decoder = JSONDecoder()
            decoder.keyDecodingStrategy = .convertFromSnakeCase
            return try? decoder.decode(Envelope.self, from: bytes).payload.job
        }.value
        guard let next else { return false }
        if let notification = next.notification { OperationNotificationManager.shared.observe(notification) }
        detailCache.removeValue(forKey: next.repositoryId)
        guard selection.repositoryId == next.repositoryId else { return true }
        guard !rejectsJobSnapshot(next) else { return true }
        let becameTerminal = ["completed", "canceled"].contains(next.status)
            && (job?.id != next.id || job?.status != next.status)
        if job != next { applyJob(next) }
        if becameTerminal, detail != nil {
            // Publish completion before asynchronously refreshing Git inventory.
            Task { [weak self] in
                guard let self, self.selection.repositoryId == next.repositoryId else { return }
                // Terminal events must not be dropped while a user action is
                // still unwinding. Read fresh inventory without blocking UI.
                await self.loadRepository(next.repositoryId, force: true, presentsLoadingState: false)
            }
        }
        return true
    }

    func recoverAfterEventGap() async {
        guard selection.repositoryId != nil, !isMutating, !eventRecoveryInFlight else { return }
        eventRecoveryInFlight = true
        defer { eventRecoveryInFlight = false }
        await refreshSelected()
    }

    @discardableResult
    func navigate(to target: WorktreeNavigationTarget) async -> Bool {
        guard !isMutating else { return false }
        if let sourceID = target.sourceSessionID {
            guard let remote, let scope = remote.workspaceScope,
                  let owner = try? scope.resourceID(sourceID) else { return false }
            do {
                let binding = try await ClientSessionWorktreeAPI(transport: remote, route: .pairedDevice).detail(sessionID: owner)
                try Task.checkCancellation()
                guard binding.attached, let repository = binding.repositoryId, let tree = binding.worktree else {
                    await loadRepositories()
                    if let reason = binding.blockedReason { errorMessage = reason }
                    return true
                }
                return await navigate(to: .init(repositoryId: repository, worktreeId: tree.worktreeId,
                                                worktreePath: nil, fromSessionTab: true))
            } catch {
                guard !Self.isCancellation(error) else { return false }
                errorMessage = error.localizedDescription
                return true
            }
        }
        if target.fromSessionTab && target.repositoryId?.isEmpty != false {
            errorMessage = L10n("无法读取当前会话绑定的仓库 ID。")
            return true
        }
        let knownRepository = repositories.contains { $0.id == target.repositoryId }
        isLoading = detail == nil
        defer { isLoading = false }
        do {
            if !target.fromSessionTab || !knownRepository {
                let startedAt = now()
                let envelope: ManagedRepositoryListEnvelope = try await get("worktree-management/repositories")
                guard !Task.isCancelled else { return false }
                repositoryListMilliseconds = milliseconds(since: startedAt)
                repositories = envelope.repositories
            }
            errorMessage = nil

            let hintedRepositoryId = target.repositoryId.flatMap { targetId in
                repositories.first(where: { $0.id == targetId })?.id
            }
            // A navigation request may inspect one repository. Missing workspace
            // information must never turn a selection into a repository scan.
            let repositoryId: String
            if let hintedRepositoryId {
                repositoryId = hintedRepositoryId
            } else if target.jobId != nil || target.repositoryId != nil {
                errorMessage = L10n("找不到指定仓库。")
                return true
            } else if let current = selection.repositoryId ?? repositories.first?.id {
                repositoryId = current
            } else {
                return true
            }
            guard !Task.isCancelled else { return false }
            if selection.repositoryId != repositoryId {
                gitHubPushInspectionTask?.cancel()
                discardCandidateReview()
                selection.repositoryId = repositoryId
                selection.worktreeId = nil
                detail = nil
                repositoryStatus = nil
                job = nil
            }
            await loadRepository(repositoryId, force: !target.fromSessionTab, presentsLoadingState: target.fromSessionTab)
            guard !Task.isCancelled else { return false }
            guard detail?.repository.id == repositoryId,
                  let worktrees = detail?.inventory.worktrees else { return false }
            if let jobId = target.jobId, target.repositoryId == repositoryId {
                let envelope: WorktreeIntegrationJobEnvelope = try await get("worktree-management/jobs/\(jobId)")
                guard envelope.job.repositoryId == repositoryId else { return false }
                applyJob(envelope.job)
                selection.worktreeId = target.matchingWorktree(in: worktrees)?.worktreeId
                return true
            }
            if target.worktreeId == nil, target.worktreePath == nil {
                lastAutomaticRefreshAt = now()
                return true
            }
            guard let match = target.matchingWorktree(in: worktrees) else {
                errorMessage = L10n("当前仓库中找不到该 Worktree。")
                return true
            }
            selection.worktreeId = match.worktreeId
            scheduleGitHubPushInspection()
            lastAutomaticRefreshAt = now()
            return true
        } catch {
            ClientFailureDiagnostics.log(error, operation: "WorktreeManagementClient.navigate")
            guard !Self.isCancellation(error) else { return false }
            errorMessage = error.localizedDescription
            if detail == nil { listLoadState = .failed(error.localizedDescription) }
            return false
        }
    }

    @discardableResult
    func handleGitOperation(_ action: String, for worktree: ManagedWorktree) async -> Bool {
        guard let repositoryId = selection.repositoryId,
              let operation = worktree.operationState,
              ["continue", "abort"].contains(action) else { return false }
        operationNotice = nil
        isMutating = true
        defer { isMutating = false }
        do {
            let envelope: WorktreeGitOperationResultEnvelope = try await post(
                "worktree-management/repositories/\(repositoryId)/worktrees/\(worktree.worktreeId)/git-operation",
                body: [
                    "action": action,
                    "expectedOperation": operation,
                    "expectedHead": worktree.headOid ?? ""
                ]
            )
            operationNoticeTitle = action == "continue" ? "Git operation continued" : "Git operation aborted"
            operationNotice = L10nFormat(
                action == "continue" ? "Continued the %@ operation in %@." : "Aborted the %@ operation in %@.",
                envelope.result.operation,
                worktree.branchName ?? worktree.path
            )
            errorMessage = nil
            detailCache.removeValue(forKey: repositoryId)
            await loadRepository(repositoryId, force: true)
            if action == "continue", job?.status == "paused", job?.supports("retry") == true {
                await retryJob()
            }
            return true
        } catch {
            ClientFailureDiagnostics.log(error, operation: "WorktreeManagementClient.handleGitOperation")
            errorMessage = error.localizedDescription
            detailCache.removeValue(forKey: repositoryId)
            await loadRepository(repositoryId, force: true)
            return false
        }
    }

    func pushWorktreeToGitHub(_ worktree: ManagedWorktree) async {
        guard let repositoryId = selection.repositoryId,
              !pushingWorktreeIds.contains(worktree.worktreeId) else { return }
        operationNotice = nil
        pushingWorktreeIds.insert(worktree.worktreeId)
        defer { pushingWorktreeIds.remove(worktree.worktreeId) }
        do {
            let envelope: RepositoryWorkspaceActionEnvelope<GitHubPushResult> = try await post(
                "repositories/\(repositoryId)/workspaces/\(worktree.worktreeId)/actions/push",
                body: [:]
            )
            guard envelope.result.pushed else {
                throw WorktreeManagementClientError(
                    message: L10n("GitHub did not confirm that the branch was pushed."),
                    code: "GITHUB_PUSH_NOT_CONFIRMED"
                )
            }
            operationNoticeTitle = "Pushed to GitHub"
            operationNotice = L10nFormat(
                "Pushed %@ to %@ and configured its upstream branch.",
                envelope.result.branch,
                envelope.result.destinationUrl
            )
            complete(.init(category: .gitPush, outcome: .succeeded, name: "Git push", summary: worktree.branchName ?? "", repositoryID: repositoryId, worktreeID: worktree.worktreeId))
            errorMessage = nil
            await loadRepository(repositoryId, force: true)
        } catch {
            ClientFailureDiagnostics.log(error, operation: "WorktreeManagementClient.pushWorktreeToGitHub")
            complete(.init(category: .gitPush, outcome: OperationNotificationOutcome.errorOutcome(error), name: "Git push", summary: worktree.branchName ?? "", repositoryID: repositoryId, worktreeID: worktree.worktreeId))
            errorMessage = error.localizedDescription
        }
    }

    @discardableResult
    func deleteWorktree(_ worktree: ManagedWorktree, expectedRepositoryID: String? = nil) async -> Bool {
        guard !isMutating, let repositoryId = selection.repositoryId,
              expectedRepositoryID == nil || repositoryId == expectedRepositoryID else { return false }
        operationNotice = nil
        isMutating = true
        defer { isMutating = false }
        do {
            let envelope: WorktreeDeletionResultEnvelope = try await post(
                "worktree-management/repositories/\(repositoryId)/worktrees/\(worktree.worktreeId)/delete",
                body: ["action": worktree.isStaleRegistration ? "remove_stale_registration" : "remove_worktree"]
            )
            operationNoticeTitle = worktree.isStaleRegistration ? "Stale registration cleaned" : "Worktree deleted"
            operationNotice = worktree.isStaleRegistration ? L10n("The stale Git registration was removed. Local branches were retained.") : L10nFormat(
                "Removed %@ and its local branch.",
                envelope.result.branchName ?? envelope.result.path
            )
            complete(.init(category: .worktree, outcome: .succeeded, name: "Worktree cleanup", repositoryID: repositoryId))
            errorMessage = nil
            await loadRepository(repositoryId, force: true)
            return true
        } catch {
            ClientFailureDiagnostics.log(error, operation: "WorktreeManagementClient.deleteWorktree")
            complete(.init(category: .worktree, outcome: OperationNotificationOutcome.errorOutcome(error), name: "Worktree cleanup", repositoryID: repositoryId))
            errorMessage = error.localizedDescription
            return false
        }
    }

    func cleanupMergedWorktrees(_ worktrees: [ManagedWorktree], expectedRepositoryID: String? = nil) async {
        guard !isMutating, let repositoryId = selection.repositoryId,
              expectedRepositoryID == nil || repositoryId == expectedRepositoryID,
              let inventory = detail?.inventory,
              !worktrees.isEmpty else { return }
        cleanupResult = nil
        isMutating = true
        defer {
            cleanupProgress = nil
            isMutating = false
        }

        let confirmedIds = Set(worktrees.map(\.worktreeId))
        var removed: [WorktreeDeletionResult] = []
        var skipped = inventory.worktrees.compactMap { worktree -> WorktreeDeletionResult? in
            guard !worktree.isMaintenanceRoot,
                  !confirmedIds.contains(worktree.worktreeId),
                  let blocker = ManagedWorktreeDeletionPolicy.blocker(for: worktree) else { return nil }
            return WorktreeDeletionResult(
                worktreeId: worktree.worktreeId,
                branchName: worktree.branchName,
                path: worktree.path,
                status: "skipped",
                code: blocker.code,
                reason: blocker.reason
            )
        }
        var failed: [WorktreeDeletionResult] = []

        for (offset, worktree) in worktrees.enumerated() {
            cleanupProgress = .deleting(
                worktree,
                mainPath: inventory.mainPath,
                currentIndex: offset + 1,
                total: worktrees.count
            )
            do {
                let envelope: WorktreeDeletionResultEnvelope = try await post(
                    "worktree-management/repositories/\(repositoryId)/worktrees/\(worktree.worktreeId)/delete",
                    body: ["action": worktree.isStaleRegistration ? "remove_stale_registration" : "remove_worktree"]
                )
                removed.append(envelope.result)
            } catch {
                ClientFailureDiagnostics.log(error, operation: "WorktreeManagementClient.cleanupMergedWorktrees")
                let clientError = error as? WorktreeManagementClientError
                let code = clientError?.code ?? "WORKTREE_DELETE_FAILED"
                let result = WorktreeDeletionResult(
                    worktreeId: worktree.worktreeId,
                    branchName: worktree.branchName,
                    path: worktree.path,
                    status: Self.deletionBlockerCodes.contains(code) ? "skipped" : "failed",
                    code: code,
                    reason: clientError?.message ?? error.localizedDescription
                )
                if Self.deletionBlockerCodes.contains(code) {
                    skipped.append(result)
                } else {
                    failed.append(result)
                }
            }
        }

        cleanupResult = WorktreeCleanupResult(
            removed: removed,
            skipped: skipped,
            failed: failed,
            counts: WorktreeCleanupCounts(
                removed: removed.count,
                skipped: skipped.count,
                failed: failed.count
            )
        )
        complete(.init(category: .worktree,
            outcome: failed.isEmpty ? .succeeded : (removed.isEmpty ? .failed : .partial),
            name: "Worktree cleanup", summary: L10nFormat("Removed %d; skipped %d; failed %d", removed.count, skipped.count, failed.count),
            repositoryID: repositoryId))
        errorMessage = nil
        await loadRepository(repositoryId)
    }

    func prepareIndividualOperation(
        for worktree: ManagedWorktree
    ) async -> IndividualWorktreeOperationPreparation? {
        guard let repositoryId = selection.repositoryId else { return nil }
        individualPreparationError = nil
        guard worktree.dirty == true else {
            return IndividualWorktreeOperationPreparation(protection: nil)
        }
        isMutating = true
        defer { isMutating = false }
        do {
            let preparation: RepositoryWorkspaceActionEnvelope<WorktreeCommitPreparation> = try await post(
                "repositories/\(repositoryId)/workspaces/\(worktree.worktreeId)/actions/commit-prepare",
                body: [:]
            )
            errorMessage = nil
            return preparation.result.value
        } catch {
            ClientFailureDiagnostics.log(error, operation: "WorktreeManagementClient.prepareIndividualOperation")
            individualPreparationError = error.localizedDescription
            errorMessage = nil
            return nil
        }
    }

    func generateIndividualCommitMessage(for worktree: ManagedWorktree) async -> String? {
        guard let repositoryId = selection.repositoryId, worktree.dirty == true else { return nil }
        do {
            let message: RepositoryWorkspaceActionEnvelope<WorktreeCommitMessageResult> = try await post(
                "repositories/\(repositoryId)/workspaces/\(worktree.worktreeId)/actions/commit-message",
                body: [:]
            )
            errorMessage = nil
            return message.result.commitMessage
        } catch {
            ClientFailureDiagnostics.log(error, operation: "WorktreeManagementClient.generateIndividualCommitMessage")
            errorMessage = error.localizedDescription
            return nil
        }
    }

    func executeIndividualOperation(
        worktree: ManagedWorktree,
        action: IndividualWorktreeAction,
        commitMessage: String?,
        privateFilesDecision: String?,
        neverRemindPrivateFiles: Bool
    ) async -> Bool {
        guard let repositoryId = selection.repositoryId else { return false }
        isMutating = true
        defer { isMutating = false }
        let stage = action.rawValue
        do {
            switch action {
            case .merge:
                var body: [String: Any] = ["synchronizeSource": false]
                if let commitMessage { body["commitMessage"] = commitMessage }
                if let privateFilesDecision { body["privateFilesDecision"] = privateFilesDecision }
                body["neverRemindPrivateFiles"] = neverRemindPrivateFiles
                let _: WorktreeActionAcknowledgement = try await post(
                    "repositories/\(repositoryId)/workspaces/\(worktree.worktreeId)/actions/merge",
                    body: body
                )
            case .sync:
                let _: WorktreeActionAcknowledgement = try await post(
                    "repositories/\(repositoryId)/workspaces/\(worktree.worktreeId)/actions/synchronize",
                    body: ["expectedBranchName": worktree.branchName ?? ""]
                )
            case .commit:
                return false
            case .restart:
                let _: WorktreeActionAcknowledgement = try await post(
                    "repositories/\(repositoryId)/workspaces/\(worktree.worktreeId)/actions/restart",
                    body: [:]
                )
            }
            complete(.init(category: .worktree, outcome: .succeeded, name: "Worktree operation", summary: worktree.branchName ?? "", repositoryID: repositoryId, worktreeID: worktree.worktreeId))
            await loadRepository(repositoryId, force: true)
            errorMessage = nil
            return true
        } catch {
            ClientFailureDiagnostics.log(error, operation: "WorktreeManagementClient.executeIndividualOperation")
            let operationError = error.localizedDescription
            if !Self.isCancellation(error) {
                complete(.init(category: .worktree,
                    outcome: OperationNotificationOutcome.errorOutcome(error), name: stage, summary: worktree.branchName ?? "",
                    repositoryID: repositoryId, worktreeID: worktree.worktreeId))
            }
            await loadRepository(repositoryId, force: true, presentsLoadingState: false)
            errorMessage = operationError
            return false
        }
    }

    func commitWorktreeChanges(
        worktree: ManagedWorktree,
        commitMessage: String,
        privateFilesDecision: String?,
        neverRemindPrivateFiles: Bool,
        reviewId: String? = nil,
        decisions: [String: WorktreeCommitPolicyAction] = [:],
        artifactProjectId: String? = nil
    ) async -> IndividualWorktreeCommitOutcome {
        guard let repositoryId = selection.repositoryId,
              !worktree.isDetached,
              worktree.dirty == true else { return .failed(L10n("No uncommitted files"), requiresReview: true) }
        operationNotice = nil
        isMutating = true
        defer { isMutating = false }
        do {
            var body: [String: Any] = [
                "commitMessage": commitMessage,
                "neverRemindPrivateFiles": neverRemindPrivateFiles
            ]
            if let privateFilesDecision { body["privateFilesDecision"] = privateFilesDecision }
            if let reviewId { body["reviewId"] = reviewId }
            if !decisions.isEmpty { body["decisions"] = decisions.keys.sorted().map { ["path": $0, "action": decisions[$0]!.rawValue] } }
            if let artifactProjectId { body["artifactProjectId"] = artifactProjectId }
            let envelope: RepositoryWorkspaceActionEnvelope<WorktreeCommitResult> = try await post(
                "repositories/\(repositoryId)/workspaces/\(worktree.worktreeId)/actions/commit",
                body: body
            )
            guard envelope.result.committed == true || envelope.result.noChanges == true else {
                return .failed(L10n("The commit result could not be verified. Review Git history before retrying."), requiresReview: true)
            }
            operationNoticeTitle = envelope.result.noChanges == true ? "No changes to commit" : "Changes committed"
            operationNotice = L10nFormat(
                "Committed changes in %@.",
                worktree.branchName ?? "main"
            )
            errorMessage = nil
            await loadRepository(repositoryId, force: true)
            return .completed
        } catch {
            ClientFailureDiagnostics.log(error, operation: "WorktreeManagementClient.commitWorktreeChanges")
            errorMessage = nil
            let clientError = error as? WorktreeManagementClientError
            let requiresReview = ["COMMIT_REVIEW_CHANGED", "COMMIT_REVIEW_EXPIRED", "COMMIT_REQUEST_CHANGED", "COMMIT_REVIEW_SCOPE_MISMATCH", "COMMIT_OUTCOME_UNKNOWN", "COMMIT_POLICY_STAGED_CONTENT_CHANGED"].contains(clientError?.code ?? "")
            if let blocker = clientError?.commitPolicyBlocker {
                return .blocked(blocker, reviewId: clientError?.commitReviewId, message: error.localizedDescription, requiresReview: requiresReview)
            }
            return .failed(error.localizedDescription, requiresReview: requiresReview)
        }
    }

    func runDevelopmentServiceAction(_ action: String, profileId: String? = nil) async {
        guard let repositoryId = selection.repositoryId else { return }
        await mutate(category: ["start", "restart", "stop"].contains(action) ? .developmentService : nil, name: "Development service operation", repositoryID: repositoryId) {
            var body: [String: Any] = [:]
            if let profileId { body["profileId"] = profileId }
            let _: WorktreeActionAcknowledgement = try await self.post(
                "repositories/\(repositoryId)/development-service/actions/\(action)",
                body: body
            )
            await self.loadRepository(repositoryId, force: true)
        }
    }

    func scanMainIntegrationSources(repositoryID: String) async throws -> ManagedGitRepository {
        async let detailRequest: ManagedRepositoryDetail = get(
            "worktree-management/repositories/\(repositoryID)",
            queryItems: [URLQueryItem(name: "forceFresh", value: "true")]
        )
        async let inventory: ManagedBranchInventory = get("worktree-management/repositories/\(repositoryID)/branches")
        var result = try await detailRequest
        result.inventory.applyBranchInventory(try await inventory)
        guard selection.repositoryId == repositoryID, result.repository.id == repositoryID else {
            throw CancellationError()
        }
        return result.inventory
    }

    func compareIntegrationBranches(repositoryID: String, target: String) async throws -> [IntegrationBranchComparison] {
        try await get("worktree-management/repositories/\(repositoryID)/branches",
                      queryItems: [URLQueryItem(name: "comparisonTarget", value: target)])
    }

    private struct BranchActionResult: Decodable { let worktreeId: String? }

    func deleteMergedBranches(_ review: ClientBranchCleanupRequest, repositoryID: String) async {
        guard selection.repositoryId == repositoryID, !isMutating, visibleJob == nil, !isPreparingPlan else { return }
        operationNotice = nil
        await mutate(category: .worktree, name: "Worktree cleanup", repositoryID: repositoryID) {
            let result: ClientBranchCleanupResult
            do {
                result = try await request("worktree-management/repositories/\(repositoryID)/branches",
                    method: "POST", body: JSONEncoder().encode(review))
            } catch {
                await loadRepository(repositoryID, force: true, presentsLoadingState: false)
                if (error as? WorktreeManagementClientError)?.code == "BRANCH_CHANGED" {
                    throw WorktreeManagementClientError(message: L10n("Branches changed. Review the refreshed list before deleting."), code: "BRANCH_CHANGED")
                }
                throw error
            }
            await loadRepository(repositoryID, force: true, presentsLoadingState: false)
            guard selection.repositoryId == repositoryID else { return }
            operationNoticeTitle = "Local branches deleted"
            operationNotice = L10nFormat("Deleted %d local branches. Remote branches were retained.", result.deleted.count)
                + (result.retainedSettings.isEmpty ? "" : "\n" + L10nFormat("Check retained branch settings for %@.",
                    result.retainedSettings.joined(separator: ", ")))
        }
    }

    func performBranchAction(repositoryID: String, branch: String, action: String,
                             remote: String? = nil, upstream: String? = nil) async throws {
        guard selection.repositoryId == repositoryID, !isMutating else { throw CancellationError() }
        isMutating = true
        defer { isMutating = false }
        var body = ["action": action, "branch": branch]
        body["remote"] = remote
        body["upstream"] = upstream
        do {
            let _: BranchActionResult = try await post("worktree-management/repositories/\(repositoryID)/branches", body: body)
        } catch {
            // A pull may have fetched new tracking refs before Git declined the fast-forward.
            await loadRepository(repositoryID, force: true, presentsLoadingState: false)
            throw error
        }
        await loadRepository(repositoryID, force: true, presentsLoadingState: false)
    }

    func checkoutAndSynchronize(repositoryID: String, branch: String) async {
        guard selection.repositoryId == repositoryID, !isMutating else { return }
        isMutating = true
        defer { isMutating = false }
        var checkedOutID: String?
        do {
            let checkout: BranchActionResult = try await post(
                "worktree-management/repositories/\(repositoryID)/branches",
                body: ["action": "checkout", "branch": branch]
            )
            guard let id = checkout.worktreeId else { throw URLError(.cannotParseResponse) }
            checkedOutID = id
            let _: WorktreeActionAcknowledgement = try await post(
                "repositories/\(repositoryID)/workspaces/\(id)/actions/synchronize",
                body: ["expectedBranchName": branch]
            )
            await loadRepository(repositoryID, force: true, presentsLoadingState: false)
            selectWorktree(id)
            operationNoticeTitle = "Worktree synchronization"
            operationNotice = L10nFormat("Synchronized the local main branch into %@.", branch)
            complete(.init(category: .worktree, outcome: .succeeded,
                name: "Worktree synchronization", summary: branch, repositoryID: repositoryID, worktreeID: id))
        } catch {
            await loadRepository(repositoryID, force: true, presentsLoadingState: false)
            if let checkedOutID { selectWorktree(checkedOutID) }
            errorMessage = error.localizedDescription
            complete(.init(category: .worktree,
                outcome: checkedOutID == nil ? OperationNotificationOutcome.errorOutcome(error) : .partial,
                name: "Worktree synchronization", summary: branch, repositoryID: repositoryID, worktreeID: checkedOutID))
        }
    }

    func prepareBranchIntegration(project: ManagedGitRepository, sourceBranches: [String], targetBranch: String) async {
        let repositoryID = project.repositoryId
        guard selection.repositoryId == repositoryID, !sourceBranches.isEmpty,
              !sourceBranches.contains(targetBranch) else { return }
        let preparation = UUID()
        discardCandidateReview()
        lastBranchSelection = (project, sourceBranches, targetBranch)
        planPreparationId = preparation
        isPreparingPlan = true
        do {
            let request = try await ClientWorktreePlanRequest.branchIntegration(target: targetBranch, sources: sourceBranches) { branch in
                guard self.planPreparationId == preparation, self.selection.repositoryId == repositoryID else { throw CancellationError() }
                if let tree = project.worktrees.first(where: { $0.branchName == branch && $0.availability == "available" }) {
                    return tree.worktreeId
                }
                let result: BranchActionResult = try await self.post(
                    "worktree-management/repositories/\(repositoryID)/branches",
                    body: ["branch": branch, "action": "checkout"]
                )
                guard let id = result.worktreeId else { throw URLError(.cannotParseResponse) }
                return id
            }
            guard planPreparationId == preparation, selection.repositoryId == repositoryID else { return }
            await prepareCandidate(body: .explicit(request))
        } catch {
            guard planPreparationId == preparation else { return }
            planPreparationId = nil
            isPreparingPlan = false
            setCandidateReview(WorktreeIntegrationCandidateReviewState(candidate: nil, refreshDiff: nil,
                preparationError: error.localizedDescription, wasRefreshed: false))
        }
    }

    func prepareFreshPlan() async {
        guard let inventory = detail?.inventory else { await prepareCandidate(body: .automatic); return }
        let main = inventory.worktrees.first { $0.worktreeId == inventory.mainWorktreeId }
        let sources = inventory.worktrees.filter {
            !$0.isMaintenanceRoot && $0.availability == "available" && ($0.pendingIntegration || $0.hierarchy != nil)
                && ClientWorktreeProjectBinding.allows(source: $0.projectGitBinding, sourceProjectID: $0.projectId,
                    target: main?.projectGitBinding, targetID: inventory.mainWorktreeId, operation: .integrate)
        }.map(\.worktreeId)
        guard !sources.isEmpty else { await prepareCandidate(body: .automatic); return }
        await prepareMainIntegration(sourceWorktreeIds: sources)
    }

    func prepareMainIntegration(sourceWorktreeIds: [String]) async {
        guard let inventory = detail?.inventory, !sourceWorktreeIds.isEmpty else { return }
        await prepareBranchOperation(operationType: "integrate", sourceWorktreeIds: sourceWorktreeIds.sorted(), targetWorktreeId: inventory.mainWorktreeId)
    }

    func prepareBranchOperation(
        operationType: String,
        sourceWorktreeIds: [String],
        targetWorktreeId: String,
        taskScope: TaskHierarchyScope? = nil, syncStrategy: String? = nil
    ) async {
        do {
            guard let operation = ClientWorktreePlanOperation(rawValue: operationType) else {
                throw ClientServiceFailure(statusCode: 400, code: "BRANCH_OPERATION_INVALID")
            }
            let request = try ClientWorktreePlanRequest(operation: operation, sources: sourceWorktreeIds,
                target: targetWorktreeId, taskScope: taskScope, syncStrategy: syncStrategy)
            await prepareCandidate(body: .explicit(request))
        } catch {
            showSelectionFailure(error)
        }
    }

    func prepareHierarchyOperation(_ tree: ManagedWorktree, action: String, receiptID: String? = nil) async {
        guard let hierarchy = tree.hierarchy, let inventory = detail?.inventory else { return }
        do {
            let request = try ClientWorktreePlanRequest.hierarchy(hierarchy, action: action, receiptID: receiptID,
                worktreeID: tree.worktreeId) { parent in
                inventory.worktrees.compactMap { $0.hierarchy?.parentWorkerSessionId == parent ? $0.worktreeId : nil }
            }
            await prepareCandidate(body: .explicit(request))
        } catch {
            showSelectionFailure(error)
        }
    }

    private func showSelectionFailure(_ error: Error) {
        discardCandidateReview()
        let message = (error as? ClientServiceFailure)?.code == "WORKTREE_BINDING_CHANGED"
            ? L10n("Worktree 状态已变化，等待重新检查") : error.localizedDescription
        setCandidateReview(WorktreeIntegrationCandidateReviewState(candidate: nil, refreshDiff: nil,
            preparationError: message, wasRefreshed: false))
    }

    func retryCandidatePreparation() async {
        if let selection = lastBranchSelection {
            await prepareBranchIntegration(project: selection.project, sourceBranches: selection.sources, targetBranch: selection.target)
            return
        }
        guard let body = lastCandidatePreparationBody else { return }
        await prepareCandidate(body: body)
    }

    func cancelPlanPreparation() {
        guard !isMutating else { return }
        discardCandidateReview()
    }

    func discardCandidateReview() {
        guard !isMutating else { return }
        planPreparationId = nil
        isPreparingPlan = false
        lastBranchSelection = nil
        lastCandidatePreparationBody = nil
        setCandidateReview(.empty)
        pendingStart = nil
    }

    @discardableResult
    func confirmPlan(commitProtectionDecisions: [WorktreeCommitProtectionDecision] = []) async -> Bool {
        guard !isMutating, let candidate else { return false }
        guard selection.repositoryId == candidate.repositoryId else {
            discardCandidateReview()
            errorMessage = L10n("The selected repository changed. Generate a new integration plan before confirming.")
            return false
        }
        let repositoryId = candidate.repositoryId
        let submission = ClientWorktreeStartRequest(candidateId: candidate.id,
            candidateFingerprint: candidate.planFingerprint, operationType: candidate.operationType,
            sourceWorktreeIds: candidate.sourceWorktreeIds, targetWorktreeId: candidate.targetWorktreeId,
            taskScope: candidate.plan.taskScope, syncStrategy: candidate.plan.syncStrategy,
            decisions: commitProtectionDecisions.sorted { $0.worktreeId < $1.worktreeId }, retrying: pendingStart)
        pendingStart = submission
        isMutating = true
        defer { isMutating = false }
        do {
            let envelope: WorktreeIntegrationStartEnvelope = try await request(
                "worktree-management/repositories/\(repositoryId)/integration-jobs",
                method: "POST", body: JSONEncoder().encode(submission)
            )
            if remote == nil { OperationNotificationManager.shared.track(jobID: envelope.job.id, resourceName: detail?.repository.name) }
            if remote == nil, let notification = envelope.job.notification { OperationNotificationManager.shared.observe(notification) }
            applyJob(envelope.job)
            detailCache.removeValue(forKey: repositoryId)
            setCandidateReview(.empty)
            lastBranchSelection = nil
            lastCandidatePreparationBody = nil
            pendingStart = nil
            errorMessage = nil
            return true
        } catch let error as WorktreeManagementClientError
            where error.code == "PLAN_REFRESH_REQUIRED" && error.candidate != nil {
            let refreshed = error.candidate!
            guard refreshed.repositoryId == repositoryId else {
                setCandidateReview(.empty)
                pendingStart = nil
                errorMessage = L10n("The refreshed integration plan belongs to a different repository. Generate a new plan.")
                return false
            }
            setCandidateReview(WorktreeIntegrationCandidateReviewState(
                candidate: refreshed,
                refreshDiff: error.candidateDiff,
                preparationError: nil,
                wasRefreshed: true
            ))
            pendingStart = nil
            errorMessage = nil
            return false
        } catch {
            ClientFailureDiagnostics.log(error, operation: "WorktreeManagementClient.confirmPlan")
            errorMessage = error.localizedDescription
            return false
        }
    }

    private func prepareCandidate(body: ClientWorktreePlanBody) async {
        guard let repositoryId = selection.repositoryId else { return }
        let preparationId = UUID()
        planPreparationId = preparationId
        lastCandidatePreparationBody = body
        isPreparingPlan = true
        setCandidateReview(.empty)
        pendingStart = nil
        errorMessage = nil
        defer {
            if planPreparationId == preparationId {
                planPreparationId = nil
                isPreparingPlan = false
            }
        }
        do {
            let envelope: WorktreeIntegrationCandidateEnvelope = try await request(
                "worktree-management/repositories/\(repositoryId)/integration-candidates",
                method: "POST", body: JSONEncoder().encode(body)
            )
            guard planPreparationId == preparationId,
                  selection.repositoryId == repositoryId else { return }
            if let choice = lastBranchSelection {
                let names = Set(envelope.candidate.plan.items.compactMap(\.branchName))
                guard envelope.candidate.plan.targetBranchName == choice.target,
                      Set(choice.sources).isSubset(of: names) else {
                    throw WorktreeManagementClientError(message: L10n("The selected branches changed. Open branch selection again."), code: "BRANCH_CHANGED")
                }
            }
            setCandidateReview(WorktreeIntegrationCandidateReviewState(
                candidate: envelope.candidate,
                refreshDiff: nil,
                preparationError: nil,
                wasRefreshed: false
            ))
        } catch {
            ClientFailureDiagnostics.log(error, operation: "WorktreeManagementClient.prepareCandidate")
            guard planPreparationId == preparationId else { return }
            let failure = error as? WorktreeManagementClientError
            let needsSelection = ["WORKTREE_NOT_FOUND", "PROJECT_GIT_SCOPE_MISMATCH", "PROJECT_GIT_BINDING_CHANGED"]
                .contains(failure?.code ?? "")
            if needsSelection {
                lastBranchSelection = nil
                lastCandidatePreparationBody = nil
                await loadRepository(repositoryId, force: true, presentsLoadingState: false)
                guard planPreparationId == preparationId, selection.repositoryId == repositoryId else { return }
            }
            let message = needsSelection ? (failure?.message ?? error.localizedDescription) : error.localizedDescription
            setCandidateReview(WorktreeIntegrationCandidateReviewState(
                candidate: nil,
                refreshDiff: nil,
                preparationError: message,
                wasRefreshed: false,
                diagnosis: failure?.diagnosis
            ))
            errorMessage = nil
        }
    }

    private func setCandidateReview(_ review: WorktreeIntegrationCandidateReviewState) {
        candidateReview = review
    }

    func prepareRollbackReview(expectedJobID: String) async throws -> ClientWorktreeRollbackState {
        guard let current = job, current.id == expectedJobID else {
            throw WorktreeManagementClientError(message: "任务已变化，请返回当前任务。", code: "JOB_STATE_CHANGED")
        }
        struct Envelope: Decodable { let job: WorktreeIntegrationJob; let rollback: ClientWorktreeRollbackPreview?; let rollbackState: String? }
        let result: Envelope = try await post("worktree-management/jobs/\(expectedJobID)/cancel-preview", body: [:])
        guard selection.repositoryId == current.repositoryId, job?.id == expectedJobID,
              result.job.id == expectedJobID, result.job.repositoryId == current.repositoryId,
              result.rollback == nil || result.rollback?.jobId == expectedJobID else {
            throw WorktreeManagementClientError(message: "仓库或任务已变化，请返回当前任务。", code: "JOB_STATE_CHANGED")
        }
        detailCache.removeValue(forKey: current.repositoryId)
        applyJob(result.job)
        return ClientWorktreeRollbackState(reported: result.rollbackState, status: result.job.status,
            phase: result.job.phase, preview: result.rollback, canResume: result.job.supports("resume"),
            diagnostic: result.job.error ?? result.job.diagnosticText)
    }

    func resumeRollbackReview(expectedJobID: String) async throws {
        guard job?.id == expectedJobID, !isMutating else {
            throw WorktreeManagementClientError(message: "任务已变化，请返回当前任务。", code: "JOB_STATE_CHANGED")
        }
        isMutating = true
        defer { isMutating = false }
        do {
            let result: WorktreeIntegrationJobEnvelope = try await post("worktree-management/jobs/\(expectedJobID)/resume", body: [:])
            guard job?.id == expectedJobID else { return }
            detailCache.removeValue(forKey: result.job.repositoryId)
            applyJob(result.job)
            errorMessage = nil
        } catch {
            ClientFailureDiagnostics.log(error, operation: "WorktreeManagementClient.resumeRollbackReview")
            errorMessage = error.localizedDescription
            throw error
        }
    }

    func confirmRollback(expectedJobID: String, reviewID: String, discardChanges: Bool,
                         includeAdditionalCommits: Bool) async throws {
        guard job?.id == expectedJobID, !isMutating else {
            throw WorktreeManagementClientError(message: "任务已变化，请刷新回滚范围。", code: "JOB_STATE_CHANGED")
        }
        isMutating = true
        defer { isMutating = false }
        let result: WorktreeIntegrationJobEnvelope = try await post("worktree-management/jobs/\(expectedJobID)/rollback",
            body: ["confirmed": true, "reviewId": reviewID, "discardChanges": discardChanges,
                   "includeAdditionalCommits": includeAdditionalCommits])
        guard job?.id == expectedJobID else { return }
        detailCache.removeValue(forKey: result.job.repositoryId)
        applyJob(result.job)
        if result.job.status != "canceled" {
            throw WorktreeManagementClientError(message: result.job.diagnosticText ?? result.job.error ?? "回滚未完成，请重新核对范围。", code: nil)
        }
        operationNotice = nil
        await refreshSelected()
    }

    func cancelIntegration(expectedJobID: String) async {
        guard !isMutating else {
            errorMessage = L10n("正在处理另一个 Worktree 操作，请稍后重试。")
            return
        }
        guard let current = job, current.id == expectedJobID else {
            errorMessage = L10n("任务状态已变化，请刷新并使用当前可用操作。")
            return
        }
        if ["completed", "canceled"].contains(current.status) {
            detailCache.removeValue(forKey: current.repositoryId)
            showStopResult(current)
            return
        }
        guard current.canCancel else {
            errorMessage = current.recovery?.message ?? L10n("任务状态已变化，请刷新并使用当前可用操作。")
            return
        }
        let repositoryID = selection.repositoryId
        isMutating = true
        errorMessage = nil
        operationNoticeTitle = "Stopping"
        operationNotice = L10n("Stopping after the current step reaches a safe point.")
        defer { isMutating = false }
        do {
            let envelope: WorktreeIntegrationJobEnvelope
            var rejection: WorktreeManagementClientError?
            do {
                envelope = try await post("worktree-management/jobs/\(current.id)/cancel", body: ["replan": false])
            } catch let failure as WorktreeManagementClientError where failure.code == "JOB_NOT_CANCELABLE" {
                // Older backends reject a stale completed-job cancellation.
                // Reconcile only that exact Job; do not rescan Git or retry a
                // mutation against whichever Job has since become current.
                envelope = try await get("worktree-management/jobs/\(current.id)")
                if !["completed", "canceled"].contains(envelope.job.status) { rejection = failure }
            }
            guard selection.repositoryId == repositoryID, job?.id == current.id else { return }
            guard envelope.job.id == current.id else {
                errorMessage = L10n("任务状态已变化，请刷新并使用当前可用操作。")
                return
            }
            detailCache.removeValue(forKey: current.repositoryId)
            applyJob(envelope.job)
            if let rejection { throw rejection }
            if let job { showStopResult(job) }
        } catch {
            ClientFailureDiagnostics.log(error, operation: "WorktreeManagementClient.cancelIntegration")
            guard selection.repositoryId == repositoryID, job?.id == current.id else { return }
            operationNotice = nil
            errorMessage = error.localizedDescription
        }
    }

    private func showStopResult(_ job: WorktreeIntegrationJob) {
        errorMessage = nil
        operationNoticeTitle = "Worktree operation completed"
        switch job.status {
        case "completed":
            operationNotice = L10n("合并已完成，无需取消。")
        case "canceled":
            operationNotice = L10n("Merge task stopped. Completed merges were kept.")
        case "cancellation_requested":
            operationNoticeTitle = "Stopping"
            operationNotice = L10n("Stopping after the current step reaches a safe point.")
        default:
            operationNotice = nil
            errorMessage = job.error ?? job.diagnosticText ?? L10n("The merge task could not be stopped. Refresh to see its current state.")
        }
    }

    func retryJob() async {
        guard let job else { return }
        guard job.status == "paused", job.supports("retry") else {
            errorMessage = job.recovery?.message ?? L10n("任务状态已变化，请刷新并使用当前可用操作。")
            return
        }
        await mutate {
            let envelope: WorktreeIntegrationJobEnvelope = try await self.post(
                "worktree-management/jobs/\(job.id)/retry",
                body: [:]
            )
            self.applyJob(envelope.job)
        }
    }

    @discardableResult
    func finishJobForFreshPreflight() async -> Bool {
        guard let job, job.supports("repreflight") else { return false }
        if job.status == "canceled" { return true }
        isMutating = true
        defer { isMutating = false }
        do {
            let envelope: WorktreeIntegrationJobEnvelope = try await post(
                "worktree-management/jobs/\(job.id)/cancel",
                body: ["replan": false]
            )
            self.applyJob(envelope.job)
            errorMessage = nil
            return envelope.job.status == "canceled"
        } catch {
            ClientFailureDiagnostics.log(error, operation: "WorktreeManagementClient.finishJobForFreshPreflight")
            errorMessage = error.localizedDescription
            await refreshSelected()
            return false
        }
    }

    @discardableResult
    func prepareCommitPolicyResolution() async -> Bool {
        guard let job, job.canHandleCommitPolicy else { return false }
        if job.isWaitingForCommitPolicyDecision { return true }
        isMutating = true
        defer { isMutating = false }
        do {
            let envelope: WorktreeIntegrationJobEnvelope = try await post(
                "worktree-management/jobs/\(job.id)/commit-policy-prepare",
                body: [:]
            )
            self.applyJob(envelope.job)
            errorMessage = nil
            return envelope.job.isWaitingForCommitPolicyDecision
        } catch {
            ClientFailureDiagnostics.log(error, operation: "WorktreeManagementClient.prepareCommitPolicyResolution")
            errorMessage = error.localizedDescription
            await refreshSelected()
            return false
        }
    }

    @discardableResult
    func resolveBlockedMarkdownAndContinue(
        decisions: [String: WorktreeCommitPolicyAction]
    ) async -> Bool {
        guard let job, let blocker = job.commitPolicyBlocker,
              job.isWaitingForCommitPolicyDecision else { return false }
        guard blocker.files.allSatisfy({ decisions[$0.path] != nil }) else {
            errorMessage = L10n("Choose an action for every Markdown file.")
            return false
        }
        isMutating = true
        defer { isMutating = false }
        do {
            let envelope: WorktreeIntegrationJobEnvelope = try await post(
                "worktree-management/jobs/\(job.id)/commit-policy-decisions",
                body: [
                    "blockerId": blocker.id,
                    "version": blocker.version,
                    "decisions": blocker.files.map { file in
                        ["path": file.path, "action": decisions[file.path]!.rawValue]
                    }
                ]
            )
            self.applyJob(envelope.job)
            errorMessage = nil
            return true
        } catch {
            ClientFailureDiagnostics.log(error, operation: "WorktreeManagementClient.resolveBlockedMarkdownAndContinue")
            errorMessage = error.localizedDescription
            await refreshSelected()
            return false
        }
    }

    @discardableResult
    func resolveCommitPolicyResidue(
        decisions: [String: WorktreeCommitPolicyResidueAction]
    ) async -> Bool {
        guard let job, let residue = job.commitPolicyResidue,
              job.canResolveCommitPolicyResidue else { return false }
        guard residue.paths.allSatisfy({ decisions[$0] != nil }) else {
            errorMessage = L10n("Choose a recovery action for every Markdown file.")
            return false
        }
        isMutating = true
        defer { isMutating = false }
        do {
            let envelope: WorktreeIntegrationJobEnvelope = try await post(
                "worktree-management/jobs/\(job.id)/commit-policy-residue",
                body: [
                    "decisions": residue.paths.map { path in
                        ["path": path, "action": decisions[path]!.rawValue]
                    }
                ]
            )
            self.applyJob(envelope.job)
            errorMessage = nil
            return true
        } catch {
            ClientFailureDiagnostics.log(error, operation: "WorktreeManagementClient.resolveCommitPolicyResidue")
            errorMessage = error.localizedDescription
            await refreshSelected()
            return false
        }
    }

    func resolveConflictWithAgent() async {
        guard let job, job.hasMergeConflict,
              job.currentConflictResolution?.status != "running" else { return }
        isMutating = true
        defer { isMutating = false }
        do {
            let envelope: WorktreeIntegrationJobEnvelope = try await post(
                "worktree-management/jobs/\(job.id)/resolve-conflict",
                body: [:]
            )
            self.applyJob(envelope.job)
            errorMessage = nil
            if remote == nil { await AppStateSyncController.shared.refreshSnapshot() }
        } catch {
            ClientFailureDiagnostics.log(error, operation: "WorktreeManagementClient.resolveConflictWithAgent")
            errorMessage = error.localizedDescription
            await refreshSelected()
        }
    }

    @discardableResult
    func pollJob() async -> Bool {
        guard let current = job, current.shouldPoll else { return false }
        do {
            let envelope: WorktreeIntegrationJobEnvelope = try await get(
                "worktree-management/jobs/\(current.id)"
            )
            guard !Task.isCancelled, job?.id == current.id, selection.repositoryId == envelope.job.repositoryId,
                  envelope.job.id == current.id, !rejectsJobSnapshot(envelope.job) else { return false }
            if remote == nil, let notification = envelope.job.notification { OperationNotificationManager.shared.observe(notification) }
            let changed = envelope.job != current
            if changed { applyJob(envelope.job) }
            if !envelope.job.shouldPoll { await refreshSelected() }
            if current.status == "cancellation_requested", let job, job.id == current.id, !job.shouldPoll {
                showStopResult(job)
            }
            return changed
        } catch let failure as WorktreeManagementClientError where failure.code == "INTEGRATION_JOB_NOT_FOUND" {
            guard job?.id == current.id else { return false }
            job = nil
            if current.status == "cancellation_requested" {
                operationNoticeTitle = "Worktree operation completed"
                operationNotice = L10n("Merge task stopped. Completed merges were kept.")
            }
            await refreshSelected()
            return true
        } catch {
            ClientFailureDiagnostics.log(error, operation: "WorktreeManagementClient.pollJob")
            errorMessage = error.localizedDescription
            return false
        }
    }

    func dismissError() { errorMessage = nil }
    func dismissOperationNotice() { operationNotice = nil }
    func dismissCleanupResult() { cleanupResult = nil }

    private func loadRepository(
        _ id: String,
        force: Bool = false,
        presentsLoadingState: Bool = true
    ) async {
        let cached = !force ? detailCache[id] : nil
        if let cached {
            apply(cached, repositoryId: id)
            if now().timeIntervalSince(cached.loadedAt) < cacheLifetime {
                let metrics = WorktreeLoadMetrics(
                    repositoryId: id,
                    repositoryListMilliseconds: repositoryListMilliseconds,
                    detailMilliseconds: 0,
                    serviceMilliseconds: 0,
                    listAvailableMilliseconds: repositoryListMilliseconds,
                    cacheHit: true
                )
                lastLoadMetrics = metrics
                log(metrics)
                return
            }
        }
        detailGeneration &+= 1
        let generation = detailGeneration
        let startedAt = now()
        let blocksVisibleContent = presentsLoadingState && cached == nil && detail?.repository.id != id
        if blocksVisibleContent { listLoadState = .loading }
        if blocksVisibleContent { isLoading = true }
        defer {
            if blocksVisibleContent, generation == detailGeneration { isLoading = false }
        }
        do {
            var response: ManagedRepositoryDetail = try await get(
                "worktree-management/repositories/\(id)",
                queryItems: force ? [URLQueryItem(name: "forceFresh", value: "true")] : []
            )
            guard generation == detailGeneration, selection.repositoryId == id else { return }
            if detail?.repository.id != id {
                detail = response
                selection.reconcile(repositories: repositories, worktrees: response.inventory.worktrees)
                listLoadState = .loaded
            }
            async let serviceRequest: RepositoryDevelopmentServiceStatus? = try? get("repositories/\(id)/development-service")
            async let branchRequest: ManagedBranchInventory = get("worktree-management/repositories/\(id)/branches")
            do { response.inventory.applyBranchInventory(try await branchRequest) }
            catch { response.inventory.branchInventoryError = error.localizedDescription }
            let detailMilliseconds = milliseconds(since: startedAt)
            guard generation == detailGeneration, selection.repositoryId == id else { return }
            applyJob(response.latestJob)
            // An earlier inventory read must not cache an older Job over a
            // terminal event that arrived while that read was in flight.
            response = ManagedRepositoryDetail(repository: response.repository, inventory: response.inventory, latestJob: job)
            detail = response
            selection.reconcile(repositories: repositories, worktrees: response.inventory.worktrees)
            listLoadState = .loaded
            errorMessage = nil
            detailCache[id] = CachedRepositoryDetail(
                detail: response,
                repositoryStatus: repositoryStatus,
                loadedAt: now()
            )
            scheduleGitHubPushInspection()
            let refreshedRepositoryStatus = await serviceRequest
            let serviceMilliseconds = milliseconds(since: startedAt)
            guard generation == detailGeneration, selection.repositoryId == id else { return }
            repositoryStatus = refreshedRepositoryStatus
            let refreshedDetail = detail.flatMap { current in
                current.repository.id == id ? current : nil
            } ?? response
            let cached = CachedRepositoryDetail(
                detail: refreshedDetail,
                repositoryStatus: refreshedRepositoryStatus,
                loadedAt: now()
            )
            detailCache[id] = cached
            let metrics = WorktreeLoadMetrics(
                repositoryId: id,
                repositoryListMilliseconds: repositoryListMilliseconds,
                detailMilliseconds: detailMilliseconds,
                serviceMilliseconds: serviceMilliseconds,
                listAvailableMilliseconds: repositoryListMilliseconds + detailMilliseconds,
                cacheHit: false
            )
            lastLoadMetrics = metrics
            log(metrics)
        } catch {
            ClientFailureDiagnostics.log(error, operation: "WorktreeManagementClient.loadRepository")
            guard !Self.isCancellation(error) else { return }
            guard generation == detailGeneration else { return }
            if detail?.repository.id != id {
                detail = nil
                repositoryStatus = nil
                job = nil
                let entries = repositories.first { $0.id == id }?.worktreeEntries ?? []
                if !entries.contains(where: { $0.id == selection.worktreeId }) { selection.worktreeId = nil }
            }
            errorMessage = error.localizedDescription
            listLoadState = .failed(error.localizedDescription)
        }
    }

    private func apply(_ cached: CachedRepositoryDetail, repositoryId: String) {
        guard selection.repositoryId == repositoryId else { return }
        detail = cached.detail
        repositoryStatus = cached.repositoryStatus
        applyJob(cached.detail.latestJob)
        selection.reconcile(repositories: repositories, worktrees: cached.detail.inventory.worktrees)
        listLoadState = .loaded
        errorMessage = nil
        scheduleGitHubPushInspection()
    }

    private func applyJob(_ nextJob: WorktreeIntegrationJob?) {
        guard !rejectsJobSnapshot(nextJob) else { return }
        job = nextJob
    }

    private func rejectsJobSnapshot(_ next: WorktreeIntegrationJob?) -> Bool {
        guard let current = job, current.repositoryId == selection.repositoryId else { return false }
        guard let next else { return true }
        guard current.repositoryId == next.repositoryId else { return false }
        if current.id != next.id { return current.createdAt > next.createdAt }
        return current.updatedAt > next.updatedAt
            || (["completed", "canceled"].contains(current.status)
                && !["completed", "canceled"].contains(next.status))
    }

    private func scheduleGitHubPushInspection() {
        gitHubPushInspectionTask?.cancel()
        guard let detail, detail.inventory.branches == nil, let repositoryId = selection.repositoryId,
              let worktreeId = selection.worktreeId,
              let tree = detail.inventory.worktrees.first(where: { $0.worktreeId == worktreeId }),
              tree.gitHubPush == nil else {
            return
        }
        gitHubPushInspectionTask = Task { [weak self] in
            await self?.loadGitHubPushStatus(repositoryId: repositoryId, worktreeId: worktreeId)
        }
    }

    private func loadGitHubPushStatus(repositoryId: String, worktreeId: String) async {
        inspectingGitHubPushWorktreeIds.insert(worktreeId)
        defer { inspectingGitHubPushWorktreeIds.remove(worktreeId) }
        do {
            let envelope: ManagedWorktreeGitHubPushEnvelope = try await get(
                "worktree-management/repositories/\(repositoryId)/worktrees/\(worktreeId)/github-push-status"
            )
            guard !Task.isCancelled,
                  envelope.repositoryId == repositoryId,
                  envelope.worktreeId == worktreeId,
                  detail?.repository.id == repositoryId,
                  let index = detail?.inventory.worktrees.firstIndex(where: {
                      $0.worktreeId == worktreeId
                  }) else { return }
            detail?.inventory.worktrees[index].gitHubPush = envelope.gitHubPush
            if let detail, let cached = detailCache[repositoryId] {
                detailCache[repositoryId] = CachedRepositoryDetail(
                    detail: detail,
                    repositoryStatus: cached.repositoryStatus,
                    loadedAt: cached.loadedAt
                )
            }
        } catch {
            ClientFailureDiagnostics.log(error, operation: "WorktreeManagementClient.loadGitHubPushStatus")
            guard !Self.isCancellation(error) else { return }
        }
    }

    private func milliseconds(since start: Date) -> Int {
        max(0, Int(now().timeIntervalSince(start) * 1_000))
    }

    private func log(_ metrics: WorktreeLoadMetrics) {
        logger.info(
            "repository=\(metrics.repositoryId, privacy: .public) cacheHit=\(metrics.cacheHit) repositoriesMs=\(metrics.repositoryListMilliseconds) detailMs=\(metrics.detailMilliseconds) serviceMs=\(metrics.serviceMilliseconds) listAvailableMs=\(metrics.listAvailableMilliseconds)"
        )
    }

    private func mutate(category: OperationNotificationCategory? = nil, name: String = "Worktree operation", repositoryID: String? = nil, _ operation: () async throws -> Void) async {
        isMutating = true
        defer { isMutating = false }
        do {
            try await operation()
            if let category { complete(.init(category: category, outcome: .succeeded, name: name, repositoryID: repositoryID)) }
            errorMessage = nil
        } catch {
            ClientFailureDiagnostics.log(error, operation: "WorktreeManagementClient.mutate")
            if let category, !Self.isCancellation(error) { complete(.init(category: category, outcome: OperationNotificationOutcome.errorOutcome(error), name: name, repositoryID: repositoryID)) }
            errorMessage = error.localizedDescription
        }
    }

    func worktreeChanges(repositoryId: String, worktreeId: String, file: String?) async throws -> WorktreeDiffResponse {
        try await get("worktree-management/repositories/\(repositoryId)/worktrees/\(worktreeId)/diff",
                      queryItems: file.map { [URLQueryItem(name: "path", value: $0)] } ?? [])
    }

    func localState(repositoryId: String, worktreeId: String, repair: Bool = false) async throws -> ClientProjectLocalState {
        let path = "worktree-management/repositories/\(repositoryId)/worktrees/\(worktreeId)/local-state"
        if repair { return try await post(path, body: [:]) }
        return try await get(path)
    }

    private func get<Response: Decodable>(
        _ path: String,
        queryItems: [URLQueryItem] = []
    ) async throws -> Response {
        try await request(path, method: "GET", body: nil, queryItems: queryItems)
    }

    private func post<Response: Decodable>(_ path: String, body: [String: Any]) async throws -> Response {
        try await request(path, method: "POST", body: JSONSerialization.data(withJSONObject: body))
    }

    /// Translate the desktop paths to the existing paired-device operations.
    /// The target is always the transport captured for this management page.
    static func devicePath(_ path: String) throws -> [String] {
        var parts = path.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        if parts.first == "worktree-management" { parts.removeFirst() }
        guard ["repositories", "jobs"].contains(parts.first ?? ""),
              !parts.contains(where: { $0.isEmpty || $0 == "." || $0 == ".." }) else {
            throw ClientConnectionError.outsideEndpoint
        }
        if parts.first == "jobs", parts.count == 3 { parts.insert("actions", at: 2) }
        if parts.count == 5, parts[2] == "worktrees", parts.last == "git-operation" {
            parts[2] = "workspaces"
            parts.insert("actions", at: 4)
        }
        return ["client", "v1", "worktrees"] + parts
    }

    private func request<Response: Decodable>(
        _ path: String,
        method: String,
        body: Data?,
        queryItems: [URLQueryItem] = []
    ) async throws -> Response {
        guard accessIsCurrent?() != false else { throw ClientConnectionError.invalidCredential }
        let pathURL: URL
        if let remote {
            guard remote.workspaceScope != nil,
                  let url = try remote.endpoint.request(path: Self.devicePath(path)).url else {
                throw ClientConnectionError.invalidCredential
            }
            pathURL = url
        } else { pathURL = baseURL.appending(path: path) }
        var components = URLComponents(url: pathURL, resolvingAgainstBaseURL: false)
        if !queryItems.isEmpty {
            components?.queryItems = queryItems
            // URLSearchParams on the backend decodes a literal plus as a space.
            let encoded = components?.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
            components?.percentEncodedQuery = encoded
        }
        guard let url = components?.url else { throw URLError(.badURL) }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = body
        if let remote {
            do {
                let (data, _) = try await remote.data(for: request)
                return try decoder.decode(Response.self, from: data)
            } catch let failure as ClientServiceFailure {
                let message = ClientWorktreeBusyContext.failureMessage(code: failure.code, context: failure.busyContext, localize: L10n)
                    ?? failure.message ?? failure.code
                throw WorktreeManagementClientError(message: message, code: failure.code,
                    candidateDiff: failure.candidateDiff, diagnosis: failure.diagnosis, busyContext: failure.busyContext)
            }
        }
        let (data, response) = try await session.data(for: request)
        if let http = response as? HTTPURLResponse, http.statusCode >= 400 {
            let envelope = try? decoder.decode(WorktreeManagementErrorEnvelope.self, from: data)
            let code = envelope?.code
            let message = code.flatMap {
                ClientWorktreeBusyContext.failureMessage(code: $0, context: envelope?.busyContext, localize: L10n)
            } ?? envelope?.error ?? L10nFormat("本地服务暂时无法完成请求（HTTP %lld）。请刷新状态后再检查。", Int64(http.statusCode))
            throw WorktreeManagementClientError(
                message: message,
                code: code,
                candidate: envelope?.candidate,
                candidateDiff: envelope?.diff,
                diagnosis: envelope?.diagnosis,
                busyContext: envelope?.busyContext,
                commitPolicyBlocker: envelope?.commitPolicyBlocker,
                commitReviewId: envelope?.commitReviewId
            )
        }
        return try decoder.decode(Response.self, from: data)
    }

    private static func isCancellation(_ error: Error) -> Bool {
        if error is CancellationError { return true }
        return (error as? URLError)?.code == .cancelled
    }

    private static let deletionBlockerCodes: Set<String> = [
        "MAIN_WORKTREE", "WORKTREE_UNAVAILABLE", "WORKTREE_LOCKED", "WORKTREE_PRUNABLE",
        "GIT_OPERATION_IN_PROGRESS", "UNRESOLVED_CONFLICTS", "UNCOMMITTED_CHANGES",
        "NOT_MERGED_INTO_MAIN", "WORKTREE_BRANCH_AMBIGUOUS", "TASK_ASSOCIATED",
        "WORKTREE_IN_USE"
    ]
}

private struct CachedRepositoryDetail {
    let detail: ManagedRepositoryDetail
    let repositoryStatus: RepositoryDevelopmentServiceStatus?
    let loadedAt: Date
}

private struct WorktreeActionAcknowledgement: Decodable {}

private struct RepositoryWorkspaceActionEnvelope<Result: Decodable>: Decodable {
    let result: Result
}

private struct WorktreeCommitMessageResult: Decodable {
    let commitMessage: String
}

private struct WorktreeManagementErrorEnvelope: Decodable {
    let error: String
    let code: String?
    let candidate: WorktreeIntegrationCandidate?
    let diff: WorktreeIntegrationCandidateDiff?
    let diagnosis: WorktreeDeliveryDiagnosis?
    let busyContext: ClientWorktreeBusyContext?
    let commitPolicyBlocker: WorktreeCommitPolicyBlocker?
    let commitReviewId: String?
}

private struct WorktreeManagementClientError: LocalizedError {
    let message: String
    let code: String?
    var candidate: WorktreeIntegrationCandidate? = nil
    var candidateDiff: WorktreeIntegrationCandidateDiff? = nil
    var diagnosis: WorktreeDeliveryDiagnosis? = nil
    var busyContext: ClientWorktreeBusyContext? = nil
    var commitPolicyBlocker: WorktreeCommitPolicyBlocker? = nil
    var commitReviewId: String? = nil
    var errorDescription: String? { code.map { "\(message) (\($0))" } ?? message }
}

enum IndividualWorktreeAction: String, Hashable {
    case commit = "Commit Changes"
    case sync = "Synchronize with main"
    case merge = "Merge into main"
    case restart = "Restart service"
}
