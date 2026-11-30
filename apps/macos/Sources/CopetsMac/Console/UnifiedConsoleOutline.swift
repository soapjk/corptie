import AppKit
import CorptieConversation
import CorptieClientCore
import SwiftUI

extension UnifiedConsoleView {
    var unifiedTaskSidebar: some View {
        VStack(spacing: 0) {
            if let project = selectedProject {
                projectTaskList(project)
            } else {
                assistantSessionList
            }

            if isShowingWorkerArchive,
               backendClient.archivedSessionsHasMore
                || backendClient.isLoadingMoreArchivedSessions
                || backendClient.archivedSessionsLoadError != nil {
                archivedWorkerPaginationBar
            }
        }
    }

    var unifiedProjectOutlineSidebar: some View {
        VStack(spacing: 0) {
            projectOutlineList

            if isShowingWorkerArchive,
               backendClient.archivedSessionsHasMore
                || backendClient.isLoadingMoreArchivedSessions
                || backendClient.archivedSessionsLoadError != nil {
                archivedWorkerPaginationBar
            }
        }
    }

    var projectOutlineList: some View {
        ConsoleNativeOutline(groups: { navigationOutlineGroups }, presentation: ConsoleOutlinePresentationStamp(
            entityRevision: entityGroupingRevision, sessionRevision: sessionIndexStore.contentRevision,
            archiveRevision: archivedSessionIndexStore.contentRevision,
            projectionCount: outlineProjectionStore.computationCount, projectionKey: outlineProjectionStore.preparedKey,
            selectedSessionID: selectionController.presentationSessionID, selectedTaskID: selectedTaskId,
            selectedProjectID: selectedProjectId, online: backendClient.isOnline,
            language: AppLanguageController.shared.languageCode, search: searchText,
            fullyExpandedProjectIDs: outlineFullyExpandedProjectIDs, expandedTaskIDs: expandedParentTaskIDs,
            showingArchive: isShowingWorkerArchive, sidebarActive: sidebarState.isSelected,
            showsAllChats: showsAllChatSessions, flatLayout: navigationMode == .sessionList)) { entry in
            switch entry {
            case .session(let row):
                ConsoleSidebarSessionRow(row: row, isActive: sidebarState.isSelected,
                    isSelected: selectionController.presentationSessionID == row.id,
                    select: { openSessionFromUserSelection($0) },
                    menuContent: { session, isRenaming in
                        sessionContextMenuContent(for: session, isRenaming: isRenaming)
                    })
            case .projectChat(let project):
                outlineProjectChatRow(project)
            case .task(let task):
                hierarchyTaskRow(task, showsHoverFeedback: false, nativeDisclosure: !isShowingWorkerArchive, projectName: navigationMode == .sessionList ? entityClient.projects.first(where: { $0.id == task.projectId })?.name : nil)
                    .consoleOutlineRowSurface(isSelected: selectedTaskId == task.id, leadingInset: ConsoleSessionItemLayout.compactLeadingInset, nativeRowHeight: navigationMode == .sessionList ? ConsoleSessionItemLayout.listedTask.height : ConsoleSessionItemLayout.groupedTask.height)
            case .pendingChild(let child, let parent):
                pendingChildRow(child, parent: parent)
                    .consoleOutlineRowSurface(isSelected: false, leadingInset: ConsoleSessionItemLayout.compactLeadingInset)
            case .empty(_, let title):
                outlineGroupEmptyRow(title)
            case .more(let projectID, let count):
                outlineShowAllTasksButton(projectID: projectID, hiddenCount: count)
            case .moreChats:
                chatPreviewToggleButton
            }
        }
    }

