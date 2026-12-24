import AppKit
import CorptieConversation
import SwiftUI
import CorptieClientCore

extension UnifiedConsoleView {
    var assistantSessionList: some View {
        let groups = BotChatGroup<SessionRowModel>.ordered(assistantSessionRows,
            availableRoleIDs: availableChatRoleIDs, key: { $0.session.botChatKey }, row: { $0 })
        let searching = !sidebarRequest.search.isEmpty
        return List {
            if groups.isEmpty {
                Text(L10n("No Chats"))
                    .foregroundStyle(.secondary)
            } else {
                ForEach(groups) { group in
                    let id = group.id.outlineID
                    let expanded = searching || !collapsedGroupKeys.contains(id)
                    ConsoleChatSection.header(key: group.id, firstID: group.rows.first?.id, count: group.rows.count,
                        expanded: expanded, canCreate: canCreateBotChat,
                        toggle: searching ? nil : { setChatGroup(id, expanded: !expanded) }, create: beginBotChat)
                    if expanded {
                        ForEach(group.rows) { row in sessionRow(row).outlineGroupChild() }
                    }
                }
            }
        }
        .listStyle(.sidebar)
        .scrollContentBackground(.hidden)
        .contentMargins(.top, 40, for: .scrollContent)
    }

    @ViewBuilder
    func projectTaskList(_ project: Project) -> some View {
        if isShowingWorkerArchive {
            archivedWorkerSessionList(project)
        } else {
            activeProjectTaskList(project)
        }
    }

    func archivedTasks(for projectID: String, activity: [String: String]? = nil) -> [CorptieWorkerSession] {
        sortedOutlineTasks(entityClient.tasks.filter {
            ($0.sessionPurpose ?? .ordinary) == .ordinary && $0.projectId == projectID && $0.archived == true
                && (searchText.isEmpty || $0.title.localizedCaseInsensitiveContains(searchText))
        }, activity: activity)
    }

    func archivedWorkerSessionList(_ project: Project) -> some View {
        let rows = outlineWorkerRowsByProjectID[project.id] ?? []
        return List {
            if rows.isEmpty { Text(L10n("No Archived Sessions")).foregroundStyle(.secondary) }
            ForEach(rows) { row in sessionRow(row) }
        }
        .listStyle(.sidebar)
        .scrollContentBackground(.hidden)
        .contentMargins(.top, 40, for: .scrollContent)
    }

    func activeProjectTaskList(_ project: Project) -> some View {
        let rows = outlineWorkerRowsByProjectID[project.id] ?? []
        return List {
            Section {
                if let row = projectChatRows.first {
                    projectChatRow(row)
                } else {
                    Label(L10n("Start Project Chat"), systemImage: "scope")
                        .foregroundStyle(.secondary)
                }
            } header: {
                Text(L10n("Project Chat"))
            }

            Section {
                ForEach(rows) { row in sessionRow(row) }
            } header: {
                Text(L10n("会话"))
            }
        }
        .listStyle(.sidebar)
        .scrollContentBackground(.hidden)
        .contentMargins(.top, 40, for: .scrollContent)
    }

    @ViewBuilder func childPageControl(_ parent: CorptieWorkerSession) -> some View {
        if entityClient.childState.isLoading(parent.id) {
            ProgressView().controlSize(.small)
        } else {
            let error = entityClient.childState.errors[parent.id]
            let more = entityClient.taskChildrenCursors[parent.id] != nil
            Button {
                Task { await entityClient.loadTaskChildren(parent, more: more, force: true) }
            } label: {
                Label(error ?? L10n("加载更多子会话"), systemImage: error == nil ? "ellipsis" : "arrow.clockwise")
                    .font(.caption).lineLimit(1)
            }.buttonStyle(.corptieContainer).consoleHoverFeedback()
                .help(error ?? L10n("加载更多子会话"))
        }
    }

