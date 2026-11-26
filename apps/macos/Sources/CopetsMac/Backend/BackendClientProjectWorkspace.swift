import Foundation

extension BackendClient {
    func refreshSelectedRepositoryWorktrees() async {
        guard let selectedSession else { return }
        await loadRepositoryWorktreeStatus(for: selectedSession)
    }

    func applicationDidBecomeActive() {
        guard let selectedSession else { return }
        reconcileVisibleConversation(selectedSession)
        startRepositoryStatusFallbackRefresh(for: selectedSession, refreshImmediately: true)
    }

    func applicationDidResignActive() {
        workspaceStatusController.stopRefreshing()
    }

    func startRepositoryStatusFallbackRefresh(for session: TaskSession, refreshImmediately: Bool) {
        workspaceStatusController.startRepositoryStatusFallbackRefresh(for: session, refreshImmediately: refreshImmediately)
    }

    func loadWorkspaceStatus(for session: TaskSession) async {
        await workspaceStatusController.loadWorkspaceStatus(for: session)
    }

    func scheduleSelectedRepositoryStatusEventRefresh(data: String) {
        workspaceStatusController.scheduleSelectedRepositoryStatusEventRefresh(data: data)
    }

    func prepareGitHubPush() {
        gitHubPushController.prepare()
    }

    func cancelGitHubPush() {
        gitHubPushController.cancel()
    }

    func generateGitHubCommitMessage() async -> String? {
        await gitHubPushController.generateCommitMessage()
    }

    func confirmGitHubPush(
        commitMessage: String? = nil,
        privateFilesDecision: String? = nil,
        neverRemindPrivateFiles: Bool = false
    ) {
        gitHubPushController.confirm(
            commitMessage: commitMessage,
            privateFilesDecision: privateFilesDecision,
            neverRemindPrivateFiles: neverRemindPrivateFiles
        )
    }

    func loadRepositoryWorktreeStatus(for session: TaskSession) async {
        await workspaceStatusController.loadRepositoryWorktreeStatus(for: session)
    }

    func integrateCompletedWorktrees() { repositoryWorkspaceCommandController.integrateCompletedWorktrees() }

    func createIntegrationConflictCorptieTask(runId: String, roleId: String, title: String? = nil) {
        repositoryWorkspaceCommandController.createIntegrationConflictCorptieTask(
            runId: runId, roleId: roleId, title: title
        )
    }

    func loadWorkspaceRecoveryStatus(for session: TaskSession) async {
        await repositoryWorkspaceCommandController.refreshWorkspaceRecoveryStatus(for: session)
    }

    func recoverSelectedWorkspace(action: String, targetWorktreeId: String? = nil) {
        repositoryWorkspaceCommandController.recoverSelectedWorkspace(
            action: action, targetWorktreeId: targetWorktreeId
        )
    }

    func initializeRepositoryToolset(update: Bool = false) {
        repositoryWorkspaceCommandController.initializeRepositoryToolset(update: update)
    }

    func runRepositoryServiceAction(_ action: String) {
        repositoryWorkspaceCommandController.runRepositoryServiceAction(action)
    }

    func selectRepositoryServiceProfile(_ profileId: String) {
        repositoryWorkspaceCommandController.selectRepositoryServiceProfile(profileId)
    }

    func mergeRepositoryWorktree(_ worktree: RepositoryWorktreeStatus, restartService: Bool) {
        repositoryWorkspaceCommandController.mergeRepositoryWorktree(worktree, restartService: restartService)
    }

    func restartRepositoryService(from worktree: RepositoryWorktreeStatus) {
        repositoryWorkspaceCommandController.restartRepositoryService(from: worktree)
    }

    func commitRepositoryWorktreeChanges(_ worktree: RepositoryWorktreeStatus) {
        repositoryWorkspaceCommandController.commitRepositoryWorktreeChanges(worktree)
    }

    func confirmProtectedWorktreeCommit(
        commitMessage: String, decision: String, neverRemindPrivateFiles: Bool
    ) {
        repositoryWorkspaceCommandController.confirmProtectedWorktreeCommit(
            commitMessage: commitMessage, decision: decision,
            neverRemindPrivateFiles: neverRemindPrivateFiles
        )
    }

    func cancelProtectedWorktreeCommit() {
        repositoryWorkspaceCommandController.cancelProtectedWorktreeCommit()
    }

    func generateWorktreeCommitMessage() async -> String? {
        await repositoryWorkspaceCommandController.generateWorktreeCommitMessage()
    }

    func operateRepositoryWorktree(
        _ worktree: RepositoryWorktreeStatus, mergeIntoMain: Bool, synchronizeWithMain: Bool,
        deleteWorktree: Bool, deleteSessions: Bool, restartService: Bool,
        forceDeleteUnmerged: Bool = false
    ) {
        repositoryWorkspaceCommandController.operateRepositoryWorktree(
            worktree, mergeIntoMain: mergeIntoMain, synchronizeWithMain: synchronizeWithMain,
            deleteWorktree: deleteWorktree, deleteSessions: deleteSessions,
            restartService: restartService, forceDeleteUnmerged: forceDeleteUnmerged
        )
    }

    func synchronizeRepositoryWorktree(_ worktree: RepositoryWorktreeStatus) {
        repositoryWorkspaceCommandController.synchronizeRepositoryWorktree(worktree)
    }

    func completeRepositoryWorktree(_ worktree: RepositoryWorktreeStatus, restartService: Bool = true) {
        repositoryWorkspaceCommandController.completeRepositoryWorktree(worktree, restartService: restartService)
    }

    func cleanupMergedRepositoryWorktrees(_ worktrees: [RepositoryWorktreeStatus]) {
        repositoryWorkspaceCommandController.cleanupMergedRepositoryWorktrees(worktrees)
    }
}