    var navigationOutlineGroups: [ConsoleNativeOutlineGroup<ConsoleNativeOutlineEntry>] {
        var groups = nativeOutlineGroups
        let sessions = visibleSessionIndexStore.rows
        let shadowTree = ConsoleFlatSessionList<EmptyView>.partitionedRows(sessions, sort: outlineSort)
        for index in groups.indices {
            let original = groups[index]
            func shadowRows(_ entry: ConsoleNativeOutlineEntry) -> [ConsoleNativeOutlineEntry] {
                let sessionID: String?
                switch entry {
                case .session(let row): sessionID = row.id
                case .task(let task): sessionID = workerSession(for: task)?.id
                case .projectChat(let project): sessionID = projectChatSession(for: project.id)?.id
                default: sessionID = nil
                }
                guard let sessionID else { return [] }
                return (shadowTree.children["session:" + sessionID] ?? []).map { .session($0) }
            }
            groups[index].rowTrailingDisclosureIndicator = { entry in
                !original.rowIsExpandable(entry) && !shadowRows(entry).isEmpty
            }
            groups[index].childRows = { original.childRows($0) + shadowRows($0) }
            groups[index].rowIsExpandable = { original.rowIsExpandable($0) || !shadowRows($0).isEmpty }
            groups[index].rowIsExpanded = { original.rowIsExpanded($0) || expandedParentTaskIDs.contains($0.id) }
            groups[index].rowExpansionChanged = { entry, expanded in
                original.rowExpansionChanged(entry, expanded)
                if expanded { expandedParentTaskIDs.insert(entry.id) }
                else { expandedParentTaskIDs.remove(entry.id) }
            }
            groups[index].structureRevision ^= shadowTree.childrenRevision
        }
        guard navigationMode == .sessionList else { return groups }
        let projectGroups = Array(groups.dropFirst(2))
        var owners: [String: ConsoleNativeOutlineGroup<ConsoleNativeOutlineEntry>] = [:]
        for group in projectGroups {
            for row in group.rows { owners[row.id] = group }
        }
        func owner(_ entry: ConsoleNativeOutlineEntry) -> ConsoleNativeOutlineGroup<ConsoleNativeOutlineEntry>? {
            switch entry {
            case .task(let task): return projectGroups.first { $0.id == task.projectId }
            case .pendingChild(_, let parent): return projectGroups.first { $0.id == parent.projectId }
            default: return owners[entry.id]
            }
        }
        let rows = projectGroups.flatMap(\.rows)
        let tasks = sortedOutlineTasks(rows.compactMap { entry in
            if case .task(let task) = entry { return task }
            return nil
        })
        let otherRows = rows.filter { entry in
            if case .task = entry { return false }
            return true
        }
        let flat = ConsoleNativeOutlineGroup<ConsoleNativeOutlineEntry>(
            id: "flat-projects", header: AnyView(ConsolePrimarySectionHeading(title: L10n("Projects"))),
            rows: otherRows + tasks.map { .task($0) }, isExpanded: true,
            usesSectionStyle: true, allowsCollapse: false,
            showsDisclosureIndicator: false, showsRowDisclosureIndicator: false,
            rowTrailingDisclosureIndicator: { owner($0)?.rowTrailingDisclosureIndicator?($0) ?? false },
            structureRevision: outlineProjectionStore.computationCount,
            dataRevision: outlineProjectionStore.computationCount,
            rowHeight: { entry in
                if case .task = entry { return ConsoleSessionItemLayout.listedTask.height }
                if case .projectChat = entry { return ConsoleSessionItemLayout.projectDiscussion.height }
                return entry.sessionRowHeight ?? 30
            },
            childRows: { owner($0)?.childRows($0) ?? [] },
            rowIsExpanded: { owner($0)?.rowIsExpanded($0) ?? false },
            rowExpansionChanged: { entry, expanded in owner(entry)?.rowExpansionChanged(entry, expanded) },
            rowIsExpandable: { owner($0)?.rowIsExpandable($0) ?? false })
        return [groups[0], flat]
    }

