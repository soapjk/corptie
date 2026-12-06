import Foundation
import CorptieClientCore

struct RepositoryWorktreeIntegrationLaunchGate: Equatable {
    private(set) var isRunning = false

    mutating func begin() -> Bool {
        guard !isRunning else { return false }
        isRunning = true
        return true
    }

    mutating func finish() { isRunning = false }
}

/// Worktree and project-service commands share one in-flight and confirmation lifecycle.
@MainActor
final class RepositoryWorkspaceCommandController: ObservableObject {
    @Published private(set) var worktreeCommitReviewPrompt: WorktreeCommitReviewPrompt?
    struct GitEffectReview: Identifiable {
        let id: String   // sessionID + worktreeID
        let sessionID: String
        let worktreeID: String
    }
    @Published private(set) var gitEffectReview: GitEffectReview?
    @Published private(set) var unresolvedGitEffects: [ClientGitWorkspaceEffect] = []
    @Published private(set) var gitEffectReviewBusy = false
    @Published private(set) var gitEffectReviewError: String?
    private var pendingProtectedWorktreeAction: (
        worktree: RepositoryWorktreeStatus, action: String, body: [String: Any]
    )?
    private var completedWorktreeIntegrationGate = RepositoryWorktreeIntegrationLaunchGate()

    private let baseURL: URL
    private let workspaceActionAPI: RepositoryWorkspaceActionAPI
    private let workspaceStatusController: RepositoryWorkspaceStatusController
    private let supplementary: SessionSupplementaryDataController
    private let commands: SessionCommandController
    private let currentSession: () -> TaskSession?
    private let repositoryID: (TaskSession) -> String?
    private let onCreatedSession: (TaskSession) -> Void
    private let closeDetail: () -> Void
    private let currentError: () -> String?
    private let reportError: (String?) -> Void
    private let errorMessage: (Data) -> String?

    private var selectedSession: TaskSession? { currentSession() }
    private var selectedRepositoryIntegrationStatus: RepositoryIntegrationStatusResponse? {
        get { supplementary.selectedRepositoryIntegrationStatus }
        set { supplementary.selectedRepositoryIntegrationStatus = newValue }
    }
    private var workspaceRecoveryStatus: WorkspaceRecoveryStatus? {
        get { supplementary.workspaceRecoveryStatus }
        set { supplementary.workspaceRecoveryStatus = newValue }
    }
    private var isLoadingRepositoryWorktrees: Bool {
        get { supplementary.isLoadingRepositoryWorktrees }
        set { supplementary.isLoadingRepositoryWorktrees = newValue }
    }
    private var repositoryWorktreeActionError: String? {
        get { commands.repositoryWorktreeActionError }
        set { commands.repositoryWorktreeActionError = newValue }
    }
    private var repositoryWorktreeActionIds: Set<String> {
        get { commands.repositoryWorktreeActionIds }
        set { commands.repositoryWorktreeActionIds = newValue }
    }
    private var isCleaningMergedRepositoryWorktrees: Bool {
        get { commands.isCleaningMergedRepositoryWorktrees }
        set { commands.isCleaningMergedRepositoryWorktrees = newValue }
    }
    private var isIntegratingCompletedWorktrees: Bool {
        get { commands.isIntegratingCompletedWorktrees }
        set { commands.isIntegratingCompletedWorktrees = newValue }
    }
    private var isCreatingIntegrationConflictCorptieTask: Bool {
        get { commands.isCreatingIntegrationConflictCorptieTask }
        set { commands.isCreatingIntegrationConflictCorptieTask = newValue }
    }
    private var isRecoveringWorkspace: Bool {
        get { commands.isRecoveringWorkspace }
        set { commands.isRecoveringWorkspace = newValue }
    }
    private var isGeneratingWorktreeCommitMessage: Bool {
        get { commands.isGeneratingWorktreeCommitMessage }
        set { commands.isGeneratingWorktreeCommitMessage = newValue }
    }
    private var sendStatusMessage: String? {
        get { commands.sendStatusMessage }
        set { commands.sendStatusMessage = newValue }
    }
    private var lastError: String? {
        get { currentError() }
        set { reportError(newValue) }
    }

