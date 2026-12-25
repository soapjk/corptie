import AppKit
import SwiftUI
import CorptieClientCore

extension UnifiedConsoleView {
    var taskSessionCleanup: TaskSessionCleanup { BackgroundTaskCenter.shared.taskSessionCleanup }
    var canStartSessionCleanup: Bool { backendClient.isOnline && backendClient.storeReady }

    func openCleanupClient(for projectID: String) async throws -> TaskSessionCleanupClient {
        guard canStartSessionCleanup else { throw URLError(.notConnectedToInternet) }
        if ClientWorkspaceScope.isScoped(projectID) {
            return try TaskSessionCleanupClient(workspace: deviceProjects.route(for: projectID))
        }
        return TaskSessionCleanupClient(transport: CorptieAppEnvironment.backendTransport, paired: false)
    }

    func beginCleanup(projectId: String, items: [TaskSessionCleanupItem], review: TaskSessionCleanup.Review? = nil) {
        guard canStartSessionCleanup else { return }
        taskSessionCleanup.begin(projectId: projectId, selected: items, open: { try await openCleanupClient(for: projectId) }, protected: { items in
            let protected = try await ComposerDraftRepository.shared.protectedWorkerSessionIDs(items)
            guard canStartSessionCleanup else { throw URLError(.notConnectedToInternet) }
            return protected
        }, review: review, submitting: { sending in
            moveSelectionAfterCleanup(projectId: projectId, sending: sending)
        }, completed: { notice in
            if !ClientWorkspaceScope.isScoped(projectId), notice.deleted + notice.attention > 0 {
                await AppStateSyncController.shared.refreshSnapshot()
            }
            let result = OperationNotificationEvent(id: notice.id, category: .worktree,
                outcome: notice.attention > 0 ? .attention : (notice.retained > 0 ? .partial : .succeeded),
                name: L10n("清理任务会话"),
                summary: "已删除 \(notice.deleted) 个，保留 \(notice.retained) 个，需核对 \(notice.attention) 个")
            if ClientWorkspaceScope.isScoped(projectId) {
                if let target = deviceProjects.target(projectId) { deviceProjects.complete(result, on: target.host) }
            } else {
                OperationNotificationManager.shared.complete(result)
            }
        })
    }

    private func moveSelectionAfterCleanup(projectId: String, sending: [TaskSessionCleanupItem]) {
        guard let active = backendClient.selectedSession,
              sending.contains(where: { $0.sessionId == active.id && $0.id == active.workerSessionId }) else { return }
        let sessions = backendClient.sessions.filter { $0.projectId == projectId && $0.resolvedSessionKind == .worker
            && $0.archived != true && $0.isVisibleInSessionList && !$0.isCoordinationShadow }
        let index = sessions.firstIndex(where: { $0.id == active.id }) ?? 0
        let next = sessions.dropFirst(index).first { $0.workerSessionId.map(taskSessionCleanup.isPending) != true }
            ?? sessions.prefix(index).last { $0.workerSessionId.map(taskSessionCleanup.isPending) != true }
        if let next { openSessionFromUserSelection(next) }
        else { selectedWorkerSessionId = nil; backendClient.closeDetail() }
    }

    func setTaskArchived(_ archived: Bool, task: CorptieWorkerSession) async {
        guard await entityClient.setTaskArchived(archived, workerSessionId: task.id) != nil else {
            taskArchiveError = entityClient.errorMessage ?? L10n("归档失败")
            return
        }
        if selectedWorkerSessionId == task.id {
            selectedWorkerSessionId = nil
            backendClient.closeDetail()
        }
        if !ClientWorkspaceScope.isScoped(task.id) { await backendClient.refreshArchivedSessions(sessionKind: .worker) }
    }

    func restartTask(_ task: CorptieWorkerSession) {
        guard !pendingTaskRestartIds.contains(task.id), task.deletionStatus != "deleting",
              let current = sessionIndexStore.taskSessionLookup.currentSession(for: task),
              current.canRequestRestart,
              !backendClient.restartingSessionIds.contains(current.id) else { return }
        pendingTaskRestartIds.insert(task.id)
        Task {
            defer { pendingTaskRestartIds.remove(task.id) }
            guard await entityClient.restartWorkerSession(workerSessionId: task.id) else {
                taskRestartError = entityClient.errorMessage ?? L10n("Could not restart Task.")
                return
            }
        }
    }