    var nativeOutlineGroups: [ConsoleNativeOutlineGroup<ConsoleNativeOutlineEntry>] {
        let unreadSummary = sessionIndexStore.projectUnreadSummary
        let processingProjectIDs = sessionIndexStore.processingProjectIDs
        let assistantRows = assistantSessionRows
        let queryIsActive = !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        var groups = [ConsoleChatSection.group(
            header: AnyView(outlineChatHeader(hasUnread: unreadSummary.hasUnreadAssistantSessions,
                isProcessing: sessionIndexStore.hasProcessingAssistantSessions)),
            rows: assistantRows, showsAll: showsAllChatSessions, searching: queryIsActive)]
        groups.append(.init(id: "projects-heading",
            header: AnyView(ConsolePrimarySectionHeading(title: L10n("Projects"))),
            isSection: true, showsDisclosureIndicator: false))
        var roots = [String: String]()
        for repository in entityClient.repositories { roots[repository.workspaceId] = repository.path }
        for workspace in entityClient.workspaces {
            roots[workspace.workspaceId] = workspace.location == nil ? workspace.rootPath : nil
        }
        for project in orderedOutlineProjects {
            let projectRows = outlineProjection.projectRowsByProjectID[project.id] ?? .empty
            let showsAll = outlineFullyExpandedProjectIDs.contains(project.id)
            let visibleTaskCount = ProjectOutlineTaskDisclosurePolicy.visibleCount(
                totalCount: projectRows.rootCount, showsAll: showsAll,
                isSearching: queryIsActive, isShowingArchive: isShowingWorkerArchive)
            let hiddenTaskCount = projectRows.rootCount - visibleTaskCount
            var rows: [ConsoleNativeOutlineEntry]
            if isShowingWorkerArchive {
                rows = (outlineProjection.archivedTasksByProjectID[project.id] ?? []).map { .task($0) }
                    + (outlineProjection.archivedRowsByProjectID[project.id] ?? []).map { .session($0) }
                if rows.isEmpty { rows = [.empty("archive-empty", L10n("No Archived Sessions"))] }
            } else {
                rows = (showsAll || queryIsActive || navigationMode == .sessionList ? projectRows.nativeRoots : projectRows.nativePreviewRoots).map { .task($0) }
                if hiddenTaskCount > 0 && navigationMode != .sessionList { rows.append(.more(project.id, hiddenTaskCount)) }
            }
            rows.insert(.projectChat(project), at: 0)
            groups.append(.init(id: project.id,
                header: AnyView(outlineProjectHeader(project, workspaceRoot: roots[project.workspaceId],
                    hasUnread: unreadSummary.projectIDs.contains(project.id),
                    isWorking: processingProjectIDs.contains(project.id))
                    .contextMenu { projectContextMenuContent(for: project) }
                    .draggable(ConsoleProjectOrderDragItem(id: project.id))),
                rows: rows, isExpanded: outlineProjectIsExpanded(project.id),
                allowsCollapse: !queryIsActive,
                showsDisclosureIndicator: false, showsRowDisclosureIndicator: false,
                expansionChanged: { outlineProjectExpandedBinding(project.id).wrappedValue = $0 },
                structureRevision: projectRows.structureRevision, dataRevision: outlineProjectionStore.computationCount,
                rowHeight: { $0.sessionRowHeight ?? 30 },
                childRows: { entry in
                    guard !isShowingWorkerArchive, case .task(let task) = entry else { return [] }
                    let children = projectRows.nativeChildren[task.id] ?? []
                    let ids = Set(children.map(\.id))
                    return children.map { .task($0) } + (task.hierarchy?.pendingChildren ?? []).filter { !ids.contains($0.id) }.map { .pendingChild($0, task) }
                }, rowIsExpanded: { entry in
                    guard case .task(let task) = entry else { return false }
                    return queryIsActive || expandedParentTaskIDs.contains(task.id)
                }, rowExpansionChanged: { entry, expanded in
                    guard case .task(let task) = entry else { return }
                    if expanded {
                        expandedParentTaskIDs.insert(task.id)
                        Task { await entityClient.loadTaskChildren(task) }
                    } else { expandedParentTaskIDs.remove(task.id) }
                }, rowIsExpandable: { entry in
                    guard !isShowingWorkerArchive, case .task(let task) = entry else { return false }
                    return (task.hierarchy?.childCount ?? 0) > 0 || projectRows.nativeChildren[task.id] != nil || task.hierarchy?.pendingChildren?.isEmpty == false
                }, projectOrderDrop: { sourceID, after in
                    outlineProjectionStore.moveProject(sourceID, relativeTo: project.id, after: after)
                }))
        }
        return groups
    }