    init(baseURL: URL, workspaceActionAPI: RepositoryWorkspaceActionAPI,
         workspaceStatusController: RepositoryWorkspaceStatusController,
         supplementary: SessionSupplementaryDataController, commands: SessionCommandController,
         currentSession: @escaping () -> TaskSession?, repositoryID: @escaping (TaskSession) -> String?,
         onCreatedSession: @escaping (TaskSession) -> Void, closeDetail: @escaping () -> Void,
         currentError: @escaping () -> String?, reportError: @escaping (String?) -> Void,
         errorMessage: @escaping (Data) -> String?) {
        self.baseURL = baseURL
        self.workspaceActionAPI = workspaceActionAPI
        self.workspaceStatusController = workspaceStatusController
        self.supplementary = supplementary
        self.commands = commands
        self.currentSession = currentSession
        self.repositoryID = repositoryID
        self.onCreatedSession = onCreatedSession
        self.closeDetail = closeDetail
        self.currentError = currentError
        self.reportError = reportError
        self.errorMessage = errorMessage
    }

    private func repositoryId(for session: TaskSession) -> String? { repositoryID(session) }
    private func loadRepositoryWorktreeStatus(for session: TaskSession) async {
        await workspaceStatusController.loadRepositoryWorktreeStatus(for: session)
    }
    private func loadWorkspaceStatus(for session: TaskSession) async {
        await workspaceStatusController.loadWorkspaceStatus(for: session)
    }
    func refreshWorkspaceRecoveryStatus(for session: TaskSession) async {
        await loadWorkspaceRecoveryStatus(for: session)
    }
    func clearWorktreeCommitReview() {
        worktreeCommitReviewPrompt = nil
        pendingProtectedWorktreeAction = nil
    }
    func dismissRepositoryWorktreeActionError() { repositoryWorktreeActionError = nil }
    func recordRepositoryWorktreeActionError(_ message: String) {
        repositoryWorktreeActionError = message
        lastError = message
    }
    private func beginRepositoryWorktreeAction() {
        repositoryWorktreeActionError = nil
        lastError = nil
    }

    func integrateCompletedWorktrees() {
        guard completedWorktreeIntegrationGate.begin() else {
            recordRepositoryWorktreeActionError(L10n("Worktree integration is already running."))
            return
        }
        guard let session = selectedSession else {
            completedWorktreeIntegrationGate.finish()
            recordRepositoryWorktreeActionError(L10n("Select a Session before starting Worktree integration."))
            return
        }
        guard let repositoryId = repositoryId(for: session) else {
            completedWorktreeIntegrationGate.finish()
            recordRepositoryWorktreeActionError(L10n("The selected Session is not attached to a repository workspace."))
            return
        }
        guard let projectId = session.projectId?.trimmingCharacters(in: .whitespacesAndNewlines),
              !projectId.isEmpty else {
            completedWorktreeIntegrationGate.finish()
            recordRepositoryWorktreeActionError(L10n("The selected Session is not attached to a Project."))
            return
        }
        beginRepositoryWorktreeAction()
        isIntegratingCompletedWorktrees = true
        Task {
            defer {
                completedWorktreeIntegrationGate.finish()
                isIntegratingCompletedWorktrees = false
            }
            do {
                var request = URLRequest(url: baseURL.appending(
                    path: "repositories/\(repositoryId)/projects/\(projectId)/integrations"
                ))
                request.httpMethod = "POST"
                request.setValue("application/json", forHTTPHeaderField: "content-type")
                request.httpBody = Data("{}".utf8)
                let (data, response) = try await URLSession.shared.data(for: request)
                guard let httpResponse = response as? HTTPURLResponse,
                      (200..<300).contains(httpResponse.statusCode) else {
                    throw BackendError.message(
                        errorMessage(data) ?? L10n("Could not integrate completed Worktrees.")
                    )
                }
                selectedRepositoryIntegrationStatus = try JSONDecoder().decode(
                    RepositoryIntegrationStatusResponse.self,
                    from: data
                )
                let counts = selectedRepositoryIntegrationStatus?.latestRun?.counts
                OperationNotificationManager.shared.complete(.init(category: .worktree,
                    outcome: (counts?.conflicts ?? 0) > 0 ? .attention : ((counts?.failed ?? 0) > 0 ? .partial : .succeeded),
                    name: "Worktree integration", summary: L10nFormat("Integrated %d; conflicts %d; failed %d", counts?.integrated ?? 0, counts?.conflicts ?? 0, counts?.failed ?? 0),
                    repositoryID: repositoryId))
                sendStatusMessage = L10nFormat(
                    "Integrated %d Worktrees; %d have conflicts; %d failed",
                    counts?.integrated ?? 0,
                    counts?.conflicts ?? 0,
                    counts?.failed ?? 0
                )
                if let failed = counts?.failed, failed > 0 {
                    recordRepositoryWorktreeActionError(L10nFormat(
                        "Integration finished with %d failed Worktrees. Review the failure details below.",
                        failed
                    ))
                }
                await loadRepositoryWorktreeStatus(for: session)
            } catch {
                OperationNotificationManager.shared.complete(.init(category: .worktree, outcome: OperationNotificationOutcome.errorOutcome(error), name: "Worktree integration", repositoryID: repositoryId))
                recordRepositoryWorktreeActionError(error.localizedDescription)
            }
        }
    }