    @ViewBuilder
    func pendingChildRow(_ child: PendingOutlineChild, parent: CorptieWorkerSession, showsStatus: Bool) -> some View {
        let label = ConsoleChildLine(title: child.title) {
            if showsStatus { OutlineActivityLabel(activity: child.activity) }
        }.contentShape(Rectangle())
        Group {
            if let target = child.activity.deliveryTarget {
                OutlineDeliveryButton(target: target, api: { try DesktopSessionSync.hierarchy(for: parent.id) }) { label }
            } else {
                Button {
                    if let sessionId = child.activity.sessionId {
                        AppDelegate.shared?.openProcessing(session: sessionId, message: child.activity.messageId, title: child.activity.title, reason: child.activity.reason, jobID: child.activity.jobId, sourceSessionID: parent.id)
                    } else if ["preparation", "startup_inspection"].contains(child.activity.phase), !child.id.hasPrefix("dispatch:") {
                        guard let id = deviceProjects.presentationID(child.id, from: parent.id) else { return }
                        taskStartupRecoveryTarget = .init(id: id, sourceID: parent.id)
                    } else {
                        openTask(parent, session: workerSession(for: parent))
                    }
                } label: { label }
            }
        }
        .buttonStyle(ProjectOutlineRowButtonStyle())
        .accessibilityLabel(Text(verbatim: child.title))
        .accessibilityValue(Text(L10n(child.activity.title)))
        .accessibilityHint(child.activity.reason)
        .help([child.title, L10n(child.activity.title), child.activity.reason].filter { !$0.isEmpty }.joined(separator: " · "))
    }