    func outlineChatHeader(hasUnread: Bool, isProcessing: Bool) -> some View {
        ConsolePrimarySectionHeading(title: L10n("Chat"),
            isProcessing: isProcessing, hasUnread: hasUnread, isActive: sidebarState.isSelected)
    }

    var chatPreviewToggleButton: some View {
        ConsoleChatPreviewButton(showsAll: showsAllChatSessions) { showsAllChatSessions.toggle() }
    }

    func outlineGroupEmptyRow(_ title: String) -> some View {
        Text(title)
            .font(.system(size: 11))
            .foregroundStyle(.secondary)
            .padding(.vertical, 4)
    }

    func outlineShowAllTasksButton(projectID: String, hiddenCount: Int) -> some View {
        Button {
            outlineFullyExpandedProjectIDs.insert(projectID)
        } label: {
            Label("展开其余 \(hiddenCount) 个 Task", systemImage: "chevron.down")
                .font(.system(size: 10, weight: .medium))
                .foregroundStyle(.secondary)
                .padding(.vertical, 4)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .consoleHoverFeedback()
        .accessibilityLabel("展开全部 Task，还剩 \(hiddenCount) 个")
    }

    func outlineProjectIsExpanded(_ projectID: String) -> Bool {
        outlineExpansionPreferences.isProjectExpanded(projectID)
            || !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var outlineAssistantExpandedBinding: Binding<Bool> {
        Binding(
            get: { !outlineExpansionPreferences.isAssistantCollapsed || !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty },
            set: { isExpanded in
                guard searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
                outlineExpansionPreferences.setAssistantExpanded(isExpanded)
            }
        )
    }

    func outlineProjectExpandedBinding(_ projectID: String) -> Binding<Bool> {
        Binding(
            get: { outlineProjectIsExpanded(projectID) },
            set: { isExpanded in
                guard searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                    return
                }
                outlineExpansionPreferences.setProjectExpanded(isExpanded, projectID: projectID)
                if !isExpanded {
                    outlineFullyExpandedProjectIDs.remove(projectID)
                }
            }
        )
    }

    func outlineProjectHeader(
        _ project: Project, workspaceRoot: String?,
        hasUnread: Bool,
        isWorking: Bool
    ) -> some View {
        let isExpanded = outlineProjectIsExpanded(project.id)
        return ConsoleProjectOutlineHeader(
            project: project, workspaceRoot: workspaceRoot,
            isExpanded: isExpanded,
            isSelected: selectedProjectId == project.id,
            isWorking: isWorking,
            hasUnread: hasUnread,
            toggleExpanded: {
                let expanded = outlineProjectExpandedBinding(project.id)
                expanded.wrappedValue = !expanded.wrappedValue
            },
            createTask: { presentTaskCreation(for: project.id) },
            actionOwner: outlineExpansionPreferences,
            isActive: sidebarState.isSelected
        ).equatable()
    }

    @ViewBuilder
    func outlineProjectChatRow(_ project: Project) -> some View {
        if let session = projectChatSession(for: project.id), let row = sessionIndexStore.row(id: session.id) {
            ConsoleProjectChatRowContent(isActive: sidebarState.isSelected, inProjectOutline: true,
                row: row, projectName: navigationMode == .sessionList ? project.name : nil, isSelected: selectionController.presentationSessionID == session.id) {
                    guard let current = projectChatSession(for: project.id) else { return }
                    openProjectChat(for: project, session: current)
                }
        } else {
            ConsoleSessionListItem(showsHoverFeedback: false, title: L10n("Project Chat"),
                isUnread: false, isActive: false, onOpen: {})
                .disabled(true)
                .foregroundStyle(.secondary)
                .help(L10n("Session Not Ready"))
                .accessibilityValue(L10n("Session Not Ready"))
        }
    }

    @ViewBuilder
    func projectContextMenuContent(for project: Project) -> some View {
        Button(L10n("Open Project Chat"), systemImage: "bubble.left") {
            guard let session = projectChatSession(for: project.id) else { return }
            openProjectChat(for: project, session: session)
        }
        .disabled(projectChatSession(for: project.id) == nil)
        Button(L10nFormat("Create Task in %@", project.name), systemImage: "plus") {
            presentTaskCreation(for: project.id)
        }
        Divider()
        Button(L10n("编辑"), systemImage: "square.and.pencil") {
            projectPendingEdit = project
        }
        Divider()
        Button(L10n("删除"), systemImage: "trash", role: .destructive) {
            projectPendingDeletion = project
        }
    }

    var outlinePreparationKey: ConsoleOutlineProjectionKey {
        ConsoleOutlineProjectionKey(entityRevision: entityGroupingRevision,
            sessionRevision: outlineSort == .updated ? sessionIndexStore.outlineActivityRevision : 0,
            search: searchText, sort: outlineSort, expandedTaskIDs: isShowingWorkerArchive ? expandedParentTaskIDs : [],
            archiveRevision: isShowingWorkerArchive ? archivedSessionIndexStore.groupingRevision : 0,
            archiveFilterRevision: isShowingWorkerArchive && !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                ? archivedSessionIndexStore.filterRevision : 0,
            showsArchive: isShowingWorkerArchive)
    }

    func prepareOutline() async {
        let key = outlinePreparationKey
        await outlineProjectionStore.prepare(key: key,
            tasks: entityClient.tasks, projects: entityClient.projects,
            sessions: outlineSort == .updated ? backendClient.sessions : [],
            archivedRows: isShowingWorkerArchive ? archivedSessionIndexStore.rows : [],
            isCurrent: { outlinePreparationKey == key })
    }

    var outlineProjection: ConsoleOutlineProjection { outlineProjectionStore.prepared }

    var outlineTasksByProjectID: [String: [CorptieTask]] { outlineProjection.tasksByProjectID }
    var orderedOutlineProjects: [Project] { outlineProjection.projects }

    var outlineTaskActivity: [String: String] {
        outlineSort == .updated
            ? Dictionary(grouping: backendClient.sessions, by: { $0.taskId ?? "" })
                .mapValues { $0.compactMap(\.lastMessageAt).max() ?? "" } : [:]
    }

    func sortedOutlineTasks(_ tasks: [CorptieTask], activity: [String: String]? = nil) -> [CorptieTask] {
        guard outlineSort != .standard else { return tasks }
        let activity = activity ?? outlineTaskActivity
        return outlineSort.ordered(tasks, id: { $0.id }, title: { $0.title },
                                   updatedAt: { $0.updatedAt },
                                   activityAt: { activity[$0.id].flatMap { $0.isEmpty ? nil : $0 } },
                                   prioritizesActivity: true)
    }

    var outlineArchivedRowsByProjectID: [String: [SessionRowModel]] {
        let taskProjectIDs = Dictionary(uniqueKeysWithValues: entityClient.tasks.map { ($0.id, $0.projectId) })
        return Dictionary(
            grouping: searchFilteredRows.filter { $0.session.resolvedSessionKind == .worker },
            by: { row in
                row.session.projectId
                    ?? row.session.taskId.flatMap { taskProjectIDs[$0] }
                    ?? ""
            }
        )
    }

    var archivedWorkerPaginationBar: some View {
        HStack(spacing: 7) {
            if backendClient.isLoadingMoreArchivedSessions {
                ProgressView().controlSize(.small)
                Text(L10n("Loading more…"))
            } else if backendClient.archivedSessionsLoadError != nil {
                Text(L10n("More sessions could not be loaded."))
                Spacer()
                Button(L10n("Retry")) {
                    Task {
                        if backendClient.archivedSessionsHasMore {
                            await backendClient.loadMoreArchivedSessions()
                        } else {
                            await backendClient.refreshArchivedSessions(sessionKind: .worker)
                        }
                    }
                }
            } else {
                Text(L10n("More archived sessions"))
                Spacer()
                Button(L10n("Load More")) {
                    Task { await backendClient.loadMoreArchivedSessions() }
                }
            }
        }
        .font(.system(size: 10, weight: .medium))
        .foregroundStyle(.secondary)
        .padding(8)
    }

    var selectedProject: Project? {
        guard let selectedProjectId else { return nil }
        return entityClient.projects.first { $0.id == selectedProjectId }
    }

    var selectedTask: CorptieTask? {
        guard let selectedTaskId else { return nil }
        return entityClient.tasks.first { $0.id == selectedTaskId }
    }

    var assistantSessionRows: [SessionRowModel] {
        let rows = searchFilteredRows.filter { $0.session.resolvedSessionKind == .assistantChat }
        return ProjectOutlineSort.updated.ordered(rows, id: { $0.session.id }, title: { $0.session.title },
                                   updatedAt: { $0.session.updatedAt },
                                   activityAt: { $0.session.lastMessageAt })
    }

    var projectChatRows: [SessionRowModel] {
        guard let selectedProjectId else { return [] }
        return searchFilteredRows.filter {
            $0.session.resolvedSessionKind == .projectChat
                && $0.session.projectId == selectedProjectId
        }
    }

    var visibleProjectTasks: [CorptieTask] {
        guard let selectedProjectId else { return [] }
        let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
        return entityClient.tasks
            .filter { ($0.sessionPurpose ?? .ordinary) == .ordinary && $0.projectId == selectedProjectId && $0.lifecycleState != "done" && $0.archived != true }
            .filter { task in
                query.isEmpty
                    || task.title.localizedCaseInsensitiveContains(query)
            }
            .sorted { lhs, rhs in
                if lhs.updatedAt != rhs.updatedAt { return lhs.updatedAt > rhs.updatedAt }
                return lhs.id < rhs.id
            }
    }
}

/// Stable resource identities cross the AppKit row boundary; existing SwiftUI
/// controls continue to own task/session selection and context menus.
enum ConsoleNativeOutlineEntry: Identifiable {
    case session(SessionRowModel)
    case task(CorptieTask)
    case pendingChild(PendingOutlineChild, CorptieTask)
    case projectChat(Project)
    case empty(String, String)
    case more(String, Int)
    case moreChats

    @MainActor var sessionRowHeight: CGFloat? {
        switch self {
        case .session(let row): ConsoleSessionItemLayout.resolve(kind: row.session.resolvedSessionKind, showsProject: false).height
        case .task: ConsoleSessionItemLayout.groupedTask.height
        case .projectChat: ConsoleSessionItemLayout.compact.height
        case .pendingChild, .empty, .more, .moreChats: nil
        }
    }

    var id: String {
        switch self {
        case .session(let row): "session:" + row.id
        case .pendingChild(let child, _): "pending:" + child.id
        case .task(let task): "task:" + task.id
        case .projectChat(let project): "project-chat:" + project.id
        case .empty(let id, _): "empty:" + id
        case .more(let projectID, _): "more:" + projectID
        case .moreChats: "more-chats"
        }
    }
}