    func createIntegrationConflictCorptieTask(runId: String, roleId: String, title: String? = nil) {
        guard let session = selectedSession,
              let repositoryId = repositoryId(for: session),
              let projectId = session.projectId,
              !isCreatingIntegrationConflictCorptieTask else { return }
        Task {
            beginRepositoryWorktreeAction()
            isCreatingIntegrationConflictCorptieTask = true
            defer { isCreatingIntegrationConflictCorptieTask = false }
            do {
                var request = URLRequest(url: baseURL.appending(
                    path: "repositories/\(repositoryId)/projects/\(projectId)/integrations/\(runId)/conflict-task"
                ))
                request.httpMethod = "POST"
                request.setValue("application/json", forHTTPHeaderField: "content-type")
                var body: [String: Any] = ["agentId": roleId]
                if let title, !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    body["title"] = title
                }
                request.httpBody = try JSONSerialization.data(withJSONObject: body)
                let (data, response) = try await URLSession.shared.data(for: request)
                guard let httpResponse = response as? HTTPURLResponse,
                      (200..<300).contains(httpResponse.statusCode) else {
                    throw BackendError.message(
                        errorMessage(data) ?? L10n("Could not create the conflict-resolution CorptieTask.")
                    )
                }
                let result = try JSONDecoder().decode(
                    RepositoryIntegrationConflictCorptieTaskResponse.self,
                    from: data
                )
                if var current = selectedRepositoryIntegrationStatus {
                    current = RepositoryIntegrationStatusResponse(
                        repositoryId: current.repositoryId,
                        project: current.project,
                        mainHeadOid: current.mainHeadOid,
                        eligibleWorktrees: current.eligibleWorktrees,
                        excludedWorktrees: current.excludedWorktrees,
                        eligibleAgents: current.eligibleAgents,
                        latestRun: result.run
                    )
                    selectedRepositoryIntegrationStatus = current
                }
                if let createdSession = result.session {
                    onCreatedSession(createdSession)
                }
                sendStatusMessage = result.reused
                    ? L10n("Opened the existing conflict-resolution CorptieTask")
                    : L10n("Created and started the conflict-resolution CorptieTask")
            } catch {
                ClientFailureDiagnostics.log(error, operation: "ProjectWorkspaceCommandController." + #function)
                recordRepositoryWorktreeActionError(error.localizedDescription)
            }
        }
    }

    private func loadWorkspaceRecoveryStatus(for session: TaskSession) async {
        await workspaceStatusController.loadWorkspaceRecoveryStatus(for: session)
    }

