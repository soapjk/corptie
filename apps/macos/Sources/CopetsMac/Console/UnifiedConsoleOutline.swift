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
        var selectedAncestors = Set<String>()
        if !isShowingWorkerArchive, let selected = selectionController.presentationSessionID {
            selectedAncestors.insert("session:" + selected)
            var current = sessionIndexStore.row(id: selected)?.session
            let searching = !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            while let child = current, let parentID = child.parentLogicalSessionId,
                  let parent = sessionIndexStore.taskSessionLookup.activeSession(logicalID: parentID),
                  parent.projectId == child.projectId,
                  searching || expandedParentTaskIDs.contains(parent.taskId ?? parent.id),
                  selectedAncestors.insert("session:" + parent.id).inserted {
                current = parent
            }
        }
        return ConsoleNativeOutline(groups: { navigationOutlineGroups }, presentation: ConsoleOutlinePresentationStamp(
            entityRevision: entityGroupingRevision &+ deviceProjects.revision,
            sessionRevision: sessionIndexStore.contentRevision &+ (searchText.isEmpty ? 0 : sessionIndexStore.filterRevision),
            archiveRevision: archivedSessionIndexStore.contentRevision &+ (searchText.isEmpty ? 0 : archivedSessionIndexStore.filterRevision),
            projectionCount: outlineProjectionStore.computationCount, projectionKey: outlineProjectionStore.preparedKey,
            selectedSessionID: selectionController.presentationSessionID, selectedTaskID: selectedTaskId,
            selectedProjectID: selectedProjectId, online: backendClient.isOnline,
            language: AppLanguageController.shared.languageCode, search: searchText,
            fullyExpandedProjectIDs: outlineFullyExpandedProjectIDs, expandedTaskIDs: expandedParentTaskIDs,
            showingArchive: isShowingWorkerArchive, sidebarActive: sidebarState.isSelected,
            showsAllChats: showsAllChatSessions, flatLayout: navigationMode == .sessionList, childPresentationRevision: entityClient.childPresentationRevision)) { entry in
            if entry.sessionRowHeight != nil {
                let selected = isSessionCardSelected(entry)
                outlineEntryContent(entry)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
                    .environment(\.colorScheme, .light)
                    .modifier(ConsoleSessionCardSurface(isSelected: selected, selectedAncestors: selectedAncestors, open: { openSessionCard(entry) }))
                    .id(entry.id)
                    .padding(.trailing, 3)
            } else {
                outlineEntryContent(entry)
            }
        }
    }

    private func openSessionCard(_ entry: ConsoleNativeOutlineEntry) {
        switch entry {
        case .session(let row):
            if let id = row.session.taskId, entityClient.task(id)?.deletionStatus == "deleting" { return }
            openSessionFromUserSelection(row.session)
        case .task(let task):
            guard task.deletionStatus != "deleting", !pendingTaskDeletionIds.contains(task.id) else { return }
            openTask(task, session: workerSession(for: task)
                ?? archivedSessionIndexStore.taskSessionLookup.firstSession(for: task.id))
        case .projectChat(let project):
            if let session = projectChatSession(for: project.id), sessionIndexStore.row(id: session.id) != nil {
                openProjectChat(for: project, session: session)
            }
        default:
            break
        }
    }

    private func isSessionCardSelected(_ entry: ConsoleNativeOutlineEntry) -> Bool {
        switch entry {
        case .session(let row): return selectionController.presentationSessionID == row.id
        case .task(let task): return selectedTaskId == task.id
        case .projectChat(let project):
            guard let session = projectChatSession(for: project.id) else { return false }
            return selectionController.presentationSessionID == session.id
        default: return false
        }
    }

    @ViewBuilder
    private func outlineEntryContent(_ entry: ConsoleNativeOutlineEntry) -> some View {
        switch entry {
        case .session(let row):
            let task = row.session.isCoordinationShadow ? nil : row.session.taskId.flatMap { entityClient.task($0) }
            ConsoleSidebarSessionRow(row: row, runningChildren: sessionIndexStore.runningChildCount(
                parentID: row.session.logicalSessionId ?? row.session.external?.logicalSessionId, hierarchyCount: task?.hierarchy?.runningChildCount), task: task,
                projectName: navigationMode == .sessionList ? row.session.projectId.flatMap { id in entityClient.projects.first { $0.id == id }?.displayName } : nil,
                isActive: sidebarState.isSelected,
                isSelected: selectionController.presentationSessionID == row.id,
                select: { openSessionFromUserSelection($0) },
                menuContent: { session, isRenaming in
                    sessionContextMenuContent(for: session, isRenaming: isRenaming)
                })
        case .projectChat(let project):
            outlineProjectChatRow(project)
        case .task(let task):
            hierarchyTaskRow(task, showsHoverFeedback: false, nativeDisclosure: !isShowingWorkerArchive, projectName: navigationMode == .sessionList ? entityClient.projects.first(where: { $0.id == task.projectId })?.displayName : nil)
                .consoleOutlineRowSurface(isSelected: selectedTaskId == task.id, leadingInset: ConsoleSessionItemLayout.compactLeadingInset, nativeRowHeight: navigationMode == .sessionList ? ConsoleSessionItemLayout.listedTask.height : ConsoleSessionItemLayout.groupedTask.height)
        case .childPage(let parent):
            childPageControl(parent)
        case .pendingChild(let child, let parent):
            pendingChildRow(child, parent: parent)
                .consoleOutlineRowSurface(isSelected: false, leadingInset: ConsoleSessionItemLayout.compactLeadingInset)
        case .empty(_, let title):
            outlineGroupEmptyRow(title)
        case .more(let projectID, let count):
            outlineShowAllTasksButton(projectID: projectID, hiddenCount: count)
        case .devicePage(let id):
            devicePageControl(id)
        case .moreChats:
            chatPreviewToggleButton
        }
    }

    var navigationOutlineGroups: [ConsoleNativeOutlineGroup<ConsoleNativeOutlineEntry>] {
        let groups = nativeOutlineGroups
        guard navigationMode == .sessionList else { return groups }
        let projectGroups = groups.dropFirst(2).prefix { !$0.id.hasPrefix("device-group:") }
        let deviceGroups = groups.dropFirst(2 + projectGroups.count)
        var owners: [String: ConsoleNativeOutlineGroup<ConsoleNativeOutlineEntry>] = [:]
        for group in projectGroups {
            for row in group.rows { owners[row.id] = group }
        }
        func owner(_ entry: ConsoleNativeOutlineEntry) -> ConsoleNativeOutlineGroup<ConsoleNativeOutlineEntry>? {
            switch entry {
            case .session(let row): return projectGroups.first { $0.id == row.session.projectId }
            case .task(let task): return projectGroups.first { $0.id == task.projectId }
            case .pendingChild(_, let parent), .childPage(let parent): return projectGroups.first { $0.id == parent.projectId }
            default: return owners[entry.id]
            }
        }
        let rows = projectGroups.flatMap(\.rows)
        let orderedRows = ConsoleNativeOutlineEntry.sortedRoots(rows, by: outlineSort,
            taskActivity: outlineTaskActivity, discussion: projectChatSession(for:))
        let flat = ConsoleNativeOutlineGroup<ConsoleNativeOutlineEntry>(
            id: "flat-projects", header: AnyView(ConsolePrimarySectionHeading(title: L10n("Projects"))),
            rows: orderedRows, isExpanded: true,
            usesSectionStyle: true, allowsCollapse: false,
            showsDisclosureIndicator: false, showsRowDisclosureIndicator: true,
            rowTrailingDisclosureIndicator: { owner($0)?.rowTrailingDisclosureIndicator?($0) ?? false },
            structureRevision: projectGroups.map(\.structureRevision).hashValue,
            dataRevision: outlineProjectionStore.computationCount &+ Int(truncatingIfNeeded: visibleSessionIndexStore.groupingRevision),
            rowHeight: { entry in
                if case .task = entry { return ConsoleSessionItemLayout.listedTask.height + 2 * ConsoleSessionItemLayout.cardVerticalInset }
                if case .projectChat = entry { return ConsoleSessionItemLayout.projectDiscussion.height + 2 * ConsoleSessionItemLayout.cardVerticalInset }
                return entry.cardRowHeight ?? 30
            },
            childRows: { owner($0)?.childRows($0) ?? [] },
            rowIsExpanded: { owner($0)?.rowIsExpanded($0) ?? false },
            rowExpansionChanged: { entry, expanded in owner(entry)?.rowExpansionChanged(entry, expanded) },
            rowIsExpandable: { owner($0)?.rowIsExpandable($0) ?? false })
        return [groups[0], flat] + deviceGroups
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
        let workersByProject = outlineWorkerRowsByProjectID
        let shadowsByOwner = isShowingWorkerArchive ? [:] : sessionIndexStore.shadowsByOwner
        func appendProject(_ project: Project) {
            let workers = outlineSort.ordered(workersByProject[project.id] ?? [], id: { $0.id },
                title: { $0.session.title }, updatedAt: { $0.session.updatedAt }, activityAt: { $0.session.lastMessageAt })
            let rowIDs = Dictionary(workers.map { row in
                (row.session.logicalSessionId ?? row.session.external?.logicalSessionId ?? row.id, row.id)
            }, uniquingKeysWith: { first, _ in first })
            func parentSessionID(_ row: SessionRowModel) -> String? {
                guard !isShowingWorkerArchive, let parent = row.session.parentLogicalSessionId,
                      let parentRowID = rowIDs[parent], parentRowID != row.id else { return nil }
                return parentRowID
            }
            var children = Dictionary(grouping: workers, by: parentSessionID)
            for owner in workers {
                let logicalID = owner.session.logicalSessionId ?? owner.session.external?.logicalSessionId ?? owner.id
                if let shadows = shadowsByOwner[logicalID] {
                    children[owner.id, default: []].append(contentsOf: shadows)
                }
            }
            var extraRows: [String: [ConsoleNativeOutlineEntry]] = [:]
            if !isShowingWorkerArchive && !queryIsActive {
                for row in workers {
                    guard let id = row.session.taskId, let parent = entityClient.task(id) else { continue }
                    if ClientWorkspaceScope.isScoped(id) {
                        if needsDevicePageControl(id) { extraRows[row.id] = [.devicePage(id)] }
                        continue
                    }
                    if let pending = parent.hierarchy?.pendingChildren, !pending.isEmpty {
                        extraRows[row.id] = pending.map { .pendingChild($0, parent) }
                    }
                    if entityClient.childState.errors[id] != nil || entityClient.taskChildrenCursors[id] != nil
                        || entityClient.childState.isLoading(id) {
                        extraRows[row.id, default: []].append(.childPage(parent))
                    }
                }
            }
            func hasChildren(_ entry: ConsoleNativeOutlineEntry) -> Bool {
                guard case .session(let row) = entry else { return false }
                if children[row.id] != nil || extraRows[row.id] != nil { return true }
                guard !queryIsActive, !isShowingWorkerArchive, let id = row.session.taskId else { return false }
                return (entityClient.task(id)?.hierarchy?.childCount ?? 0) > 0
            }
            let rootRows = children[nil] ?? []
            let visibleCount = ProjectOutlineTaskDisclosurePolicy.visibleCount(totalCount: rootRows.count,
                showsAll: outlineFullyExpandedProjectIDs.contains(project.id) || navigationMode == .sessionList,
                isSearching: queryIsActive, isShowingArchive: isShowingWorkerArchive)
            var rows: [ConsoleNativeOutlineEntry] = rootRows.prefix(visibleCount).map { .session($0) }
            if visibleCount < rootRows.count { rows.append(.more(project.id, rootRows.count - visibleCount)) }
            if needsDevicePageControl(project.id) { rows.append(.devicePage(project.id)) }
            if isShowingWorkerArchive && rows.isEmpty { rows.append(.empty("archive-empty", L10n("No Archived Sessions"))) }
            if !isShowingWorkerArchive, projectChatSession(for: project.id) != nil { rows.insert(.projectChat(project), at: 0) }
            groups.append(.init(id: project.id,
                header: AnyView(outlineProjectHeader(project, workspaceRoot: roots[project.workspaceId],
                    hasUnread: unreadSummary.projectIDs.contains(project.id),
                    isWorking: processingProjectIDs.contains(project.id))
                    .contextMenu { projectContextMenuContent(for: project) }
                    .draggable(ConsoleProjectOrderDragItem(id: project.id))),
                rows: rows, isExpanded: outlineProjectIsExpanded(project.id),
                allowsCollapse: !queryIsActive,
                showsDisclosureIndicator: false, showsRowDisclosureIndicator: true,
                rowTrailingDisclosureIndicator: hasChildren,
                expansionChanged: { outlineProjectExpandedBinding(project.id).wrappedValue = $0 },
                structureRevision: children.filter { $0.key != nil }.mapValues { $0.map(\.id) }.hashValue
                    &+ Int(truncatingIfNeeded: entityClient.childPresentationRevision)
                    &+ (ClientWorkspaceScope.isScoped(project.id) ? Int(truncatingIfNeeded: deviceProjects.revision) : 0),
                dataRevision: outlineProjectionStore.computationCount &+ Int(truncatingIfNeeded: visibleSessionIndexStore.groupingRevision),
                rowHeight: { $0.cardRowHeight ?? 30 },
                childRows: { entry in
                    guard case .session(let row) = entry else { return [] }
                    return (children[row.id] ?? []).map { ConsoleNativeOutlineEntry.session($0) } + (extraRows[row.id] ?? [])
                }, rowIsExpanded: { entry in
                    guard case .session(let row) = entry, !row.session.isCoordinationShadow else { return false }
                    return queryIsActive || expandedParentTaskIDs.contains(row.session.taskId ?? row.id)
                }, rowExpansionChanged: { entry, expanded in
                    guard case .session(let row) = entry, !row.session.isCoordinationShadow else { return }
                    let id = row.session.taskId ?? row.id
                    if expanded {
                        expandedParentTaskIDs.insert(id)
                        if ClientWorkspaceScope.isScoped(id) {
                            if deviceProjects.pages[id]?.loaded != true { Task { await deviceProjects.load(id) } }
                        } else if let task = entityClient.task(id) { Task { await entityClient.loadTaskChildren(task) } }
                    } else { expandedParentTaskIDs.remove(id) }
                }, rowIsExpandable: hasChildren, projectOrderDrop: { sourceID, after in
                    guard !ClientWorkspaceScope.isScoped(sourceID), !ClientWorkspaceScope.isScoped(project.id) else { return false }
                    return outlineProjectionStore.moveProject(sourceID, relativeTo: project.id, after: after)
                }))
        }
        for project in orderedOutlineProjects { appendProject(project) }
        if !isShowingWorkerArchive {
            for host in deviceProjects.hosts {
                groups.append(.init(id: "device-group:" + host.id, header: AnyView(deviceHeading(host)),
                    isSection: true, showsDisclosureIndicator: false, dataRevision: Int(truncatingIfNeeded: deviceProjects.revision)))
                guard deviceProjects.expanded.contains(host.id) else { continue }
                for project in deviceProjects.projects(on: host) where !queryIsActive
                    || project.displayName.localizedCaseInsensitiveContains(searchText)
                    || workersByProject[project.id] != nil { appendProject(project) }
            }
            if let error = deviceProjects.discoveryError {
                groups.append(.init(id: "device-group:retry", header: AnyView(Button(L10n("重试加载设备")) {
                    Task { await deviceProjects.discover() }
                }.buttonStyle(.corptieLink).help(error)), isSection: true, showsDisclosureIndicator: false))
            }
        }
        return groups
    }

    var visibleDeviceProjects: [Project] {
        guard navigationMode == .taskCards, !isShowingWorkerArchive else { return [] }
        return deviceProjects.hosts.filter { deviceProjects.expanded.contains($0.id) }.flatMap { deviceProjects.projects(on: $0) }
    }

    private func needsDevicePageControl(_ id: String) -> Bool {
        guard let page = deviceProjects.pages[id] else { return false }
        return page.loading || page.error != nil || page.cursor != nil
    }

    func deviceHeading(_ host: ProjectDevice) -> some View {
        let open = deviceProjects.expanded.contains(host.id)
        return HStack(spacing: 5) {
            Button { deviceProjects.toggle(host.id) } label: {
                HStack(spacing: 5) {
                    Image(systemName: open ? "chevron.down" : "chevron.right").font(.caption2)
                    ConsolePrimarySectionHeading(title: host.label)
                }.contentShape(Rectangle())
            }.buttonStyle(.corptieInline)
            if open { devicePageControl(host.id) }
        }
        .contextMenu {
            Button(L10n("刷新项目"), systemImage: "arrow.clockwise") { Task { await deviceProjects.load(host.id) } }
        }
    }

    @ViewBuilder private func devicePageControl(_ key: String) -> some View {
        if let page = deviceProjects.pages[key] {
            if page.loading { ProgressView().controlSize(.small) }
            else if let issue = page.accessIssue {
                ProjectAccessNotice(issue: issue) {
                    Task { await deviceProjects.load(key, next: page.cursor != nil) }
                }
            }
            else if page.error != nil || page.cursor != nil {
                Button(L10n(page.error == nil ? "加载更多" : "重试")) {
                    Task { await deviceProjects.load(key, next: page.cursor != nil) }
                }.buttonStyle(.corptieLink).help(page.error ?? L10n("加载更多"))
            } else if page.loaded && deviceProjects.hosts.contains(where: { $0.id == key && deviceProjects.projects(on: $0).isEmpty }) {
                Text(L10n("暂无项目")).font(.caption).foregroundStyle(.secondary)
            }
        }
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
            HStack {
                Text("展开其余 \(hiddenCount) 个 Task")
                Spacer(minLength: 4)
                Image(systemName: "chevron.down")
                    .frame(width: 24)
            }
            .font(.system(size: 10, weight: .medium))
            .foregroundStyle(.secondary)
            .padding(.leading, ConsoleSessionItemLayout.compactLeadingInset + ConsoleSessionItemLayout.titleLeadingInset)
            .padding(.trailing, 4)
            .padding(.vertical, 4)
            .contentShape(Rectangle())
        }
        .buttonStyle(.corptieContainer)
        .consoleHoverFeedback()
        .accessibilityLabel("展开全部 Task，还剩 \(hiddenCount) 个")
    }

    func outlineProjectIsExpanded(_ projectID: String) -> Bool {
        if ClientWorkspaceScope.isScoped(projectID) { return deviceProjects.expanded.contains(projectID) }
        return outlineExpansionPreferences.isProjectExpanded(projectID)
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
                if ClientWorkspaceScope.isScoped(projectID) {
                    if deviceProjects.expanded.contains(projectID) != isExpanded { deviceProjects.toggle(projectID) }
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
            project: project, workspaceRoot: workspaceRoot, deviceName: deviceProjects.target(project.id)?.host.label,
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
                row: row, projectName: navigationMode == .sessionList ? project.displayName : nil, isSelected: selectionController.presentationSessionID == session.id) {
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
        Button(L10nFormat("Create Task in %@", project.displayName), systemImage: "plus") {
            presentTaskCreation(for: project.id)
        }
        Divider()
        if ClientWorkspaceScope.isScoped(project.id) {
            Button(L10n("刷新任务"), systemImage: "arrow.clockwise") { Task { await deviceProjects.load(project.id) } }
        } else {
            Button(L10n("编辑"), systemImage: "square.and.pencil") { projectPendingEdit = project }
            Divider()
            Button(L10n("删除"), systemImage: "trash", role: .destructive) { projectPendingDeletion = project }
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

    var outlineWorkerRowsByProjectID: [String: [SessionRowModel]] {
        let taskProjectIDs = Dictionary(uniqueKeysWithValues: entityClient.tasks.map { ($0.id, $0.projectId) })
        return Dictionary(
            grouping: searchFilteredRows.filter { $0.session.resolvedSessionKind == .worker && $0.session.isVisibleInSessionList },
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
                .buttonStyle(.corptieAction)
            } else {
                Text(L10n("More archived sessions"))
                Spacer()
                Button(L10n("Load More")) {
                    Task { await backendClient.loadMoreArchivedSessions() }
                }
                .buttonStyle(.corptieAction)
            }
        }
        .font(.system(size: 10, weight: .medium))
        .foregroundStyle(.secondary)
        .padding(8)
    }

    var selectedProject: Project? {
        guard let selectedProjectId else { return nil }
        return backendClient.appState.project(selectedProjectId)
    }

    var selectedTask: CorptieTask? {
        guard let selectedTaskId else { return nil }
        return backendClient.appState.task(selectedTaskId)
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
    case childPage(CorptieTask)
    case pendingChild(PendingOutlineChild, CorptieTask)
    case projectChat(Project)
    case empty(String, String)
    case more(String, Int)
    case moreChats
    case devicePage(String)

    @MainActor static func sortedRoots(_ rows: [Self], by sort: ProjectOutlineSort, taskActivity: [String: String],
                                       discussion: (String) -> TaskSession?) -> [Self] {
        switch sort {
        case .standard:
            return rows
        case .name:
            return sort.ordered(rows, id: { $0.id }, title: { entry in
                switch entry {
                case .task(let task): task.title
                case .projectChat: L10n("Project Chat")
                case .session(let row): row.listTitle
                default: ""
                }
            }, updatedAt: { _ in "" })
        case .updated:
            break
        }
        let dated = rows.map { entry -> (row: Self, activity: String?, updated: String) in
            switch entry {
            case .task(let task):
                return (entry, taskActivity[task.id], task.updatedAt)
            case .projectChat(let project):
                let session = discussion(project.id)
                return (entry, session?.lastMessageAt, session?.updatedAt ?? "")
            case .session(let row):
                return (entry, row.session.lastMessageAt, row.session.updatedAt)
            default:
                return (entry, nil, "")
            }
        }
        return ProjectOutlineSort.updated.ordered(dated, id: { $0.row.id }, title: { _ in "" },
            updatedAt: { $0.updated }, activityAt: { $0.activity.flatMap { $0.isEmpty ? nil : $0 } },
            prioritizesActivity: true).map(\.row)
    }

    @MainActor var cardRowHeight: CGFloat? {
        sessionRowHeight.map { $0 + 2 * ConsoleSessionItemLayout.cardVerticalInset }
    }

    @MainActor var sessionRowHeight: CGFloat? {
        switch self {
        case .session(let row): ConsoleSessionItemLayout.resolve(kind: row.session.resolvedSessionKind, showsProject: false).height
        case .task: ConsoleSessionItemLayout.groupedTask.height
        case .projectChat: ConsoleSessionItemLayout.compact.height
        case .childPage, .pendingChild, .empty, .more, .moreChats, .devicePage: nil
        }
    }

    var id: String {
        switch self {
        case .session(let row): "session:" + row.id
        case .childPage(let parent): "child-page:" + parent.id
        case .pendingChild(let child, _): "pending:" + child.id
        case .task(let task): "task:" + task.id
        case .projectChat(let project): "project-chat:" + project.id
        case .empty(let id, _): "empty:" + id
        case .more(let projectID, _): "more:" + projectID
        case .devicePage(let id): "device-page:" + id
        case .moreChats: "more-chats"
        }
    }
}