    func hierarchyTaskRow(_ task: CorptieWorkerSession, showsHoverFeedback: Bool = true, nativeDisclosure: Bool = false, projectName: ClientProjectTitle? = nil) -> some View {
        let isExpanded = expandedParentWorkerSessionIDs.contains(task.id)
            || (nativeDisclosure && !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        let hasChildren = (task.hierarchy?.childCount ?? 0) > 0 || task.hierarchy?.pendingChildren?.isEmpty == false
            || (nativeDisclosure && outlineProjection.projectRowsByProjectID[task.projectId]?.nativeChildren[task.id]?.isEmpty == false)
        let showsDisclosure = hasChildren || task.hierarchy?.reclamationBatch != nil
        let showsPage = expandedParentWorkerSessionIDs.contains(task.id)
            && (entityClient.childState.errors[task.id] != nil || entityClient.taskChildrenCursors[task.id] != nil)
        return taskRow(task, showsHoverFeedback: showsHoverFeedback, projectName: projectName)
            .environment(\.consoleTrailingDisclosure, showsDisclosure || showsPage ? AnyView(
                HStack(spacing: showsHoverFeedback ? 4 : 0) {
                    if showsDisclosure {
                        ConsoleRowDisclosureButton(isExpanded: isExpanded) {
                            let wasExpanded = expandedParentWorkerSessionIDs.contains(task.id)
                            withAnimation(reduceOutlineMotion ? nil : .default) {
                                if wasExpanded { expandedParentWorkerSessionIDs.remove(task.id) }
                                else { expandedParentWorkerSessionIDs.insert(task.id) }
                            }
                            if !wasExpanded {
                                Task { await entityClient.loadTaskChildren(task) }
                            }
                        }
                        .accessibilityLabel(L10n(isExpanded ? "收起子会话" : "展开子会话"))
                        .accessibilityIdentifier("task.subtasks.toggle.\(task.id)")
                        .disabled(nativeDisclosure && !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                    if showsPage {
                        childPageControl(task)
                    }
                }
            ) : nil)
    }

    func hierarchyTasks(_ tasks: [CorptieWorkerSession]) -> [CorptieWorkerSession] {
        var all=tasks
        var ids=Set(tasks.map(\.id))
        if tasks.contains(where: { $0.outlineParentID != nil }) {
            let inventory = Dictionary(entityClient.tasks.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
            var offset = 0
            while offset < all.count {
                let row = all[offset]
                if let id = row.outlineParentID, let parent = inventory[id], parent.projectId == row.projectId,
                   ids.insert(id).inserted { all.append(parent) }
                offset += 1
            }
        }
        let byID=Dictionary(all.map{($0.id,$0)},uniquingKeysWith:{$1})
        let expanded=searchText.isEmpty ? expandedParentWorkerSessionIDs : Set(all.map(\.id))
        return TaskHierarchyIndex.visibleOrder(nodes:all.map{.init(id:$0.id,projectId:$0.projectId,parentWorkerSessionId:$0.outlineParentID)},expanded:expanded).compactMap{byID[$0]}
    }

    @ViewBuilder
    func projectChatRow(_ row: SessionRowModel, ownsContextMenu: Bool = true) -> some View {
        let session = row.session
        let rowView = ConsoleProjectChatRowContent(
            isActive: sidebarState.isSelected,
            row: row,
            isSelected: selectionController.selectedSessionID == session.id
        ) {
            selectedWorkerSessionId = nil
            openSessionFromUserSelection(session)
        }

        if ownsContextMenu {
            rowView.contextMenu {
                SessionContextMenuContent(
                    session: session,
                    isRenaming: Binding(
                        get: { sessionPendingRename?.id == session.id },
                        set: { sessionPendingRename = $0 ? session : nil }
                    )
                )
            }
        } else {
            rowView
        }
    }

    func runningChildCount(for task: CorptieWorkerSession) -> Int {
        sessionIndexStore.runningChildCount(parentID: task.logicalSessionId, hierarchyCount: task.hierarchy?.runningChildCount)
    }

    @ViewBuilder
    func taskRow(_ task: CorptieWorkerSession, ownsContextMenu: Bool = true, showsHoverFeedback: Bool = true, projectName: ClientProjectTitle? = nil) -> some View {
        let session = workerSession(for: task)
            ?? archivedSessionIndexStore.taskSessionLookup.firstSession(for: task.id)
        let presentedTask: CorptieWorkerSession = {
            var value = task
            if pendingTaskDeletionIds.contains(task.id) { value.deletionStatus = "deleting" }
            return value
        }()
        let rowView = Group {
            if let session, let row = sessionIndexStore.row(id: session.id)
                ?? archivedSessionIndexStore.row(id: session.id) {
                ConsoleObservedSessionItem(row: row, title: row.session.title, task: presentedTask, projectName: projectName,
                    runningChildren: runningChildCount(for: task),
                    showsHoverFeedback: showsHoverFeedback,
                    isSelected: selectedWorkerSessionId == task.id, isActive: sidebarState.isSelected) {
                        openTask(task, session: row.session)
                    }
            } else {
                ConsoleTaskRowContent(
            showsHoverFeedback: showsHoverFeedback,
            task: presentedTask,
            projectName: projectName,
            runningChildren: runningChildCount(for: task),
            session: session,
            isSelected: selectedWorkerSessionId == task.id,
            isUnread: session.map(isSessionUnread) ?? false,
            isActive: sidebarState.isSelected
        ) {
            openTask(task, session: session)
        }

            }
        }

        if ownsContextMenu {
            rowView.contextMenu {
                taskContextMenuContent(for: task, session: session)
            }
            .taskSessionCleanupRow(taskSessionCleanup, workerSessionID: task.id, sessionID: session?.id,
                                   title: session?.title ?? task.title, timestamp: session?.lastMessageAt)
        } else {
            rowView
        }
    }

    /// One resource menu for Worker entries in both flat and grouped navigation.
    @ViewBuilder
    func sessionContextMenuContent(for session: TaskSession, isRenaming: Binding<Bool>) -> some View {
        if session.awaitingStartupBinding {
            failedCreationMenu(session)
        } else if session.isCoordinationShadow {
            SessionContextMenuContent(session: session, isRenaming: isRenaming, usesExplicitTargetLabels: true)
        } else if session.resolvedSessionKind == .worker,
           let workerSessionID = session.workerSessionId, let task = entityClient.task(workerSessionID) {
            taskContextMenuContent(for: task, session: session)
        } else {
            if session.resolvedSessionKind == .worker {
                Text(L10n("会话暂不可用"))
            }
            SessionContextMenuContent(session: session, isRenaming: isRenaming,
                usesExplicitTargetLabels: session.resolvedSessionKind == .worker)
        }
    }

    @ViewBuilder
    private func failedCreationMenu(_ session: TaskSession) -> some View {
        if let workerSessionID = session.workerSessionId, session.projectId != nil {
            Button(L10n("启动状态与恢复"), systemImage: "arrow.clockwise") {
                taskStartupRecoveryTarget = .init(id: workerSessionID)
            }
        }
        Button(L10n("删除失败的会话…"), systemImage: "trash", role: .destructive) {
            backendClient.delete(session: session)
        }
        .disabled(session.status != .failed)
    }

    @ViewBuilder
    func taskContextMenuContent(
        for task: CorptieWorkerSession,
        session: TaskSession?
    ) -> some View {
        if let session, session.awaitingStartupBinding {
            failedCreationMenu(session)
        } else {
            boundTaskContextMenuContent(for: task, session: session)
        }
    }

    @ViewBuilder
    private func boundTaskContextMenuContent(for task: CorptieWorkerSession, session: TaskSession?) -> some View {
        let currentSession = sessionIndexStore.taskSessionLookup.currentSession(for: task)
        TaskFixedDisplayMenuItem(task: task)
        if (session == nil || task.logicalSessionId == nil) && task.deletionStatus == nil {
            Button(L10n("启动状态与恢复"), systemImage: "arrow.clockwise") { taskStartupRecoveryTarget = .init(id: task.id) }
        }
        if task.hierarchy?.canCreateChild == true {
            Button(L10n("新建子会话"),systemImage:"plus") { taskCreationTarget=TaskCreationTarget(projectID:task.projectId,parentWorkerSessionId:task.id) }
        }
        if let id = currentSession?.parentLogicalSessionId,
           let parent = sessionIndexStore.taskSessionLookup.activeSession(logicalID: id),
           parent.projectId == task.projectId {
            Button(L10n("打开父会话"), systemImage: "arrow.turn.up.left") { openSessionFromUserSelection(parent) }
        }
        Divider()
        Button(L10n("重命名会话"), systemImage: "pencil") {
            if let session { sessionPendingRename = session } else { taskPendingRename = task }
        }
        .disabled(task.deletionStatus == "deleting")
        Group {
            Button(L10n("编辑"), systemImage: "square.and.pencil") {
                taskPendingEdit = task
            }
            .disabled(task.deletionStatus == "deleting")
            SessionRestartMenuButton(commandState: backendClient.sessionCommandController, session: currentSession, title: L10n("重启会话"),
                isPending: pendingTaskRestartIds.contains(task.id) || task.deletionStatus == "deleting") {
                restartTask(task)
            }
            Button(task.archived == true ? L10n("恢复会话") : L10n("归档会话"), systemImage: "archivebox") {
                Task { await setTaskArchived(task.archived != true, task: task) }
            }
            .disabled(task.deletionStatus == "deleting")
            Divider()
            if let session {
                Menu(L10n("This Session")) {
                    SessionContextMenuContent(session: session, isRenaming: .constant(false),
                        usesExplicitTargetLabels: true, showsDelete: false,
                        isRestartPending: pendingTaskRestartIds.contains(task.id) && session.id == currentSession?.id)
                }
                .disabled(task.deletionStatus == "deleting" || pendingTaskDeletionIds.contains(task.id))
                Divider()
            }
            Button(L10n("删除会话"), systemImage: "trash", role: .destructive) {
                requestTaskSessionDeletion(task, session: session)
            }
            .disabled(!canStartSessionCleanup || pendingTaskDeletionIds.contains(task.id)
                      || task.deletionStatus == "deleting" || taskSessionCleanup.isPending(task.id))
        }
    }

    func requestTaskSessionDeletion(_ task: CorptieWorkerSession, session: TaskSession?) {
        guard canStartSessionCleanup, !pendingTaskDeletionIds.contains(task.id),
              task.deletionStatus != "deleting", !taskSessionCleanup.isPending(task.id) else { return }
        guard let session, session.id == sessionIndexStore.taskSessionLookup.currentSession(for: task)?.id,
              session.workerSessionId == task.id, task.currentSessionId == session.id,
              task.archived != true, task.deletionStatus == nil, session.executionTaskStatus == .complete,
              let logicalID = task.logicalSessionId, task.deletionTarget(for: session).logicalSessionId == logicalID else {
            taskDeletionReason = nil
            taskDeletionPresentation = task.deletionTarget(for: session)
            return
        }
        beginCleanup(projectId: task.projectId, items: [
            .init(workerSessionId: task.id, logicalSessionId: logicalID, sessionId: session.id, title: session.title)
        ]) { reason in
            guard canStartSessionCleanup, taskDeletionPresentation == nil, cleanupScope == nil,
                  let current = entityClient.task(task.id), current.projectId == task.projectId,
                  current.logicalSessionId == logicalID, current.currentSessionId == session.id,
                  !pendingTaskDeletionIds.contains(task.id), current.deletionStatus != "deleting" else { return false }
            taskDeletionReason = taskSessionCleanupReason(reason)
            taskDeletionPresentation = current.deletionTarget(for: session)
            return true
        }
    }
}
