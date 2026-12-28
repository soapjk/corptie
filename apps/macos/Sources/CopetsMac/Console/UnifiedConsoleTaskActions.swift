import AppKit
import SwiftUI
import CorptieClientCore
import CorptieConversation

@MainActor
enum DesktopTaskSessionDeletion {
    static var cleanup: TaskSessionCleanup { BackgroundTaskCenter.shared.taskSessionCleanup }
    static var available: Bool { BackendClient.shared.isOnline && BackendClient.shared.storeReady }

    static func client(for projectID: String) throws -> TaskSessionCleanupClient {
        guard available else { throw URLError(.notConnectedToInternet) }
        if ClientWorkspaceScope.isScoped(projectID) {
            return try TaskSessionCleanupClient(workspace: AppStateStore.shared.deviceProjects.route(for: projectID))
        }
        return TaskSessionCleanupClient(transport: CorptieAppEnvironment.backendTransport, paired: false)
    }

    static func monitorAutomation() async {
        await ProjectAutomationMonitor.run(projects: {
            guard available else { return [] }
            let state = AppStateStore.shared
            return (state.projects + Array(state.deviceProjects.projects.values)).compactMap { project in
                guard let automation = project.sessionAutomation else { return nil }
                return (project.id, project.name, automation.enabled)
            }
        }, open: { try client(for: $0) }, protect: { items in
            let drafts = try await ComposerDraftRepository.shared.protectedWorkerSessionIDs(items)
            // A manual countdown cannot preempt itself. Hold the grant only
            // when a background deletion could race with the undo window.
            return drafts.union(items.lazy.filter { $0.automatic != false && cleanup.isPending($0.id) }.map(\.id))
        }, localize: { L10n($0) }, notify: { notify($0, projectID: $1) })
    }

    static func notify(_ event: OperationNotificationEvent, projectID: String) {
        if ClientWorkspaceScope.isScoped(projectID) {
            let devices = AppStateStore.shared.deviceProjects
            if let target = devices.target(projectID) { devices.complete(event, on: target.host) }
        } else {
            OperationNotificationManager.shared.complete(event)
        }
    }

    static func retain(_ task: CorptieWorkerSession, reason: String) {
        notify(.init(category: .worktree, outcome: .attention, name: L10n("已保留会话"),
                     summary: taskSessionCleanupReason(reason)), projectID: task.projectId)
    }

    // The board can show sessions outside the live sidebar page. Use its
    // exact current binding, and never substitute another projection for a row.
    static func request(_ task: CorptieWorkerSession, session: TaskSession?,
                        submitting: @escaping @MainActor ([TaskSessionCleanupItem]) -> Void = { _ in },
                        deleted: @escaping @MainActor () -> Void = {},
                        review: @escaping @MainActor (TaskDeletionPresentation) -> Bool) {
        guard available, task.deletionStatus != "deleting", !cleanup.isPending(task.id) else { return }
        let target = task.deletionTarget(for: session)
        // Interrupted deletions and integration workers use their own recovery plans.
        if task.deletionStatus == "delete_failed" || task.processingSource != nil {
            _ = review(.init(task: target, reason: task.processingSource != nil
                ? L10n("请核对冲突处理任务的清理范围") : L10n("上次删除未完成，请核对清理进度")))
            return
        }
        guard let logicalID = target.logicalSessionId, logicalID == task.logicalSessionId,
              let sessionID = task.currentSessionId, session == nil || session?.id == sessionID else {
            retain(task, reason: "CLEANUP_SCOPE_CHANGED")
            return
        }
        let state = session?.executionTaskStatus.sharedExecutionState ?? SessionExecutionState(executionStatus: task.executionStatus)
        guard session?.awaitingStartupBinding != true, TaskDeletionConfirmationPolicy.canBeginCountdown(state) else {
            retain(task, reason: "SESSION_BUSY")
            return
        }
        let wasIndexed = EntityAPIClient.shared.task(task.id) != nil
        let item = TaskSessionCleanupItem(workerSessionId: task.id, logicalSessionId: logicalID,
                                          sessionId: sessionID, title: session?.title ?? task.title)
        begin(projectId: task.projectId, items: [item], review: { reason in
            guard available else { return false }
            guard let current = EntityAPIClient.shared.task(task.id) ?? (wasIndexed ? nil : task),
                  current.projectId == task.projectId, current.logicalSessionId == logicalID,
                  current.currentSessionId == sessionID, current.deletionStatus != "deleting" else { return false }
            return review(.init(task: current, reason: taskSessionCleanupReason(reason)))
        }, submitting: submitting, deleted: deleted)
    }

    static func begin(projectId: String, items: [TaskSessionCleanupItem], completedOnly: Bool = false, review: TaskSessionCleanup.Review? = nil,
                      submitting: @escaping @MainActor ([TaskSessionCleanupItem]) -> Void,
                      deleted: @escaping @MainActor () -> Void = {}) {
        guard available else { return }
        cleanup.begin(projectId: projectId, selected: items, completedOnly: completedOnly, open: { try client(for: projectId) }, protected: { items in
            try await ComposerDraftRepository.shared.protectedWorkerSessionIDs(items)
        }, review: review, canSubmit: { available }, submitting: submitting, completed: { notice in
            if !ClientWorkspaceScope.isScoped(projectId), notice.deleted + notice.attention > 0 {
                await AppStateSyncController.shared.refreshSnapshot()
            }
            if notice.deleted > 0 { deleted() }
            let result = OperationNotificationEvent(id: notice.id, category: .worktree,
                outcome: notice.attention > 0 ? .attention : (notice.retained > 0 || notice.keptOccupiedWorktree ? .partial : .succeeded),
                name: L10n("清理任务会话"),
                summary: notice.completionMessage)
            notify(result, projectID: projectId)
        })
    }
}

extension UnifiedConsoleView {
    var taskSessionCleanup: TaskSessionCleanup { DesktopTaskSessionDeletion.cleanup }
    var canStartSessionCleanup: Bool { DesktopTaskSessionDeletion.available }

    func beginCleanup(scope: TaskSessionCleanupScope, items: [TaskSessionCleanupItem]) {
        DesktopTaskSessionDeletion.begin(projectId: scope.projectId, items: items, completedOnly: scope.completedOnly, submitting: {
            moveSelectionAfterCleanup(projectId: scope.projectId, sending: $0)
        })
    }

    func moveSelectionAfterCleanup(projectId: String, sending: [TaskSessionCleanupItem]) {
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