    func recoverSelectedWorkspace(action: String, targetWorktreeId: String? = nil) {
        guard let session = selectedSession, !isRecoveringWorkspace else { return }
        Task {
            isRecoveringWorkspace = true
            lastError = nil
            defer { isRecoveringWorkspace = false }
            do {
                try await workspaceActionAPI.recover(
                    sessionID: session.id, action: action, targetWorktreeID: targetWorktreeId
                )
                workspaceRecoveryStatus = nil
                sendStatusMessage = action == "rebuild"
                    ? L10n("Workspace rebuilt")
                    : L10n("Session switched to an available Worktree")
                await loadWorkspaceStatus(for: session)
            } catch {
                ClientFailureDiagnostics.log(error, operation: "ProjectWorkspaceCommandController." + #function)
                lastError = error.localizedDescription
                await loadWorkspaceRecoveryStatus(for: session)
            }
        }
    }

    func initializeRepositoryToolset(update: Bool = false) {
        guard let session = selectedSession,
              let repositoryId = repositoryId(for: session) else { return }
        let action = update ? "update" : "initialize"
        Task {
            beginRepositoryWorktreeAction()
            isLoadingRepositoryWorktrees = true
            defer { isLoadingRepositoryWorktrees = false }
            do {
                try await workspaceActionAPI.serviceAction(
                    repositoryID: repositoryId, action: action,
                    fallback: L10n("Could not initialize repository tools.")
                )
                sendStatusMessage = update
                    ? L10n("Repository tools update started")
                    : L10n("Repository tools initialization started")
                try? await Task.sleep(for: .seconds(1))
                await loadRepositoryWorktreeStatus(for: session)
            } catch {
                ClientFailureDiagnostics.log(error, operation: "ProjectWorkspaceCommandController." + #function)
                recordRepositoryWorktreeActionError(error.localizedDescription)
            }
        }
    }

    func runRepositoryServiceAction(_ action: String) {
        guard let session = selectedSession,
              let repositoryId = repositoryId(for: session) else { return }
        let actionId = "service:\(action)"
        Task {
            beginRepositoryWorktreeAction()
            repositoryWorktreeActionIds.insert(actionId)
            defer { repositoryWorktreeActionIds.remove(actionId) }
            do {
                try await workspaceActionAPI.serviceAction(
                    repositoryID: repositoryId, action: action,
                    fallback: L10n("Repository service action failed.")
                )
                OperationNotificationManager.shared.complete(.init(category: .developmentService, outcome: .succeeded, name: "Development service operation", repositoryID: repositoryId))
                await loadRepositoryWorktreeStatus(for: session)
            } catch {
                OperationNotificationManager.shared.complete(.init(category: .developmentService, outcome: OperationNotificationOutcome.errorOutcome(error), name: "Development service operation", repositoryID: repositoryId))
                recordRepositoryWorktreeActionError(error.localizedDescription)
            }
        }
    }

    func selectRepositoryServiceProfile(_ profileId: String) {
        guard let session = selectedSession,
              let repositoryId = repositoryId(for: session) else { return }
        let actionId = "service:profile"
        Task {
            beginRepositoryWorktreeAction()
            repositoryWorktreeActionIds.insert(actionId)
            defer { repositoryWorktreeActionIds.remove(actionId) }
            do {
                try await workspaceActionAPI.serviceAction(
                    repositoryID: repositoryId, action: "profile", body: ["profileId": profileId],
                    fallback: L10n("Could not update the service profile.")
                )
                await loadRepositoryWorktreeStatus(for: session)
            } catch {
                ClientFailureDiagnostics.log(error, operation: "ProjectWorkspaceCommandController." + #function)
                recordRepositoryWorktreeActionError(error.localizedDescription)
            }
        }
    }

    func mergeRepositoryWorktree(_ worktree: RepositoryWorktreeStatus, restartService: Bool) {
        performProtectedRepositoryWorktreeAction(
            worktree,
            action: "merge",
            body: ["restartService": restartService]
        )
    }

    func restartRepositoryService(from worktree: RepositoryWorktreeStatus) {
        performRepositoryWorktreeAction(
            worktree,
            action: "restart",
            body: [:]
        )
    }

    func commitRepositoryWorktreeChanges(_ worktree: RepositoryWorktreeStatus) {
        performProtectedRepositoryWorktreeAction(worktree, action: "commit", body: [:])
    }

    private func performProtectedRepositoryWorktreeAction(
        _ worktree: RepositoryWorktreeStatus,
        action: String,
        body: [String: Any]
    ) {
        let actionMayCommit = action == "commit"
            || action == "merge"
            || action == "complete"
            || (action == "operate" && body["mergeIntoMain"] as? Bool == true)
        guard worktree.dirty == true, actionMayCommit else {
            performRepositoryWorktreeAction(worktree, action: action, body: body)
            return
        }
        guard let session = selectedSession else { return }
        Task {
            beginRepositoryWorktreeAction()
            repositoryWorktreeActionIds.insert(worktree.worktreeId)
            defer { repositoryWorktreeActionIds.remove(worktree.worktreeId) }
            do {
                var request = URLRequest(url: baseURL.appending(
                    path: "sessions/\(session.id)/repository-worktrees/\(worktree.worktreeId)/commit-prepare"
                ))
                request.httpMethod = "POST"
                request.setValue("application/json", forHTTPHeaderField: "content-type")
                request.httpBody = Data("{}".utf8)
                let (data, response) = try await URLSession.shared.data(for: request)
                guard let httpResponse = response as? HTTPURLResponse,
                      (200..<300).contains(httpResponse.statusCode) else {
                    throw BackendError.message(errorMessage(data) ?? L10n("Could not inspect commit contents."))
                }
                let protection = try JSONDecoder().decode(GitCommitProtectionStatus.self, from: data)
                pendingProtectedWorktreeAction = (worktree, action, body)
                worktreeCommitReviewPrompt = WorktreeCommitReviewPrompt(
                    worktree: worktree,
                    protection: protection,
                    operation: Self.commitReviewOperation(for: action)
                )
            } catch {
                ClientFailureDiagnostics.log(error, operation: "ProjectWorkspaceCommandController." + #function)
                recordRepositoryWorktreeActionError(error.localizedDescription)
            }
        }
    }

    func confirmProtectedWorktreeCommit(
        commitMessage: String,
        decision: String,
        neverRemindPrivateFiles: Bool
    ) {
        guard worktreeCommitReviewPrompt != nil,
              let pending = pendingProtectedWorktreeAction else { return }
        worktreeCommitReviewPrompt = nil
        pendingProtectedWorktreeAction = nil
        var body = pending.body
        body["commitMessage"] = commitMessage
        body["privateFilesDecision"] = decision
        body["neverRemindPrivateFiles"] = neverRemindPrivateFiles
        performRepositoryWorktreeAction(
            pending.worktree,
            action: pending.action,
            body: body
        )
    }

    func cancelProtectedWorktreeCommit() {
        worktreeCommitReviewPrompt = nil
        pendingProtectedWorktreeAction = nil
    }

    func generateWorktreeCommitMessage() async -> String? {
        guard let session = selectedSession,
              let prompt = worktreeCommitReviewPrompt,
              !isGeneratingWorktreeCommitMessage else { return nil }
        isGeneratingWorktreeCommitMessage = true
        beginRepositoryWorktreeAction()
        defer { isGeneratingWorktreeCommitMessage = false }
        do {
            var request = URLRequest(url: baseURL.appending(
                path: "sessions/\(session.id)/repository-worktrees/\(prompt.worktree.worktreeId)/commit-message"
            ))
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "content-type")
            request.httpBody = Data("{}".utf8)
            let (data, response) = try await URLSession.shared.data(for: request)
            guard let httpResponse = response as? HTTPURLResponse,
                  (200..<300).contains(httpResponse.statusCode) else {
                throw BackendError.message(
                    errorMessage(data) ?? L10n("Could not generate commit message.")
                )
            }
            let result = try JSONDecoder().decode(GitHubCommitMessageSuggestion.self, from: data)
            guard worktreeCommitReviewPrompt?.id == prompt.id else { return nil }
            return result.commitMessage
        } catch {
            ClientFailureDiagnostics.log(error, operation: "ProjectWorkspaceCommandController." + #function)
            recordRepositoryWorktreeActionError(error.localizedDescription)
            return nil
        }
    }

    private static func commitReviewOperation(for action: String) -> WorktreeCommitReviewOperation {
        switch action {
        case "commit": .commit
        case "merge": .merge
        case "complete": .complete
        default: .operate
        }
    }

    func operateRepositoryWorktree(
        _ worktree: RepositoryWorktreeStatus,
        mergeIntoMain: Bool,
        synchronizeWithMain: Bool,
        deleteWorktree: Bool,
        deleteSessions: Bool,
        restartService: Bool,
        forceDeleteUnmerged: Bool = false
    ) {
        var body: [String: Any] = [
            "mergeIntoMain": mergeIntoMain,
            "synchronizeWithMain": synchronizeWithMain,
            "deleteWorktree": deleteWorktree,
            "deleteSessions": deleteSessions,
            "restartService": restartService
        ]
        if forceDeleteUnmerged {
            body["forceDeleteUnmerged"] = true
            body["acknowledgeIrrecoverable"] = true
        }
        performProtectedRepositoryWorktreeAction(
            worktree,
            action: "operate",
            body: body
        )
    }

    func synchronizeRepositoryWorktree(_ worktree: RepositoryWorktreeStatus) {
        operateRepositoryWorktree(
            worktree,
            mergeIntoMain: false,
            synchronizeWithMain: true,
            deleteWorktree: false,
            deleteSessions: false,
            restartService: false
        )
    }

    func completeRepositoryWorktree(_ worktree: RepositoryWorktreeStatus, restartService: Bool = true) {
        performProtectedRepositoryWorktreeAction(
            worktree,
            action: "complete",
            body: [
                "restartService": restartService,
                "deleteSessions": true,
                "deleteBranch": true
            ]
        )
    }

    func cleanupMergedRepositoryWorktrees(_ worktrees: [RepositoryWorktreeStatus]) {
        guard !worktrees.isEmpty,
              let session = selectedSession,
              let repositoryId = repositoryId(for: session),
              !isCleaningMergedRepositoryWorktrees else { return }
        let worktreeIds = Set(worktrees.map(\.worktreeId))
        Task {
            beginRepositoryWorktreeAction()
            isCleaningMergedRepositoryWorktrees = true
            repositoryWorktreeActionIds.formUnion(worktreeIds)
            defer {
                repositoryWorktreeActionIds.subtract(worktreeIds)
                isCleaningMergedRepositoryWorktrees = false
            }

            var removedCount = 0
            var failures: [String] = []
            for worktree in worktrees {
                do {
                    try await workspaceActionAPI.deleteMergedWorktree(
                        repositoryID: repositoryId, worktreeID: worktree.worktreeId
                    )
                    removedCount += 1
                } catch {
                    let name = worktree.branchName ?? worktree.path
                    failures.append("\(name): \(error.localizedDescription)")
                }
            }

            OperationNotificationManager.shared.complete(.init(category: .worktree,
                outcome: failures.isEmpty ? .succeeded : (removedCount == 0 ? .failed : .partial), name: "Worktree cleanup",
                summary: L10nFormat("Removed %d; skipped %d; failed %d", removedCount, 0, failures.count), repositoryID: repositoryId))
            if failures.isEmpty {
                sendStatusMessage = L10nFormat("Removed %d merged Worktrees", removedCount)
            } else {
                recordRepositoryWorktreeActionError(L10nFormat(
                    "Removed %d Worktrees; %d could not be removed:\n%@",
                    removedCount,
                    failures.count,
                    failures.joined(separator: "\n")
                ))
            }
            if selectedSession?.id == session.id {
                await loadRepositoryWorktreeStatus(for: session)
            }
        }
    }

    private func performRepositoryWorktreeAction(
        _ worktree: RepositoryWorktreeStatus,
        action: String,
        body: [String: Any]
    ) {
        guard let session = selectedSession else { return }
        Task {
            beginRepositoryWorktreeAction()
            repositoryWorktreeActionIds.insert(worktree.worktreeId)
            defer { repositoryWorktreeActionIds.remove(worktree.worktreeId) }
            do {
                let result = try await workspaceActionAPI.worktreeAction(
                    sessionID: session.id, repositoryID: repositoryId(for: session),
                    worktreeID: worktree.worktreeId, action: action, body: body
                )
                if action != "commit" {
                    OperationNotificationManager.shared.complete(.init(category: action == "restart" ? .developmentService : .worktree,
                        outcome: .succeeded, name: "Worktree operation", repositoryID: repositoryId(for: session), worktreeID: worktree.worktreeId))
                }
                if action == "commit" {
                    sendStatusMessage = L10n("Worktree changes committed")
                }
                if result?.deletedSessionIds?.contains(session.id) == true {
                    closeDetail()
                }
                if selectedSession?.id == session.id {
                    await loadRepositoryWorktreeStatus(for: session)
                }
            } catch {
                if action != "commit" {
                    OperationNotificationManager.shared.complete(.init(category: action == "restart" ? .developmentService : .worktree,
                        outcome: OperationNotificationOutcome.errorOutcome(error), name: "Worktree operation", repositoryID: repositoryId(for: session), worktreeID: worktree.worktreeId))
                }
                if isGitEffectFence(error) {
                    // A Git write fence is actionable: show evidence and let the
                    // user confirm the real outcome. Do not treat it as a plain
                    // failed commit or leave a submit button ready to resend.
                    presentGitEffectReview(sessionID: session.id, worktreeID: worktree.worktreeId)
                    return
                }
                recordRepositoryWorktreeActionError(error.localizedDescription)
            }
        }
    }

    // MARK: - Unresolved Git effect review

    private func isGitEffectFence(_ error: Error) -> Bool {
        (error as? BackendError)?.code == "WORKSPACE_EFFECT_OUTCOME_UNKNOWN"
    }

    func presentGitEffectReview(sessionID: String, worktreeID: String) {
        gitEffectReviewError = nil
        gitEffectReview = GitEffectReview(id: sessionID + ":" + worktreeID, sessionID: sessionID, worktreeID: worktreeID)
        Task { await loadUnresolvedGitEffects(sessionID: sessionID, worktreeID: worktreeID) }
    }

    func loadUnresolvedGitEffects(sessionID: String, worktreeID: String) async {
        guard gitEffectReview?.id == sessionID + ":" + worktreeID else { return }
        gitEffectReviewBusy = true
        gitEffectReviewError = nil
        defer { gitEffectReviewBusy = false }
        do {
            unresolvedGitEffects = try await workspaceActionAPI.gitEffects(sessionID: sessionID, worktreeID: worktreeID)
        } catch {
            ClientFailureDiagnostics.log(error, operation: "ProjectWorkspaceCommandController." + #function)
            gitEffectReviewError = error.localizedDescription
        }
    }

    func resolveGitEffect(effectID: String, decision: String) async {
        guard let review = gitEffectReview, !gitEffectReviewBusy else { return }
        gitEffectReviewBusy = true
        gitEffectReviewError = nil
        defer { gitEffectReviewBusy = false }
        do {
            let remaining = try await workspaceActionAPI.resolveGitEffect(
                sessionID: review.sessionID, worktreeID: review.worktreeID,
                effectID: effectID, decision: decision,
                reason: L10n("在提交对话框人工核对后确认"))
            unresolvedGitEffects = remaining
            if remaining.isEmpty { closeGitEffectReview() }
            if let session = selectedSession { await loadRepositoryWorktreeStatus(for: session) }
        } catch {
            ClientFailureDiagnostics.log(error, operation: "ProjectWorkspaceCommandController." + #function)
            gitEffectReviewError = error.localizedDescription
        }
    }

    func closeGitEffectReview() {
        gitEffectReview = nil
        unresolvedGitEffects = []
        gitEffectReviewError = nil
    }
}