    func prepareTaskChat(_ task: CorptieWorkerSession) {
        guard !pendingTaskChatIds.contains(task.id) else { return }
        guard let roleId = task.mainRoleId,
              let providerId = backendClient.settings?.newSessionDefaults?.taskCreation?[task.creationScene].providerId
                ?? modelCatalog.registryDefaultProviderId ?? modelCatalog.defaultSessionProviderId else {
            taskRestartError = L10n("无法准备聊天：请检查 Task 的 BOT 和默认 Provider 配置。")
            return
        }
        pendingTaskChatIds.insert(task.id)
        Task {
            defer { pendingTaskChatIds.remove(task.id) }
            let result = await entityClient.createSession(
                workerSessionId: task.id, roleId: roleId, providerId: providerId,
                title: task.title, dispatchInitialTurn: false
            )
            guard let session = result.session else {
                taskRestartError = result.error?.message ?? L10n("无法准备聊天，请重试。")
                return
            }
            backendClient.acceptCreatedSession(session, selectImmediately: false)
            // A slow recovery must not steal selection after the user moves on.
            guard selectedWorkerSessionId == task.id, selectedCategory == .worker else { return }
            openSessionFromUserSelection(session)
        }
    }

    func openTask(_ task: CorptieWorkerSession, session: TaskSession?) {
        if let session {
            SessionSwitchTrace.shared.begin(sessionID: session.id, eventTimestamp: NSApp.currentEvent?.timestamp)
        }
        let trace = SessionSwitchTrace.shared.start(.taskAction, sessionID: session?.id)
        defer { SessionSwitchTrace.shared.finish(trace) }
        cardSelectionExplicitlyCleared = false
        selectedProjectId = task.projectId
        selectedCategory = .worker
        selectedWorkerSessionId = task.id
        switch ConsoleTaskOpenDecision.resolve(task: task, session: session) {
        case .selectSession:
            guard let session else { return }
            selectedCategory = .worker
            openSessionFromUserSelection(session)
        case .showWithoutSession:
            backendClient.closeDetail()
        }
    }

    func deleteProject(_ project: Project) async {
        guard await entityClient.deleteProject(projectId: project.id) else {
            projectDeletionError = entityClient.errorMessage ?? L10n("Unable to delete Project.")
            return
        }
        outlineExpansionPreferences.removeProject(project.id)
        if selectedProjectId == project.id {
            selectedProjectId = (entityClient.projects + visibleDeviceProjects)
                .first { $0.id != project.id && deviceProjects.includes($0.id) }?.id
            selectedWorkerSessionId = nil
            selectDefaultContentForCurrentSpace()
        }
    }

    func deleteTask(
        _ task: CorptieWorkerSession,
        force: Bool,
        deleteWorktree: Bool,
        artifactDisposition: CorptieWorkerSessionArtifactDisposition,
        options: ClientWorkerSessionDeletionOptions
    ) {
        guard !pendingTaskDeletionIds.contains(task.id) else { return }
        taskDeletionPresentation = nil
        BackgroundTaskCenter.shared.start(
            id: "task.deletion.\(task.id)",
            title: L10nFormat("删除 CorptieTask：%@", task.title)
        ) {
            pendingTaskDeletionIds.insert(task.id)
            let deleted = await entityClient.deleteWorkerSession(
                task: task,
                force: force,
                deleteWorktree: deleteWorktree,
                artifactDisposition: artifactDisposition, options: options
            )
            pendingTaskDeletionIds.remove(task.id)
            if deleted {
                if selectedWorkerSessionId == task.id {
                    selectedWorkerSessionId = nil
                    selectDefaultContentForCurrentSpace()
                }
                return .success(L10nFormat("CorptieTask“%@”已删除。", task.title))
            }
            return .failure(entityClient.errorMessage ?? L10n("删除失败；资源状态已保留，可修复后安全重试。"))
        }
    }

    func workerSession(for task: CorptieWorkerSession) -> TaskSession? {
        sessionIndexStore.taskSessionLookup.session(for: task)
    }
}
