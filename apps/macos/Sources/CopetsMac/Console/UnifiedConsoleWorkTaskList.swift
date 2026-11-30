import AppKit
import CorptieConversation
import SwiftUI
import CorptieClientCore

extension UnifiedConsoleView {
    var assistantSessionList: some View {
        List {
            if assistantSessionRows.isEmpty {
                Text(L10n("No Assistant Sessions"))
                    .foregroundStyle(.secondary)
            } else {
                ForEach(assistantSessionRows) { row in
                    sessionRow(row)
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

    func archivedTasks(for projectID: String, activity: [String: String]? = nil) -> [CorptieTask] {
        sortedOutlineTasks(entityClient.tasks.filter {
            ($0.sessionPurpose ?? .ordinary) == .ordinary && $0.projectId == projectID && $0.archived == true
                && (searchText.isEmpty || $0.title.localizedCaseInsensitiveContains(searchText))
        }, activity: activity)
    }

    func archivedWorkerSessionList(_ project: Project) -> some View {
        let archivedTasks = archivedTasks(for: project.id)
        let taskIDs = Set(archivedTasks.map(\.id))
        let rows = searchFilteredRows.filter { row in
            guard row.session.resolvedSessionKind == .worker else { return false }
            guard !taskIDs.contains(row.session.taskId ?? "") else { return false }
            if row.session.projectId == project.id { return true }
            guard let taskId = row.session.taskId else { return false }
            return entityClient.tasks.first(where: { $0.id == taskId })?.projectId == project.id
        }
        return List {
            ForEach(hierarchyTasks(archivedTasks)) { task in
                hierarchyTaskRow(task)
            }
            if rows.isEmpty && archivedTasks.isEmpty {
                Text(L10n("No Archived Sessions"))
                    .foregroundStyle(.secondary)
            } else {
                ForEach(rows) { row in
                    sessionRow(row)
                }
            }
        }
        .listStyle(.sidebar)
        .scrollContentBackground(.hidden)
        .contentMargins(.top, 40, for: .scrollContent)
    }

    func activeProjectTaskList(_ project: Project) -> some View {
        let visible = hierarchyTasks(visibleProjectTasks)
        let visibleIDs = Set(visible.map(\.id))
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
                ForEach(visible) { task in
                    hierarchyTaskRow(task)
                    if expandedParentTaskIDs.contains(task.id) {
                        ForEach((task.hierarchy?.pendingChildren ?? []).filter { !visibleIDs.contains($0.id) }) { child in
                            pendingChildRow(child, parent: task).padding(.leading, CGFloat((task.hierarchy?.depth ?? 0) + 1) * 24)
                        }
                    }
                }
            } header: {
                Text(L10n("Tasks"))
            }
        }
        .listStyle(.sidebar)
        .scrollContentBackground(.hidden)
        .contentMargins(.top, 40, for: .scrollContent)
    }

    func pendingChildRow(_ child: PendingOutlineChild, parent: CorptieTask) -> some View {
        Button {
            if let sessionId = child.activity.sessionId {
                AppDelegate.shared?.openProcessing(session: sessionId, message: child.activity.messageId, title: child.activity.title, reason: child.activity.reason, jobID: child.activity.jobId)
            } else if child.activity.phase == "preparation", !child.id.hasPrefix("dispatch:") {
                taskStartupRecoveryTarget = .init(id: child.id, parentTaskId: parent.id, projectId: parent.projectId)
            } else {
                openTask(parent, session: workerSession(for: parent))
            }
        } label: {
            HStack {
            Text(child.title).lineLimit(1)
            Spacer(minLength: 4)
                OutlineActivityLabel(activity: child.activity)
            }.contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityHint(child.activity.reason)
        .help([child.title, L10n(child.activity.title), child.activity.reason].filter { !$0.isEmpty }.joined(separator: " · "))
    }

    func hierarchyTaskRow(_ task: CorptieTask, showsHoverFeedback: Bool = true, nativeDisclosure: Bool = false, projectName: String? = nil) -> some View {
        let isExpanded = expandedParentTaskIDs.contains(task.id)
            || (nativeDisclosure && !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        let hasChildren = (task.hierarchy?.childCount ?? 0) > 0 || task.hierarchy?.pendingChildren?.isEmpty == false
            || (nativeDisclosure && outlineProjection.projectRowsByProjectID[task.projectId]?.nativeChildren[task.id]?.isEmpty == false)
        return HStack(spacing: 4) {
            taskRow(task, showsHoverFeedback: showsHoverFeedback, projectName: projectName)
            if hasChildren || task.hierarchy?.reclamationBatch != nil {
                Button {
                    let wasExpanded = expandedParentTaskIDs.contains(task.id)
                    withAnimation(reduceOutlineMotion ? nil : .default) {
                        if wasExpanded { expandedParentTaskIDs.remove(task.id) }
                        else { expandedParentTaskIDs.insert(task.id) }
                    }
                    if !wasExpanded {
                        Task { await entityClient.loadTaskChildren(task) }
                    }
                } label: {
                    HStack(spacing: 3) {
                        if let hierarchy = task.hierarchy {
                            Text(hierarchy.disclosureSummary(fallbackRunning: sessionIndexStore.runningChildrenByParent[task.id] ?? 0))
                                .font(.caption2.monospacedDigit()).foregroundStyle(.secondary)
                        }
                        Image(systemName: "chevron.right").rotationEffect(.degrees(isExpanded ? 90 : 0))
                    }
                    .frame(minHeight: 24)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .consoleHoverFeedback()
                .accessibilityLabel(L10n(isExpanded ? "收起子任务" : "展开子任务"))
                .accessibilityIdentifier("task.subtasks.toggle.\(task.id)")
                .disabled(nativeDisclosure && !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
            if expandedParentTaskIDs.contains(task.id), entityClient.taskChildrenCursors[task.id] != nil {
                Button { Task { await entityClient.loadTaskChildren(task, more: true) } } label: {
                    Image(systemName: "ellipsis")
                }
                .buttonStyle(.plain).consoleHoverFeedback().accessibilityLabel(L10n("加载更多子任务"))
            }
        }
        .padding(.leading, nativeDisclosure ? 0 : CGFloat(min(task.hierarchy?.depth ?? (task.parentTaskId == nil ? 0 : 1), 6)) * 24)
    }

    func hierarchyTasks(_ tasks: [CorptieTask]) -> [CorptieTask] {
        var all=tasks
        let ids=Set(tasks.map(\.id))
        let needed=Set(tasks.compactMap(\.parentTaskId)).subtracting(ids)
        if !needed.isEmpty {
            all.append(contentsOf: entityClient.tasks.filter { needed.contains($0.id) })
        }
        let byID=Dictionary(all.map{($0.id,$0)},uniquingKeysWith:{$1})
        let expanded=searchText.isEmpty ? expandedParentTaskIDs : Set(all.map(\.id))
        return TaskHierarchyIndex.visibleOrder(nodes:all.map{.init(id:$0.id,projectId:$0.projectId,parentTaskId:$0.parentTaskId)},expanded:expanded).compactMap{byID[$0]}
    }

    @ViewBuilder
    func projectChatRow(_ row: SessionRowModel, ownsContextMenu: Bool = true) -> some View {
        let session = row.session
        let rowView = ConsoleProjectChatRowContent(
            isActive: sidebarState.isSelected,
            row: row,
            isSelected: selectionController.selectedSessionID == session.id
        ) {
            selectedTaskId = nil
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

    @ViewBuilder
    func taskRow(_ task: CorptieTask, ownsContextMenu: Bool = true, showsHoverFeedback: Bool = true, projectName: String? = nil) -> some View {
        let session = workerSession(for: task)
            ?? archivedSessionIndexStore.taskSessionLookup.firstSession(for: task.id)
        let rowView = Group {
            if let session, let row = sessionIndexStore.row(id: session.id)
                ?? archivedSessionIndexStore.row(id: session.id) {
                ConsoleObservedSessionItem(row: row, title: task.title, task: task, projectName: projectName,
                    showsHoverFeedback: showsHoverFeedback,
                    isSelected: selectedTaskId == task.id, isActive: sidebarState.isSelected) {
                        openTask(task, session: row.session)
                    }
            } else {
                ConsoleTaskRowContent(
            showsHoverFeedback: showsHoverFeedback,
            task: task,
            projectName: projectName,
            session: session,
            isSelected: selectedTaskId == task.id,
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
        } else {
            rowView
        }
    }

    /// One resource menu for Worker entries in both flat and grouped navigation.
    @ViewBuilder
    func sessionContextMenuContent(for session: TaskSession, isRenaming: Binding<Bool>) -> some View {
        if session.resolvedSessionKind == .worker,
           let taskID = session.taskId, let task = entityClient.task(taskID) {
            taskContextMenuContent(for: task, session: session)
        } else {
            if session.resolvedSessionKind == .worker {
                Text(L10n("Associated Task Unavailable"))
            }
            SessionContextMenuContent(session: session, isRenaming: isRenaming,
                usesExplicitTargetLabels: session.resolvedSessionKind == .worker)
        }
    }

    @ViewBuilder
    func taskContextMenuContent(
        for task: CorptieTask,
        session: TaskSession?
    ) -> some View {
        let currentSession = sessionIndexStore.taskSessionLookup.currentSession(for: task)
        TaskFixedDisplayMenuItem(task: task)
        if session == nil && task.deletionStatus == nil {
            Button(L10n("启动状态与恢复"), systemImage: "arrow.clockwise") { taskStartupRecoveryTarget = .init(id: task.id, parentTaskId: task.parentTaskId, projectId: task.projectId) }
        }
        if task.hierarchy?.canCreateChild == true {
            Button(L10n("新建子任务"),systemImage:"plus") { taskCreationTarget=TaskCreationTarget(projectID:task.projectId,parentTaskId:task.id) }
        }
        if let id = task.parentTaskId, let parent = entityClient.task(id) {
            Button(L10n("打开父任务"),systemImage:"arrow.turn.up.left") {openTask(parent,session:workerSession(for:parent))}
        }
        Divider()
        Button(L10n("Rename Task"), systemImage: "pencil") {
            taskPendingRename = task
        }
        .disabled(task.deletionStatus == "deleting")
        Button(L10n("编辑"), systemImage: "square.and.pencil") {
            taskPendingEdit = task
        }
        .disabled(task.deletionStatus == "deleting")
        SessionRestartMenuButton(commandState: backendClient.sessionCommandController, session: currentSession, title: L10n("Restart Task Current Session"),
            isPending: pendingTaskRestartIds.contains(task.id) || task.deletionStatus == "deleting") {
            restartTask(task)
        }
        Button(task.archived == true ? L10n("恢复 Task") : L10n("归档 Task"), systemImage: "archivebox") {
            Task { await setTaskArchived(task.archived != true, task: task) }
        }
        .disabled(task.deletionStatus == "deleting")
        Divider()
        if let session {
            Menu(L10n("This Session")) {
                SessionContextMenuContent(session: session, isRenaming: .constant(false),
                    usesExplicitTargetLabels: true,
                    isRestartPending: pendingTaskRestartIds.contains(task.id) && session.id == currentSession?.id)
            }
            .disabled(task.deletionStatus == "deleting" || pendingTaskDeletionIds.contains(task.id))
            Divider()
        }
        Button(L10n("Delete Task and Associated Sessions…"), systemImage: "trash", role: .destructive) {
            taskDeletionPresentation = task
        }
        .disabled(pendingTaskDeletionIds.contains(task.id) || task.deletionStatus == "deleting")
    }
}
