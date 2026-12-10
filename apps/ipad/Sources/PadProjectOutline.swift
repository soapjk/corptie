import SwiftUI
import CorptieClientCore
import CorptieConversation

struct PadProjectOutline: View {
    let connection: PadConnection
    @Bindable var workspace: PadWorkspace
    let projectAvatars: PadProjectAvatarStore
    let entityCommands: PadEntityCommandState
    let isActive: Bool
    @Binding var expandedProjectIDs: Set<String>
    @Binding var isChatExpanded: Bool
    let showsPersistentSelection: Bool
    let onOpenSession: (String) -> Void
    let openCreation: (String?) -> Void
    let createTask: (ClientProject) -> Void
    var createChild: (ClientTask) -> Void = {_ in}
    let onEntityRoute: (PadEntityRoute) -> Void
    @AppStorage("corptie.mobile.projectOutlineSort") private var sortRaw = PadOutlineSort.standard.rawValue
    @AppStorage("corptie.mobile.projectOutlineView") private var viewMode = "groups"
    @State private var orderedProjects: [ClientProject] = []
    @State private var archivedSessions: [ClientSession] = []
    @State private var archiveLoaded = false
    @State private var expandedParentIDs: Set<String> = []
    @State private var hierarchyProjection = PadTaskOutlineHierarchy()
    @State private var revealedSelection: String?
    @State private var projectNames: [String: String] = [:]
    @State private var rootWorkerIDs = Set<String>()
    @State private var workerSessions: [ClientSession] = []
    @State private var workersByProject: [String: [ClientSession]] = [:]
    @State private var taskMetadata: [String: ClientTask] = [:]
    @State private var actionChat: ClientSession?
    @State private var chatTitle = ""
    @State private var renamingChat = false
    @State private var deletingChat = false
    @State private var modifyingChat = false
    @State private var visibleChats: [ClientSession] = []
    @State private var isSearching = false
    @State private var searchText = ""
    @State private var showingArchived = false
    @State private var selectedArchivedTask: ClientTask?
    @State private var processingTarget: ConflictProcessingTarget?
    @State private var startupRecoveryTask: ClientTask?
    @State private var fullyExpandedProjectIDs = Set<String>()
    @FocusState private var searchFocused: Bool
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @ScaledMetric(relativeTo: .headline) private var phoneHeaderFontSize: CGFloat = 16
    @ScaledMetric(relativeTo: .caption) private var tabletHeaderFontSize: CGFloat = 11
    private var sort: PadOutlineSort { PadOutlineSort(rawValue: sortRaw) ?? .standard }
    private var hasSearch: Bool { !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    private var isPhone: Bool { UIDevice.current.userInterfaceIdiom == .phone }
    private var headerFont: Font { .system(size: isPhone ? phoneHeaderFontSize : tabletHeaderFontSize, weight: .semibold) }
    private var rowFont: Font { isPhone ? .system(size: 15, weight: .semibold) : ProjectOutlineMetrics.rowTitleFont }
    private var rowPadding: CGFloat { isPhone ? 8 : ProjectOutlineMetrics.rowPadding }
    private var headerPadding: CGFloat { isPhone ? 8 : ProjectOutlineMetrics.headerPadding }

    private var selectedProjectID: String? {
        workspace.selection.flatMap { workspace.sessionsByID[$0]?.projectId }
    }

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 8) {
                if let notice = connection.connectionStatusNotice(reconnectFailed: workspace.realtimeReconnectFailed) {
                    HStack {
                        Label(notice, systemImage: "wifi.slash")
                        Spacer(minLength: 8)
                        if connection.connected, connection.networkAvailable, connection.recoveryBlockedMessage == nil {
                            Button("重试") { connection.retryRealtimeRecovery() }
                                .buttonStyle(.plain)
                                .frame(minHeight: 44)
                                .accessibilityLabel("重新连接服务器")
                        }
                    }
                        .font(.subheadline)
                        .foregroundStyle(.red)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .background(Color(uiColor: .secondarySystemBackground),
                                    in: RoundedRectangle(cornerRadius: 8))
                        .accessibilityIdentifier("server-connection-status")
                }
                if !showingArchived { chatGroup }
                if showingArchived && archiveLoaded && workerSessions.isEmpty {
                    Text("没有归档 Task")
                        .font(.caption).foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity).padding()
                }
                if viewMode == "tasks" {
                    ForEach(workerSessions) { session in
                        workerRow(session)
                        Text(session.projectId.flatMap { projectNames[$0] } ?? "项目")
                            .font(.caption2).foregroundStyle(.secondary)
                    }
                } else {
                    ForEach(orderedProjects) { project in projectGroup(project) }
                }
                if workspace.projectCursor != nil || workspace.taskCursor != nil || workspace.sessionCursor != nil {
                    Color.clear
                        .frame(height: 16)
                        .task {
                            guard !connection.busy else { return }
                            await workspace.inventory(connection, more: true)
                        }
                }
            }
            .padding(.horizontal, ConsoleProjectOutlineMetrics.groupHorizontalInset)
            .padding(.vertical, 4)
            .environment(\.layoutDirection, .leftToRight)
        }
        // The floating iPhone tab bar is outside this scroll view. Keep the
        // final row scrollable above it without adding a visible full-width bar.
        .contentMargins(.bottom, isPhone ? 82 : 0, for: .scrollContent)
        .environment(\.layoutDirection, .rightToLeft)
        .scrollIndicators(.automatic)
        .task(id: [String(showingArchived), connection.address, connection.automationNotificationScope,
                   String(connection.connected), String(isActive), String(workspace.tasks.filter(\.archived).count)]) {
            archivedSessions = []
            archiveLoaded = false
            rebuildOrder()
            guard isActive, showingArchived, connection.connected else { return }
            await connection.perform(independent: true) {
                let api = ClientInventory(transport: try await connection.transport())
                var cursor: String?
                var sessions: [ClientSession] = []
                repeat {
                    let page = try await api.sessions(cursor: cursor, archived: true)
                    guard !Task.isCancelled else { return }
                    sessions.append(contentsOf: page.items)
                    cursor = page.nextCursor
                } while cursor != nil
                archivedSessions = sessions
                archiveLoaded = true
                rebuildOrder()
            }
        }
        .safeAreaInset(edge: .top, spacing: 0) { outlineToolbar }
        .background(WorkbenchCanvasSurface.color)
        .alert("重命名聊天", isPresented: $renamingChat, presenting: actionChat) { chat in
            TextField("会话名称", text: $chatTitle)
            Button("保存") { modifyChat(chat, title: chatTitle.trimmingCharacters(in: .whitespacesAndNewlines)) }
                .disabled(chatTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            Button("取消", role: .cancel) {}
        }
        .alert("删除聊天？", isPresented: $deletingChat, presenting: actionChat) { chat in
            Button("删除", role: .destructive) { modifyChat(chat, title: nil) }
            Button("取消", role: .cancel) {}
        } message: { chat in
            Text("将删除「\(chat.title)」及其会话记录。")
        }
        .sheet(item: $processingTarget) { target in
            PadConflictProcessingPanel(target: target, connection: connection)
        }
        .sheet(item: $startupRecoveryTask) { task in
            ConversationTaskStartupRecovery(taskId: task.id, api: {
                guard let source = workspace.sessions.first(where: { $0.projectId == task.projectId && $0.sessionKind == "projectChat" })
                    ?? workspace.sessions.first(where: { $0.projectId == task.projectId && $0.taskId == (task.parentTaskId ?? task.id) }) else {
                    throw ClientConnectionError.invalidResponse
                }
                return ClientTaskStartupAPI(transport: try await connection.transport(), route: .paired, sourceSessionId: source.logicalSessionId ?? source.id, logicalSessionID: task.logicalSessionId)
            }, openSession: onOpenSession, openParent: { parentId in
                if let sessionId = workspace.sessionIDByTaskID[parentId] { onOpenSession(sessionId) }
            })
        }
        .onChange(of: workspace.projects, initial: true) { _, _ in rebuildOrder() }
        .onChange(of: workspace.tasks) { _, _ in rebuildOrder(); revealSelectedChild() }
        .onChange(of: workspace.selection, initial: true) { _, _ in
            revealedSelection = nil
            revealSelectedChild()
        }
        .onChange(of: "\(connection.automationNotificationScope)|\(connection.address)", initial: true) { _, _ in
            workspace.prepareTaskChildrenScope(connection)
            expandedParentIDs.removeAll()
            revealedSelection = nil
            revealSelectedChild()
        }
        .onChange(of: expandedParentIDs) { _, _ in rebuildOrder() }
        .onChange(of: sortRaw) { _, _ in rebuildOrder() }
        .onChange(of: viewMode) { _, _ in rebuildOrder() }
        .onChange(of: searchText) { _, _ in rebuildOrder() }
        .onChange(of: showingArchived) { _, _ in rebuildOrder() }
        .onChange(of: workspace.sessions) { _, _ in rebuildOrder() }
        .onChange(of: workspace.latestSessionActivityByProject) { _, activity in
            guard sort == .updated else { return }
            rebuildOrder()
        }
        .onChange(of: workspace.latestSessionActivityByTask) { _, activity in
            guard sort == .updated else { return }
            rebuildOrder()
        }
        .confirmationDialog("归档 Task", isPresented: Binding(
            get: { selectedArchivedTask != nil },
            set: { if !$0 { selectedArchivedTask = nil } }
        ), titleVisibility: .visible, presenting: selectedArchivedTask) { task in
            Button("恢复 Task") { toggleTaskArchive(task) }
            Button("编辑 Task") { onEntityRoute(.editTask(task)) }
        } message: { task in
            Text(task.title)
        }
    }

    private func rebuildOrder() {
        let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
        orderedProjects = sort.projects(workspace.projects, latestSessionActivity: workspace.latestSessionActivityByProject)
        projectNames = Dictionary(workspace.projects.map { ($0.id, $0.name) }, uniquingKeysWith: { first, _ in first })
        let orderedTasks = sort.tasks(workspace.tasks, latestSessionActivity: workspace.latestSessionActivityByTask,
                                 showingArchived: showingArchived).filter {
            query.isEmpty || $0.title.localizedCaseInsensitiveContains(query)
                    || (projectNames[$0.projectId] ?? "").localizedCaseInsensitiveContains(query)
        }
        hierarchyProjection = PadTaskOutlineHierarchy(filtered: orderedTasks, inventory: workspace.tasks,
            expanded: expandedParentIDs, searching: !query.isEmpty)
        taskMetadata = Dictionary(workspace.tasks.map { ($0.id, $0) }, uniquingKeysWith: { _, newer in newer })
        let matching = (showingArchived ? archivedSessions : workspace.sessions).filter { session in
            guard session.sessionKind == "worker", (session.sessionPurpose ?? .ordinary) == .ordinary,
                  let projectID = session.projectId else { return false }
            return query.isEmpty || session.title.localizedCaseInsensitiveContains(query)
                || projectNames[projectID]?.localizedCaseInsensitiveContains(query) == true
        }
        let sorted = sort.ordered(matching, id: { $0.id }, title: { $0.title },
                                  updatedAt: { $0.updatedAt }, activityAt: { $0.lastMessageAt })
        let visibleIDs = Set(sorted.map(\.id))
        let children = Dictionary(grouping: sorted) { session -> String? in
            guard !showingArchived, let taskID = session.taskId, let parentTaskID = taskMetadata[taskID]?.parentTaskId,
                  let parent = taskMetadata[parentTaskID]?.logicalSessionId, parent != session.id,
                  visibleIDs.contains(parent) else { return nil }
            return parent
        }
        let roots = children[nil] ?? []
        rootWorkerIDs = Set(roots.map(\.id))
        var ordered: [ClientSession] = []
        var visited = Set<String>()
        func append(_ session: ClientSession) {
            guard visited.insert(session.id).inserted else { return }
            ordered.append(session)
            if hasSearch || session.taskId.map(expandedParentIDs.contains) == true {
                for child in children[session.id] ?? [] { append(child) }
            }
        }
        for root in roots { append(root) }
        workerSessions = ordered
        workersByProject = Dictionary(grouping: workerSessions, by: { $0.projectId ?? "" })
        if !query.isEmpty || showingArchived {
            orderedProjects = orderedProjects.filter {
                workersByProject[$0.id] != nil || (!showingArchived && $0.name.localizedCaseInsensitiveContains(query))
            }
        }
        let chats = showingArchived ? [] : workspace.independentSessions.filter {
            query.isEmpty || $0.title.localizedCaseInsensitiveContains(query)
        }
        visibleChats = sort.ordered(chats, id: { $0.id }, title: { $0.title },
                                   updatedAt: { $0.updatedAt }, activityAt: { $0.lastMessageAt })
    }

    private func revealSelectedChild() {
        guard let selected = workspace.selection,
              selected != revealedSelection,
              let taskID = workspace.sessionsByID[selected]?.taskId,
              let child = workspace.tasks.first(where: { $0.id == taskID }) else { return }
        revealedSelection = selected
        guard let parent = child.parentTaskId else { return }
        expandedProjectIDs.insert(child.projectId)
        fullyExpandedProjectIDs.insert(child.projectId)
        expandedParentIDs.insert(parent)
        if let parentTask = workspace.tasks.first(where: { $0.id == parent }) {
            Task { await workspace.loadTaskChildren(parentTask, connection: connection) }
        }
    }

    private var outlineToolbar: some View {
        VStack(spacing: 4) {
        PlatformProjectOutlineToolbar(
            topInset: isPhone ? 0 : PlatformProjectOutlineLayout.verticalInset
        ) {
            Menu {
                Picker("排序方式", selection: $sortRaw) {
                    ForEach(PadOutlineSort.allCases, id: \.rawValue) { mode in
                        Text(mode.title).tag(mode.rawValue)
                    }
                }
            } label: { PlatformProjectOutlineToolbarGlyph(symbol: "arrow.up.arrow.down") }
            .platformProjectOutlineToolbarControl()
            .accessibilityLabel("排序方式")
            .accessibilityValue(sort.title)
            .accessibilityIdentifier("project-outline-sort")
            Menu {
                Picker("视图", selection: $viewMode) {
                    Text("项目分组").tag("groups")
                    Text("卡片").tag("tasks")
                }
            } label: {
                PlatformProjectOutlineToolbarGlyph(
                    symbol: viewMode == "tasks" ? "rectangle.grid.2x2" : "rectangle.3.group"
                )
            }
            .platformProjectOutlineToolbarControl()
            .accessibilityLabel("切换视图")
            .accessibilityValue(viewMode == "tasks" ? "卡片" : "项目分组")
            .accessibilityIdentifier("project-outline-view")
            Button {
                isSearching = true
                searchFocused = true
            } label: { PlatformProjectOutlineToolbarGlyph(symbol: "magnifyingglass") }
            .platformProjectOutlineToolbarControl()
            .accessibilityLabel("搜索").accessibilityIdentifier("project-outline-search")
            Button {
                showingArchived.toggle()
            } label: {
                PlatformProjectOutlineToolbarGlyph(
                    symbol: showingArchived ? "archivebox.fill" : "archivebox",
                    color: showingArchived ? .accentColor : .primary
                )
            }
            .platformProjectOutlineToolbarControl()
            .accessibilityLabel(showingArchived ? "返回活动 Task" : "查看归档 Task")
            .accessibilityIdentifier("project-outline-archive")
        } trailing: {
            Button { openCreation(selectedProjectID) } label: { PlatformProjectOutlineToolbarGlyph(symbol: "plus") }
            .platformProjectOutlineToolbarControl()
            .accessibilityLabel("新建会话")
            .accessibilityIdentifier("project-outline-create")
        }
        if isSearching {
            HStack {
                Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                TextField("搜索项目、Task 和聊天", text: $searchText)
                    .textFieldStyle(.plain).focused($searchFocused)
                    .submitLabel(.search)
                Button {
                    searchText = ""
                    isSearching = false
                    searchFocused = false
                } label: { Image(systemName: "xmark.circle.fill") }
                .accessibilityLabel("关闭搜索")
            }
            .padding(8)
            .background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 8))
            .padding(.horizontal, PlatformProjectOutlineLayout.horizontalInset)
            .padding(.bottom, PlatformProjectOutlineLayout.verticalInset)
        }
        }
        .buttonStyle(.plain)
        .environment(\.layoutDirection, .leftToRight)
    }

    // MARK: Chat group (independent Sessions)

    private var chatGroup: some View {
        VStack(alignment: .leading, spacing: 2) {
            Button(action: toggleChat) {
                HStack(spacing: 0) {
                    ProjectOutlineDisclosureChevron(isExpanded: isChatExpanded || hasSearch)
                    HStack(spacing: 7) {
                        ChatGroupIcon()
                        Text("聊天")
                            .font(headerFont)
                            .foregroundStyle(selectedProjectID == nil ? Color.primary : Color.secondary)
                            .lineLimit(1)
                        Spacer(minLength: 0)
                        if workspace.hasUnreadIndependentSessions {
                            UnreadSessionDot()
                        }
                    }
                }
                .padding(.vertical, headerPadding)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("聊天")
            .accessibilityValue(isChatExpanded || hasSearch ? "已展开" : "已折叠")
            .accessibilityIdentifier("outline-chat-header")
            .contextMenu {
                Button {
                    onEntityRoute(.createChat)
                } label: {
                    Label("新建 Chat", systemImage: "plus.bubble")
                }
                .disabled(!connection.connected || entityCommands.isBusy)
                .accessibilityIdentifier("outline-create-chat")
            }
            if isChatExpanded || hasSearch {
                if visibleChats.isEmpty {
                    emptyRow(showingArchived ? "归档 Task 显示在项目分组中" : "暂无匹配聊天")
                } else {
                    ForEach(visibleChats) { session in
                        sessionRow(session)
                            .contextMenu {
                                Button {
                                    actionChat = session
                                    chatTitle = session.title
                                    renamingChat = true
                                } label: { Label("重命名", systemImage: "pencil") }
                                .disabled(!connection.connected || modifyingChat)
                                Button(role: .destructive) {
                                    actionChat = session
                                    deletingChat = true
                                } label: { Label("删除", systemImage: "trash") }
                                .disabled(!connection.connected || modifyingChat)
                            }
                            .padding(.leading, ConsoleProjectOutlineMetrics.childIndent)
                            .background(ProjectOutlineSelectionBackground(
                                isSelected: showsPersistentSelection && workspace.selection == session.id))
                    }
                }
            }
        }
    }

    private func modifyChat(_ chat: ClientSession, title: String?) {
        guard !modifyingChat else { return }
        modifyingChat = true
        let name = title == nil ? "删除聊天" : "重命名聊天"
        Task { @MainActor in
            defer { modifyingChat = false }
            do {
                let api = ClientSessionAPI(transport: try await connection.transport())
                if let title { try await api.renameChat(sessionID: chat.id, title: title) }
                else { try await api.deleteChat(sessionID: chat.id) }
                PadOperationNotifications.shared.complete(.init(category: .environment, outcome: .succeeded,
                    name: name, summary: title ?? chat.title))
                await workspace.inventory(connection)
            } catch {
                PadOperationNotifications.shared.complete(.init(category: .environment,
                    outcome: OperationNotificationOutcome.errorOutcome(error), name: name, summary: PadConnection.explain(error)))
            }
        }
    }

    private func toggleChat() {
        guard !hasSearch else { return }
        withAnimation(ConsoleProjectOutlineMetrics.disclosureAnimation) { isChatExpanded.toggle() }
    }

    private func sessionRow(_ session: ClientSession) -> some View {
        Button {
            onOpenSession(session.id)
        } label: {
            HStack(spacing: ProjectOutlineMetrics.rowSpacing) {
                SessionExecutionDot(state: SessionExecutionState(executionStatus: session.executionStatus))
                Text(session.title)
                    .font(rowFont)
                    .lineLimit(1)
                Spacer(minLength: 0)
                if workspace.unreadSessionIDs.contains(session.id) {
                    UnreadSessionDot()
                }
            }
            .padding(.vertical, rowPadding)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityValue(showsPersistentSelection && workspace.selection == session.id ? "已选中" : "")
        .accessibilityIdentifier("outline-session-\(session.id)")
    }

    // MARK: Project group

    @ViewBuilder private func workerRow(_ session: ClientSession) -> some View {
        if let task = session.taskId.flatMap({ taskMetadata[$0] }) {
            hierarchyTaskRow(task, session: session)
        } else {
            sessionRow(session)
        }
    }

    private func projectGroup(_ project: ClientProject) -> some View {
        let isExpanded = expandedProjectIDs.contains(project.id) || hasSearch
        let showsAll = fullyExpandedProjectIDs.contains(project.id) || hasSearch || showingArchived
        return LazyVStack(alignment: .leading, spacing: 0) {
            projectHeader(project, isExpanded: isExpanded)
            if isExpanded {
                let workers = workersByProject[project.id] ?? []
                let roots = workers.indices.filter { rootWorkerIDs.contains(workers[$0].id) }
                let limit = ProjectOutlineTaskDisclosurePolicy.defaultVisibleCount
                let visible = showsAll || roots.count <= limit ? workers.count : roots[limit]
                ForEach(workers.prefix(visible)) { session in
                    workerRow(session)
                        .padding(.leading, ConsoleProjectOutlineMetrics.childIndent)
                        .background(ProjectOutlineSelectionBackground(isSelected: showsPersistentSelection && workspace.selection == session.id))
                }
                if workers.count > visible { showAllTasksButton(projectID: project.id, hiddenCount: roots.count - limit) }
            }
        }
        // Lazy project avatar fetch; the store dedups by (project, updatedAt) so re-appearance is free.
        .onChange(of: project.updatedAt, initial: true) { projectAvatars.ensure(project, connection: connection) }
    }

    private func projectHeader(_ project: ClientProject, isExpanded: Bool) -> some View {
        let toggle = { toggleProject(project.id) }
        let isSelected = selectedProjectID == project.id
        let discussions = workspace.discussionsByProject[project.id] ?? []
        return ProjectOutlineHeaderRow(minimumHeight: 44, toggleExpanded: toggle) {
            Button(action: toggle) {
                HStack(spacing: 0) {
                    ProjectOutlineDisclosureChevron(isExpanded: isExpanded)
                    HStack(spacing: 7) {
                        PadProjectAvatar(project: project, size: isPhone ? 28 : ProjectOutlineMetrics.headerIconSize,
                            image: projectAvatars.image(for: project))
                        ConsoleProjectTitle(title: project.name,
                            isWorking: workspace.processingProjectIDs.contains(project.id),
                            isActive: isActive)
                            .font(headerFont)
                            .foregroundStyle(isSelected ? Color.primary : Color.secondary)
                            .lineLimit(dynamicTypeSize.isAccessibilitySize ? 2 : 1)
                    }
                }
                .padding(.vertical, headerPadding)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(project.name)
            .accessibilityValue(isExpanded ? "已展开" : "已折叠")
            .accessibilityIdentifier("project-header-\(project.id)")

        } discussion: {
            if discussions.count == 1, let discussion = discussions.first {
                projectDiscussionButton(discussion).padding(.leading, 6)
            } else if !discussions.isEmpty {
              ViewThatFits(in: .horizontal) {
                HStack(spacing: 6) {
                  ForEach(discussions) { discussion in
                    projectDiscussionButton(discussion)
                  }
                }
                .fixedSize(horizontal: true, vertical: false)
                Menu {
                    ForEach(discussions) { discussion in
                        let states = [showsPersistentSelection && workspace.selection == discussion.id ? "已选中" : "",
                            workspace.unreadSessionIDs.contains(discussion.id) ? "未读" : "",
                            SessionExecutionState(executionStatus: discussion.executionStatus) == .running ? "运行中" : ""]
                            .filter { !$0.isEmpty }.joined(separator: " · ")
                        Button { onOpenSession(discussion.id) } label: {
                            Label(states.isEmpty ? discussion.title : "\(discussion.title) · \(states)", systemImage: "bubble.left")
                        }
                    }
                } label: {
                    ProjectDiscussionLabel(isSelected: showsPersistentSelection && discussions.contains { workspace.selection == $0.id },
                        isRunning: discussions.contains { SessionExecutionState(executionStatus: $0.executionStatus) == .running },
                        isActive: isActive, hasUnread: discussions.contains { workspace.unreadSessionIDs.contains($0.id) },
                        title: discussions.count > 1 ? "讨论 \(discussions.count)" : "讨论", minimumHitHeight: 44)
                }
                .buttonStyle(.plain)
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
                .fixedSize()
                .accessibilityLabel("选择项目讨论")
                .accessibilityIdentifier("project-discussions-menu-\(project.id)")
              }
              .padding(.leading, 6)
            }
        } actions: {
            if !isExpanded, workspace.unreadProjectIDs.contains(project.id) {
                UnreadSessionDot()
            }
        }
        .contextMenu {
            Button {
                createTask(project)
            } label: {
                Label("新建 Task", systemImage: "plus")
            }
            .disabled(entityCommands.isBusy)
            Divider()
            Button {
                onEntityRoute(.editProject(project))
            } label: {
                Label("编辑", systemImage: "square.and.pencil")
            }
            .disabled(entityCommands.isBusy)
            Divider()
            Button(role: .destructive) {
                onEntityRoute(.deleteProject(project))
            } label: {
                Label("删除", systemImage: "trash")
            }
            .disabled(entityCommands.isBusy)
        }
    }

    private func projectDiscussionButton(_ discussion: ClientSession) -> some View {
        ProjectDiscussionButton(isSelected: showsPersistentSelection && workspace.selection == discussion.id,
            isRunning: SessionExecutionState(executionStatus: discussion.executionStatus) == .running,
            isActive: isActive, hasUnread: workspace.unreadSessionIDs.contains(discussion.id),
            accessibilityState: showsPersistentSelection && workspace.selection == discussion.id ? "已选中"
                : workspace.unreadSessionIDs.contains(discussion.id) ? "未读会话" : "",
            minimumHitHeight: 44) { onOpenSession(discussion.id) }
            .accessibilityIdentifier("project-discussion-\(discussion.id)")
    }

    private func toggleProject(_ id: String) {
        guard !hasSearch else { return }
        withAnimation(ConsoleProjectOutlineMetrics.disclosureAnimation) {
            if expandedProjectIDs.contains(id) {
                fullyExpandedProjectIDs.remove(id)
                expandedProjectIDs.remove(id)
            } else {
                expandedProjectIDs.insert(id)
            }
        }
    }

    private func showAllTasksButton(projectID: String, hiddenCount: Int) -> some View {
        Button {
            fullyExpandedProjectIDs.insert(projectID)
        } label: {
            Label("展开其余 \(hiddenCount) 个 Task", systemImage: "chevron.down")
                .font(isPhone ? .caption : .system(size: 10, weight: .medium))
                .foregroundStyle(.secondary)
                .padding(.vertical, rowPadding)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .padding(.leading, ConsoleProjectOutlineMetrics.childIndent + 24)
        .accessibilityLabel("展开全部 Task，还剩 \(hiddenCount) 个")
    }

    private func hierarchyTaskRow(_ task: ClientTask, session: ClientSession) -> some View {
        let count = max(task.hierarchy?.childCount ?? 0, hierarchyProjection.childCountByParent[task.id] ?? 0)
        let parent = count > 0
        let expanded = hasSearch || expandedParentIDs.contains(task.id)
        return VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 0) {
                taskRow(task, session: session)
                    .frame(minHeight: 44)
                if !showingArchived, let activity = task.hierarchy?.activity,
                   activity.phase == "conflict_resolution", let target = activity.sessionId {
                    Button {
                        processingTarget = .init(sessionID: target, messageID: activity.messageId,
                                                 title: activity.title, reason: activity.reason, jobID: activity.jobId)
                    } label: {
                        Label(activity.title, systemImage: activity.symbol)
                            .font(.caption).frame(minHeight: 44)
                    }
                    .buttonStyle(.plain)
                    .accessibilityHint("打开合并冲突处理会话")
                }
                if parent || task.hierarchy?.reclamationBatch != nil {
                    Button {
                        if !expandedParentIDs.insert(task.id).inserted {
                            expandedParentIDs.remove(task.id)
                        } else {
                            Task { await workspace.loadTaskChildren(task, connection: connection) }
                        }
                    } label: {
                        HStack(spacing: 3) {
                            Text(task.hierarchy?.disclosureSummary() ?? "0/\(count)")
                                .font(.caption2.monospacedDigit())
                            Image(systemName: expanded ? "chevron.down" : "chevron.right").font(.caption)
                        }
                        .foregroundStyle(.secondary).frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(hasSearch)
                    .accessibilityLabel("\(expanded ? "收起" : "展开")\(task.title)的子任务")
                    .accessibilityValue(expanded ? "已展开" : "已收起")
                    .accessibilityIdentifier("task-children-disclosure-\(task.id)")
                }
            }
            .padding(.leading, CGFloat(min(hierarchyProjection.depthByTaskID[task.id] ?? 0, 6)) * 24)
            if let parentID = hierarchyProjection.footerParentByRowID[task.id],
               let parentTask = hierarchyProjection.taskByID[parentID] {
                childrenFooter(parentTask)
                    .padding(.leading, 64)
            }
        }
    }

    @ViewBuilder private func childrenFooter(_ parent: ClientTask) -> some View {
        if workspace.taskChildrenLoading.contains(parent.id) {
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text("正在加载子任务…").font(.caption).foregroundStyle(.secondary)
            }.frame(minHeight: 44)
                .accessibilityIdentifier("task-children-loading-\(parent.id)")
        } else if let error = workspace.taskChildrenErrors[parent.id] {
            VStack(alignment: .leading, spacing: 2) {
                Text(error).font(.caption).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                Button("重试加载子任务") {
                    Task { await workspace.loadTaskChildren(parent, connection: connection,
                        more: workspace.taskChildrenCursors[parent.id] != nil, force: true) }
                }.font(.caption).frame(minHeight: 44).buttonStyle(.plain)
                    .accessibilityIdentifier("task-children-retry-\(parent.id)")
            }
        } else if workspace.taskChildrenCursors[parent.id] != nil {
            Button {
                Task { await workspace.loadTaskChildren(parent, connection: connection, more: true) }
            } label: {
                Label("加载更多子任务", systemImage: "chevron.down")
                    .font(.caption).foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .contentShape(Rectangle())
            }.buttonStyle(.plain)
                .accessibilityIdentifier("task-children-more-\(parent.id)")
        } else if workspace.loadedTaskChildrenVersions[parent.id] != nil,
                  (hierarchyProjection.childCountByParent[parent.id] ?? 0) == 0 {
            Text(showingArchived ? "没有归档子任务" : "没有可显示的子任务")
                .font(.caption).foregroundStyle(.secondary).frame(minHeight: 44)
        }
    }
    private func taskRow(_ task: ClientTask, session: ClientSession) -> some View {
        let sessionID: String? = session.id
        // Use the same activity projection that drives the running Project title.
        let activity = workspace.activityByTaskID[task.id]
            ?? .resolve(hasBinding: sessionID != nil, sessionExecutionStatus: nil,
                        taskExecutionStatus: task.executionStatus)
        let isDeleting = task.deletionStatus == "deleting"
        let reclamation = (task.hierarchy?.activity).flatMap {
            ["reclamation", "reclamation_request"].contains($0.phase) ? $0 : nil
        }
        return Button {
            if showingArchived {
                selectedArchivedTask = task
            } else if let sessionID, !workspace.sessionIsKnownUnavailable(sessionID) {
                onOpenSession(sessionID)
            }
        } label: {
            HStack(spacing: ProjectOutlineMetrics.rowSpacing) {
                if let sessionID, workspace.sessionsByID[sessionID]?.verificationPause != nil { Label("验证预算耗尽", systemImage: "pause.circle").font(.caption2).foregroundStyle(.orange) }
                if !isDeleting && reclamation == nil {
                    TaskActivityIndicator(activity: activity, lifecycleState: task.lifecycleState, isActive: isActive)
                }
                Text(session.title)
                    .font(rowFont)
                    .lineLimit(1)
                if task.hasPendingScheduledWake {
                    ScheduledWakeIcon(isActive: isActive)
                }
                Spacer(minLength: 0)
                if isDeleting {
                    TaskReclaimingLabel()
                } else if let reclamation {
                    Label(LocalizedStringKey(reclamation.title), systemImage: reclamation.symbol)
                        .font(.caption2).fixedSize()
                }
                if let sessionID, workspace.unreadSessionIDs.contains(sessionID) {
                    UnreadSessionDot()
                }
            }
            .padding(.vertical, rowPadding)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(isDeleting)
        .accessibilityValue(Text(LocalizedStringKey(isDeleting ? "回收中" : reclamation?.title ?? activity.labelKey)))
        .accessibilityIdentifier("project-task-\(task.id)")
        .contextMenu {
            if (sessionID == nil || task.logicalSessionId == nil) && task.deletionStatus == nil {
                Button("启动状态与恢复", systemImage: "arrow.clockwise") { startupRecoveryTask = task }
            }
            if task.hierarchy?.canCreateChild == true {
                Button("新建子任务",systemImage:"plus") {createChild(task)}
            }
            if let parentID=task.parentTaskId,let sessionID=workspace.sessionIDByTaskID[parentID] {
                Button("打开父任务",systemImage:"arrow.turn.up.left") {onOpenSession(sessionID)}
            }
            Button {
                onEntityRoute(.renameTask(task, session))
            } label: {
                Label("重命名", systemImage: "pencil")
            }
            .disabled(isDeleting || entityCommands.isBusy)

            Button {
                onEntityRoute(.editTask(task))
            } label: {
                Label("编辑", systemImage: "square.and.pencil")
            }
            .disabled(isDeleting || entityCommands.isBusy)

            Button {
                Task {
                    _ = await entityCommands.run(connection, target: .task(task.id), kind: "task_restart", label: "重启 Task") { api, requestID in
                        try await api.taskCommand(logicalSessionID: task.logicalSessionId, command: .restart, body: ClientEntityRequest(requestId: requestID))
                    }
                }
            } label: {
                Label("重启 Task", systemImage: "arrow.clockwise")
            }
            .disabled(isDeleting || entityCommands.isBusy || sessionID == nil)

            Button {
                toggleTaskArchive(task)
            } label: {
                Label(task.archived ? "恢复 Task" : "归档 Task", systemImage: "archivebox")
            }
            .disabled(isDeleting || entityCommands.isBusy)

            Divider()

            Button(role: .destructive) {
                onEntityRoute(.deleteTask(task))
            } label: {
                Label("删除", systemImage: "trash")
            }
            .disabled(isDeleting || entityCommands.isBusy)
        }
    }

    // MARK: Shared pieces

    private func toggleTaskArchive(_ task: ClientTask) {
        guard !entityCommands.isBusy, task.deletionStatus != "deleting" else { return }
        let willArchive = !task.archived
        Task {
            _ = await entityCommands.run(connection, target: .task(task.id), kind: "task_archive",
                                          label: willArchive ? "归档 Task" : "恢复 Task") { api, requestID in
                try await api.taskCommand(logicalSessionID: task.logicalSessionId, command: .archive,
                    body: ClientTaskArchive(requestId: requestID, archived: willArchive))
            }
        }
    }

    private func emptyRow(_ title: String) -> some View {
        Text(title)
            .font(.system(size: 11))
            .foregroundStyle(.secondary)
            .padding(.leading, ConsoleProjectOutlineMetrics.childIndent + 24)
            .padding(.vertical, ProjectOutlineMetrics.rowPadding)
    }
}
