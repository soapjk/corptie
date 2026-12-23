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

            if isShowingWorkerArchive, deviceProjects.includesLocal,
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

            if isShowingWorkerArchive, deviceProjects.includesLocal,
               backendClient.archivedSessionsHasMore
                || backendClient.isLoadingMoreArchivedSessions
                || backendClient.archivedSessionsLoadError != nil {
                archivedWorkerPaginationBar
            }
        }
    }

    var sidebarRequest: ConsoleSidebarRequest {
        let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
        return ConsoleSidebarRequest(sessionRevision: visibleSessionIndexStore.sidebarRevision,
            entityRevision: entityGroupingRevision, deviceRevision: deviceProjects.revision, sort: outlineSort,
            archive: isShowingWorkerArchive, flat: navigationMode == .sessionList, discussionTitle: L10n("Project Chat"),
            search: query, filterRevision: query.isEmpty ? 0 : visibleSessionIndexStore.filterRevision)
    }

    private var preparedSidebar: ConsoleSidebarSnapshot? {
        guard let sidebar = outlineProjectionStore.sidebar,
              sidebar.request.archive == isShowingWorkerArchive,
              sidebar.request.flat == (navigationMode == .sessionList),
              sidebar.request.search == sidebarRequest.search else { return nil }
        return sidebar
    }

    var projectOutlineList: some View {
        ConsoleNativeOutline(groups: { navigationOutlineGroups }, presentation: ConsoleOutlinePresentationStamp(
            entityRevision: entityGroupingRevision &+ deviceProjects.revision &+ taskSessionCleanup.revision,
            sessionRevision: sessionIndexStore.contentRevision &+ (searchText.isEmpty ? 0 : sessionIndexStore.filterRevision),
            archiveRevision: archivedSessionIndexStore.contentRevision &+ (searchText.isEmpty ? 0 : archivedSessionIndexStore.filterRevision),
            projectionCount: outlineProjectionStore.computationCount, projectionKey: outlineProjectionStore.preparedKey,
            selectedSessionID: selectionController.presentationSessionID, selectedWorkerSessionID: selectedWorkerSessionId,
            selectedProjectID: selectedProjectId, online: backendClient.isOnline,
            language: AppLanguageController.shared.languageCode, search: searchText,
            fullyExpandedProjectIDs: outlineFullyExpandedProjectIDs, expandedWorkerSessionIDs: expandedParentWorkerSessionIDs,
            showingArchive: isShowingWorkerArchive, sidebarActive: sidebarState.isSelected,
            collapsedChatGroups: collapsedGroupKeys, fullChatGroups: fullChatGroups, flatLayout: navigationMode == .sessionList, narrowProjectHeaders: narrowProjectHeaders,
            childPresentationRevision: entityClient.childPresentationRevision, sidebarVersion: outlineProjectionStore.sidebarVersion,
            processingProjectIDs: sessionIndexStore.processingProjectIDs,
            expandedProjects: outlineExpansionPreferences.expandedProjectIDs, expandedDevices: deviceProjects.expanded,
            deviceSelection: deviceProjects.selection.ids)) { entry in
            if entry.sessionRowHeight != nil {
                let selected = isSessionCardSelected(entry)
                let card = outlineEntryContent(entry)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
                    .modifier(ConsoleSessionCardSurface(isSelected: selected))
                    .id(entry.id)
                    .padding(.trailing, 3)
                if case .session(let row) = entry, row.session.isPersonalChat {
                    card.outlineGroupChild(narrow: narrowProjectHeaders)
                } else if navigationMode == .projectOutline {
                    card.outlineGroupChild(narrow: narrowProjectHeaders)
                        .environment(\.consoleHasProjectHeader, true)
                } else {
                    card
                }
            } else {
                outlineEntryContent(entry)
            }
        }
        .equatable()
        .onGeometryChange(for: Bool.self) { $0.size.width < 280 } action: { narrowProjectHeaders = $0 }
        .task(id: sidebarRequest) {
            let request = sidebarRequest
            // Sleep until the first visible task ages out. A new request cancels this wait.
            while !Task.isCancelled {
                await outlineProjectionStore.prepareSidebar(request, index: visibleSessionIndexStore, tasks: entityClient.tasks,
                    repositories: entityClient.repositories, workspaces: entityClient.workspaces,
                    availableRoleIDs: availableChatRoleIDs,
                    isCurrent: { sidebarRequest == request })
                guard let snapshot = outlineProjectionStore.sidebar, snapshot.request == request,
                      let expiry = snapshot.nextExpiry else { return }
                do { try await Task.sleep(for: .seconds(max(0, expiry.timeIntervalSinceNow))) }
                catch { return }
            }
        }
    }

    private func isSessionCardSelected(_ entry: ConsoleNativeOutlineEntry) -> Bool {
        switch entry {
        case .session(let row): return selectionController.presentationSessionID == row.id
        case .task(let task): return selectedWorkerSessionId == task.id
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
            let task = row.session.isCoordinationShadow ? nil : row.session.workerSessionId.flatMap { entityClient.task($0) }
            ConsoleSidebarSessionRow(row: row, runningChildren: sessionIndexStore.runningChildCount(
                parentID: row.session.logicalSessionId ?? row.session.external?.logicalSessionId, hierarchyCount: task?.hierarchy?.runningChildCount), task: task,
                projectName: navigationMode == .sessionList ? row.session.projectId.flatMap { backendClient.appState.project($0)?.projectTitle } : nil,
                isActive: sidebarState.isSelected,
                isSelected: selectionController.presentationSessionID == row.id,
                select: { openSessionFromUserSelection($0) },
                menuContent: { session, isRenaming in
                    sessionContextMenuContent(for: session, isRenaming: isRenaming)
                })
        case .projectChat(let project):
            outlineProjectChatRow(project)
        case .task(let task):
            hierarchyTaskRow(task, showsHoverFeedback: false, nativeDisclosure: !isShowingWorkerArchive, projectName: navigationMode == .sessionList ? backendClient.appState.project(task.projectId)?.projectTitle : nil)
                .consoleOutlineRowSurface(isSelected: selectedWorkerSessionId == task.id, leadingInset: ConsoleSessionItemLayout.compactLeadingInset, nativeRowHeight: navigationMode == .sessionList ? ConsoleSessionItemLayout.listedTask.height : ConsoleSessionItemLayout.groupedTask.height)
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
        case .deviceArchive(_, let item):
            DesktopArchiveSummary(item: item)
        case .moreChats(let groupID):
            ConsoleChatPreviewButton(showsAll: fullChatGroups.contains(groupID)) {
                if !fullChatGroups.insert(groupID).inserted { fullChatGroups.remove(groupID) }
            }
            .outlineGroupChild(narrow: narrowProjectHeaders)
        }
    }

    var navigationOutlineGroups: [ConsoleNativeOutlineGroup<ConsoleNativeOutlineEntry>] {
        let groups = nativeOutlineGroups
        if isShowingWorkerArchive && !deviceProjects.includesLocal {
            return groups.filter { $0.id.hasPrefix("device-group:") }
        }
        guard navigationMode == .sessionList else { return groups }
        let chatGroups = groups.prefix { $0.id != "projects-heading" }
        let remaining = groups.dropFirst(chatGroups.count + 1)
        let projectGroups = remaining.prefix { !$0.id.hasPrefix("device-group:") }
        let deviceGroups = remaining.dropFirst(projectGroups.count)
        let byProject = Dictionary(projectGroups.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        func owner(_ entry: ConsoleNativeOutlineEntry) -> ConsoleNativeOutlineGroup<ConsoleNativeOutlineEntry>? {
            switch entry {
            case .session(let row):
                let projectID = row.session.projectId ?? row.session.workerSessionId.flatMap { entityClient.task($0)?.projectId }
                return projectID.flatMap { byProject[$0] }
            case .task(let task): return byProject[task.projectId]
            case .pendingChild(_, let parent), .childPage(let parent): return byProject[parent.projectId]
            case .projectChat(let project): return byProject[project.id]
            default: return nil
            }
        }
        let rows = projectGroups.flatMap(\.rows)
        let orderedRows: [ConsoleNativeOutlineEntry]
        if let snapshot = preparedSidebar, snapshot.request.flat, snapshot.request.sort != .standard {
            var byID = Dictionary(rows.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
            let ordered = snapshot.flatIDs.compactMap { byID.removeValue(forKey: $0) }
            let controls = rows.filter { byID[$0.id] != nil }
            orderedRows = snapshot.request.sort == .name ? controls + ordered : ordered + controls
        } else {
            orderedRows = rows
        }
        let flat = ConsoleNativeOutlineGroup<ConsoleNativeOutlineEntry>(
            id: "flat-projects", header: projectsHeading,
            rows: orderedRows, isExpanded: true,
            usesSectionStyle: true, allowsCollapse: false,
            showsDisclosureIndicator: false, showsRowDisclosureIndicator: true,
            rowTrailingDisclosureIndicator: { owner($0)?.rowTrailingDisclosureIndicator?($0) ?? false },
            structureRevision: projectGroups.map(\.structureRevision).hashValue,
            dataRevision: outlineProjectionStore.computationCount &+ Int(truncatingIfNeeded: outlineProjectionStore.sidebarVersion),
            rowHeight: { entry in
                if case .task = entry { return ConsoleSessionItemLayout.listedTask.height + 2 * ConsoleSessionItemLayout.cardVerticalInset }
                if case .projectChat = entry { return ConsoleSessionItemLayout.projectDiscussion.height + 2 * ConsoleSessionItemLayout.cardVerticalInset }
                return entry.cardRowHeight ?? 30
            },
            childRows: { owner($0)?.childRows($0) ?? [] },
            rowIsExpanded: { owner($0)?.rowIsExpanded($0) ?? false },
            rowExpansionChanged: { entry, expanded in owner(entry)?.rowExpansionChanged(entry, expanded) },
            rowIsExpandable: { owner($0)?.rowIsExpandable($0) ?? false })
        return Array(chatGroups) + [flat] + deviceGroups
    }

    private var projectsHeading: AnyView {
        AnyView(ConsolePrimarySectionHeading(title: L10n("Projects"))
            .frame(maxHeight: .infinity)
            .overlay(alignment: .top) { Divider() })
    }

    var nativeOutlineGroups: [ConsoleNativeOutlineGroup<ConsoleNativeOutlineEntry>] {
        let unreadSummary = sessionIndexStore.projectUnreadSummary
        let processingProjectIDs = sessionIndexStore.processingProjectIDs
        let prepared = preparedSidebar
        let index = visibleSessionIndexStore
        let queryIsActive = !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        var groups = outlineChatGroups(prepared?.chatGroups ?? [], index: index, searching: queryIsActive)
        groups.append(.init(id: "projects-heading", header: projectsHeading,
            isSection: true, showsDisclosureIndicator: false))
        let roots = prepared?.workspaceRoots ?? [:]
        let hidden = taskSessionCleanup.hiddenWorkerSessionIDs
        let workersByProject = prepared?.projects ?? [:]
        let remote = visibleDeviceProjects.filter {
            !queryIsActive || $0.displayName.localizedCaseInsensitiveContains(searchText)
                || workersByProject[$0.id] != nil
        }
        let projects = outlineProjectionStore.orderedProjects(including: remote, includesLocal: deviceProjects.includesLocal)
        let visibleIDs = projects.map(\.id)
        for project in projects {
            let group = workersByProject[project.id] ?? .init()
            func worker(_ id: String) -> ConsoleNativeOutlineEntry? {
                guard let row = index.row(id: id), row.session.resolvedSessionKind == .worker,
                      row.session.isVisibleInSessionList, !row.session.isCoordinationShadow,
                      row.session.workerSessionId.map(hidden.contains) != true,
                      (row.session.projectId ?? row.session.workerSessionId.flatMap { entityClient.task($0)?.projectId }) == project.id
                else { return nil }
                return .session(row)
            }
            func extraRows(_ row: SessionRowModel) -> [ConsoleNativeOutlineEntry] {
                guard !isShowingWorkerArchive, !queryIsActive,
                      let id = row.session.workerSessionId, let parent = entityClient.task(id) else { return [] }
                if ClientWorkspaceScope.isScoped(id) { return needsDevicePageControl(id) ? [.devicePage(id)] : [] }
                var result = (parent.hierarchy?.pendingChildren ?? []).map { ConsoleNativeOutlineEntry.pendingChild($0, parent) }
                if entityClient.childState.errors[id] != nil || entityClient.taskChildrenCursors[id] != nil
                    || entityClient.childState.isLoading(id) { result.append(.childPage(parent)) }
                return result
            }
            func hasChildren(_ entry: ConsoleNativeOutlineEntry) -> Bool {
                guard case .session(let row) = entry else { return false }
                if group.children[row.id] != nil { return true }
                guard !queryIsActive, !isShowingWorkerArchive, let id = row.session.workerSessionId else { return false }
                return (entityClient.task(id)?.hierarchy?.childCount ?? 0) > 0 || !extraRows(row).isEmpty
            }
            var rows = (group.earlier.isEmpty ? group.roots : group.visibleRoots).compactMap(worker)
            if !group.earlier.isEmpty {
                let expanded = outlineFullyExpandedProjectIDs.contains(project.id)
                var count = group.earlier.count
                if !expanded, let selected = selectionController.presentationSessionID,
                   group.earlier.contains(selected), let row = worker(selected) {
                    rows.append(row)
                    count -= 1
                }
                if count > 0 {
                    rows.append(.more(project.id, count))
                    if expanded {
                        rows += group.roots.lazy.filter { group.earlier.contains($0) }.compactMap(worker)
                    }
                }
            }
            if needsDevicePageControl(project.id) { rows.append(.devicePage(project.id)) }
            if isShowingWorkerArchive && rows.isEmpty { rows.append(.empty("archive-empty", L10n("No Archived Sessions"))) }
            if !isShowingWorkerArchive, projectChatSession(for: project.id) != nil { rows.insert(.projectChat(project), at: 0) }
            let branchBelowName = narrowProjectHeaders && project.projectTitle.badge != nil
            groups.append(.init(id: project.id,
                header: AnyView(outlineProjectHeader(project, workspaceRoot: roots[project.workspaceId],
                    sessionCount: group.sessionCount, branchBelowName: branchBelowName,
                    hasUnread: unreadSummary.projectIDs.contains(project.id),
                    isWorking: processingProjectIDs.contains(project.id) || group.hasRunningSession)
                    .contextMenu { projectContextMenuContent(for: project) }
                    .draggable(ConsoleProjectOrderDragItem(id: project.id))),
                rows: rows, isExpanded: outlineProjectIsExpanded(project.id),
                allowsCollapse: !queryIsActive,
                showsDisclosureIndicator: false, showsRowDisclosureIndicator: true,
                rowTrailingDisclosureIndicator: hasChildren,
                expansionChanged: { outlineProjectExpandedBinding(project.id).wrappedValue = $0 },
                structureRevision: group.structureRevision
                    &+ Int(truncatingIfNeeded: taskSessionCleanup.revision)
                    &+ Int(truncatingIfNeeded: entityClient.childPresentationRevision)
                    &+ (ClientWorkspaceScope.isScoped(project.id) ? Int(truncatingIfNeeded: deviceProjects.revision) : 0),
                dataRevision: outlineProjectionStore.computationCount &+ Int(truncatingIfNeeded: outlineProjectionStore.sidebarVersion),
                rowHeight: { $0.cardRowHeight ?? 30 }, headerHeight: branchBelowName ? 49 : 35,
                childRows: { entry in
                    guard case .session(let row) = entry else { return [] }
                    let logicalID = row.session.logicalSessionId ?? row.session.external?.logicalSessionId ?? row.id
                    let children = (group.children[row.id] ?? []).compactMap { id -> ConsoleNativeOutlineEntry? in
                        guard let child = index.row(id: id) else { return nil }
                        if child.session.isCoordinationShadow {
                            return child.session.shadowOwnerSessionId == logicalID ? .session(child) : nil
                        }
                        return child.session.parentLogicalSessionId == logicalID ? worker(id) : nil
                    }
                    return children + extraRows(row)
                }, rowIsExpanded: { entry in
                    guard case .session(let row) = entry, !row.session.isCoordinationShadow else { return false }
                    return queryIsActive || expandedParentWorkerSessionIDs.contains(row.session.workerSessionId ?? row.id)
                }, rowExpansionChanged: { entry, expanded in
                    guard case .session(let row) = entry, !row.session.isCoordinationShadow else { return }
                    let id = row.session.workerSessionId ?? row.id
                    if expanded {
                        expandedParentWorkerSessionIDs.insert(id)
                        if ClientWorkspaceScope.isScoped(id) {
                            if deviceProjects.pages[id]?.loaded != true { Task { await deviceProjects.load(id) } }
                        } else if let task = entityClient.task(id) { Task { await entityClient.loadTaskChildren(task) } }
                    } else { expandedParentWorkerSessionIDs.remove(id) }
                }, rowIsExpandable: hasChildren, projectOrderDrop: { sourceID, after in
                    outlineProjectionStore.moveProject(sourceID, relativeTo: project.id, after: after, visibleIDs: visibleIDs)
                }))
        }
        if !isShowingWorkerArchive {
            for host in deviceProjects.visibleHosts {
                for key in deviceControlKeys(host) {
                    groups.append(.init(id: "device-group:" + key, header: AnyView(deviceHeading(host, key: key)),
                        isSection: true, showsDisclosureIndicator: false, dataRevision: Int(truncatingIfNeeded: deviceProjects.revision)))
                }
            }
        } else {
            for host in deviceProjects.visibleHosts {
                let key = DesktopProjectDirectory.archiveKey(host.id)
                var rows = (deviceProjects.archives[host.id] ?? []).compactMap { item -> ConsoleNativeOutlineEntry? in
                    guard item.sessionKind == SessionKind.worker.rawValue else { return nil }
                    return .deviceArchive(host.id, item)
                }
                if rows.isEmpty, deviceProjects.pages[key]?.loaded == true {
                    rows.append(.empty(key, L10n("No Archived Sessions")))
                }
                if let page = deviceProjects.pages[key], !page.loading, page.error != nil || page.cursor != nil {
                    rows.append(.devicePage(key))
                }
                let revision = Int(truncatingIfNeeded: deviceProjects.revision)
                groups.append(.init(id: "device-group:" + key,
                    header: AnyView(DesktopArchiveHeading(host: host, directory: deviceProjects)),
                    rows: rows, isExpanded: true, usesSectionStyle: true, allowsCollapse: false,
                    showsDisclosureIndicator: false, structureRevision: revision, dataRevision: revision,
                    rowHeight: { _ in 44 }))
            }
        }
        if let error = deviceProjects.discoveryError {
            groups.append(.init(id: "device-group:retry", header: AnyView(Button(L10n("重试加载设备")) {
                Task { await deviceProjects.discover() }
            }.buttonStyle(.corptieLink).help(error)), isSection: true, showsDisclosureIndicator: false))
        }
        return groups
    }

    var visibleDeviceProjects: [Project] {
        guard !isShowingWorkerArchive else { return [] }
        return deviceProjects.visibleHosts.flatMap { deviceProjects.projects(on: $0) }
    }

    func deviceControlKeys(_ host: ProjectDevice) -> [String] {
        [host.id, DesktopProjectDirectory.chatsKey(host.id)].filter {
            needsDevicePageControl($0) || ($0 == host.id && deviceProjects.pages[$0] == nil)
        }
    }

    private func needsDevicePageControl(_ id: String) -> Bool {
        guard let page = deviceProjects.pages[id] else { return false }
        return page.loading || page.error != nil || page.cursor != nil
    }

    @ViewBuilder func deviceHeading(_ host: ProjectDevice, key: String) -> some View {
        if key == host.id, deviceProjects.connection(to: host) == nil,
           host.requiresExplicitConnection || deviceProjects.pages[key] == nil {
            DesktopDeviceConnection(host: host, directory: deviceProjects)
        } else {
            HStack(spacing: 5) {
                ProjectDeviceBadge(name: host.label)
                Text(key == host.id ? L10n("项目") : L10n("BOT")).font(.caption).foregroundStyle(.secondary)
                if deviceProjects.pages[key] == nil {
                    Button(L10n("加载项目")) { Task { await deviceProjects.load(key) } }.buttonStyle(.corptieLink)
                } else {
                    devicePageControl(key)
                }
            }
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
        ConsolePrimarySectionHeading(title: L10n("BOT"),
            isProcessing: isProcessing, hasUnread: hasUnread, isActive: sidebarState.isSelected)
    }

    var availableChatRoleIDs: [String] {
        guard deviceProjects.includesLocal, !isShowingWorkerArchive, sidebarRequest.search.isEmpty else { return [] }
        return entityClient.roles.compactMap { $0.status == "available" ? $0.roleId : nil }
    }

    func setChatGroup(_ id: String, expanded: Bool) {
        if expanded { collapsedGroupKeys.remove(id) } else { collapsedGroupKeys.insert(id) }
    }

    private func outlineChatGroups(_ chats: [BotChatGroup<String>], index: SessionIndexStore,
                                   searching: Bool) -> [ConsoleNativeOutlineGroup<ConsoleNativeOutlineEntry>] {
        let visible = chats.filter { group in
            guard let first = group.rows.first else { return deviceProjects.includesLocal }
            return deviceProjects.includes(first)
        }
        var anyUnread = false
        var anyRunning = false
        var result: [ConsoleNativeOutlineGroup<ConsoleNativeOutlineEntry>] = []
        for group in visible {
            let id = group.id.outlineID
            let expanded = searching || !collapsedGroupKeys.contains(id)
            let all = fullChatGroups.contains(id)
            let count = ConsoleChatPreviewPolicy.visibleCount(total: group.rows.count, showsAll: all || searching)
            let rows = group.rows.prefix(count).compactMap { index.row(id: $0) }.filter {
                $0.session.isPersonalChat && $0.session.botChatKey == group.id
            }
            let change: (Bool) -> Void = { value in
                if !searching { setChatGroup(id, expanded: value) }
            }
            var unread = false
            var running = false
            for rowID in group.rows {
                if (expanded && anyUnread && anyRunning) || (unread && running) { break }
                guard let session = index.row(id: rowID)?.session else { continue }
                unread = unread || isSessionUnread(session)
                running = running || session.executionTaskStatus == .running
            }
            anyUnread = anyUnread || unread
            anyRunning = anyRunning || running
            let title = ConsoleChatSection.header(key: group.id, firstID: group.rows.first, count: group.rows.count,
                expanded: expanded, canCreate: canCreateBotChat,
                hasUnread: unread, isProcessing: running, isActive: sidebarState.isSelected, toggle: searching ? nil : { change(!expanded) }, create: beginBotChat)
            result.append(ConsoleChatSection.group(id: id, header: AnyView(title), rows: rows, showsAll: all,
                expanded: expanded, expansionChanged: change, searching: searching, totalCount: group.rows.count))
        }
        let heading = outlineChatHeader(hasUnread: anyUnread, isProcessing: anyRunning)
        result.insert(.init(id: "assistant", header: AnyView(heading),
            rows: visible.isEmpty ? [.empty("assistant-empty", L10n("No Chats"))] : [],
            isExpanded: visible.isEmpty, isSection: !visible.isEmpty, usesSectionStyle: true,
            allowsCollapse: false, showsDisclosureIndicator: false), at: 0)
        return result
    }

    func outlineGroupEmptyRow(_ title: String) -> some View {
        Text(title)
            .font(.system(size: 11))
            .foregroundStyle(.secondary)
            .padding(.vertical, 4)
    }

    func outlineShowAllTasksButton(projectID: String, hiddenCount: Int) -> some View {
        Button {
            if !outlineFullyExpandedProjectIDs.insert(projectID).inserted {
                outlineFullyExpandedProjectIDs.remove(projectID)
            }
        } label: {
            HStack(spacing: 8) {
                Text(L10n("早前任务"))
                Spacer(minLength: 4)
                Text(String(hiddenCount)).monospacedDigit()
                ConsoleDisclosureChevron(isExpanded: outlineFullyExpandedProjectIDs.contains(projectID))
            }
            .font(.system(size: 12))
            .foregroundStyle(.secondary)
            .padding(.leading, 34).padding(.trailing, 12)
            .frame(height: 28).contentShape(Rectangle())
        }
        .buttonStyle(.corptieInline)
        .accessibilityValue(outlineFullyExpandedProjectIDs.contains(projectID) ? L10n("已展开") : L10n("已收起"))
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
        sessionCount: Int, branchBelowName: Bool,
        hasUnread: Bool,
        isWorking: Bool
    ) -> some View {
        let isExpanded = outlineProjectIsExpanded(project.id)
        return ConsoleProjectOutlineHeader(
            project: project, workspaceRoot: workspaceRoot, device: deviceProjects.titleDevice(for: project.id),
            isExpanded: isExpanded,
            isSelected: selectedProjectId == project.id,
            isWorking: isWorking,
            hasUnread: hasUnread, sessionCount: sessionCount, branchBelowName: branchBelowName,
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
                row: row, projectName: navigationMode == .sessionList ? project.projectTitle : nil, isSelected: selectionController.presentationSessionID == session.id) {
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
            Button(L10n("刷新会话"), systemImage: "arrow.clockwise") { Task { await deviceProjects.load(project.id) } }
        } else {
            Button(L10n("批量删除任务会话…"), systemImage: "checklist") {
                cleanupScope = .init(projectId: project.id, automatic: false)
            }.disabled(!canStartSessionCleanup)
            Button(L10n("清理已完成会话…"), systemImage: "checkmark.circle") {
                cleanupScope = .init(projectId: project.id, automatic: true)
            }.disabled(!canStartSessionCleanup)
            Divider()
            Button(L10n("编辑"), systemImage: "square.and.pencil") { projectPendingEdit = project }
            Divider()
            Button(L10n("删除"), systemImage: "trash", role: .destructive) { projectPendingDeletion = project }
        }
    }

    var outlinePreparationKey: ConsoleOutlineProjectionKey {
        ConsoleOutlineProjectionKey(entityRevision: entityGroupingRevision,
            sessionRevision: outlineSort == .updated ? sessionIndexStore.outlineActivityRevision : 0,
            search: searchText, sort: outlineSort, expandedWorkerSessionIDs: isShowingWorkerArchive ? expandedParentWorkerSessionIDs : [],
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

    var outlineTasksByProjectID: [String: [CorptieWorkerSession]] { outlineProjection.tasksByProjectID }

    var outlineTaskActivity: [String: String] {
        guard outlineSort == .updated else { return [:] }
        var activity: [String: String] = [:]
        for row in backendClient.sessions where !row.isCoordinationShadow {
            if let id = row.workerSessionId, let time = row.sortAt {
                activity[id] = max(time, activity[id] ?? "")
            }
        }
        return activity
    }

    func sortedOutlineTasks(_ tasks: [CorptieWorkerSession], activity: [String: String]? = nil) -> [CorptieWorkerSession] {
        guard outlineSort != .standard else { return tasks }
        let activity = activity ?? outlineTaskActivity
        return outlineSort.ordered(tasks, id: { $0.id }, title: { $0.title },
                                   sortAt: { activity[$0.id] ?? $0.createdAt })
    }

    var outlineWorkerRowsByProjectID: [String: [SessionRowModel]] {
        let taskProjectIDs = Dictionary(uniqueKeysWithValues: entityClient.tasks.map { ($0.id, $0.projectId) })
        return Dictionary(
            grouping: searchFilteredRows.filter { $0.session.resolvedSessionKind == .worker && $0.session.isVisibleInSessionList
                && $0.session.workerSessionId.map(taskSessionCleanup.hiddenWorkerSessionIDs.contains) != true },
            by: { row in
                row.session.projectId
                    ?? row.session.workerSessionId.flatMap { taskProjectIDs[$0] }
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
        .padding(.bottom, MainWindowNavigationRail.clearance)
    }

    var selectedProject: Project? {
        guard let selectedProjectId else { return nil }
        return backendClient.appState.project(selectedProjectId)
    }

    var selectedTask: CorptieWorkerSession? {
        guard let selectedWorkerSessionId else { return nil }
        return backendClient.appState.task(selectedWorkerSessionId)
    }

    var assistantSessionRows: [SessionRowModel] {
        let rows = searchFilteredRows.filter { $0.session.isPersonalChat }
        return ProjectOutlineSort.updated.ordered(rows, id: { $0.session.id }, title: { $0.session.title },
                                   sortAt: { $0.session.sortAt ?? "" }, pinned: { $0.session.pinned == true })
    }

    var projectChatRows: [SessionRowModel] {
        guard let selectedProjectId else { return [] }
        return searchFilteredRows.filter {
            $0.session.resolvedSessionKind == .projectChat
                && $0.session.projectId == selectedProjectId
        }
    }

    var visibleProjectTasks: [CorptieWorkerSession] {
        guard let selectedProjectId else { return [] }
        let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
        return sortedOutlineTasks(entityClient.tasks
            .filter { ($0.sessionPurpose ?? .ordinary) == .ordinary && $0.projectId == selectedProjectId && $0.archived != true }
            .filter { task in
                query.isEmpty
                    || task.title.localizedCaseInsensitiveContains(query)
            })
    }
}

/// Stable resource identities cross the AppKit row boundary; existing SwiftUI
/// controls continue to own task/session selection and context menus.
enum ConsoleNativeOutlineEntry: Identifiable {
    case session(SessionRowModel)
    case task(CorptieWorkerSession)
    case childPage(CorptieWorkerSession)
    case pendingChild(PendingOutlineChild, CorptieWorkerSession)
    case projectChat(Project)
    case empty(String, String)
    case more(String, Int)
    case moreChats(String)
    case devicePage(String)
    case deviceArchive(String, ClientSession)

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
            }, sortAt: { _ in "" })
        case .updated:
            break
        }
        let dated = rows.map { entry -> (row: Self, sortAt: String, pinned: Bool) in
            switch entry {
            case .task(let task):
                return (entry, taskActivity[task.id] ?? task.createdAt, false)
            case .projectChat(let project):
                let session = discussion(project.id)
                return (entry, session?.sortAt ?? "", session?.pinned == true)
            case .session(let row):
                return (entry, row.session.sortAt ?? "", row.session.pinned == true)
            default:
                return (entry, "", false)
            }
        }
        return ProjectOutlineSort.updated.ordered(dated, id: { $0.row.id }, title: { _ in "" },
            sortAt: { $0.sortAt }, pinned: { $0.pinned }).map(\.row)
    }

    @MainActor var cardRowHeight: CGFloat? {
        sessionRowHeight.map { $0 + 2 * ConsoleSessionItemLayout.cardVerticalInset }
    }

    @MainActor var sessionRowHeight: CGFloat? {
        switch self {
        case .session(let row): ConsoleSessionItemLayout.resolve(kind: row.session.resolvedSessionKind, showsProject: false).height
        case .task: ConsoleSessionItemLayout.groupedTask.height
        case .projectChat: ConsoleSessionItemLayout.compact.height
        case .childPage, .pendingChild, .empty, .more, .moreChats, .devicePage, .deviceArchive: nil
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
        case .deviceArchive(let host, let item): "device-archive:" + host + ":" + item.id
        case .moreChats(let groupID): "more-chats:" + groupID
        }
    }
}
