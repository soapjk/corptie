import SwiftUI
import CorptieClientCore
import CorptieConversation

private extension View {
    @ViewBuilder func phoneSessionCard(_ enabled: Bool, radius: CGFloat = 19) -> some View {
        if enabled {
            // Clip the entire group, including row feedback and swipe actions.
            background(Color(uiColor: .secondarySystemGroupedBackground))
                .clipShape(RoundedRectangle(cornerRadius: radius))
        } else {
            self
        }
    }
}

struct PadProjectOutline: View {
    let connection: PadConnection
    @Bindable var workspace: PadWorkspace
    @Environment(PadControlStore.self) private var controls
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
    var focusedProject: ClientProject?
    var unpinnedTabs: [PadTab] = []
    var openTab: ((PadTab) -> Void)?
    let openAccount: () -> Void
    let otherDevices: [PadWorkspaceDevice]
    @AppStorage("corptie.mobile.projectOutlineSort") private var sortRaw = PadOutlineSort.standard.rawValue
    @AppStorage("corptie.mobile.projectOutlineView") private var viewMode = "groups"
    @State private var choosingView = false
    @State private var projectsByID: [String: ClientProject] = [:]
    private var usesCards: Bool { isPhone && viewMode == "cards" }
    private var isFlat: Bool { viewMode == "tasks" || usesCards }
    private var phoneBackground: Color {
        Color(uiColor: viewMode == "tasks" ? .systemBackground : .systemGroupedBackground)
    }
    @AppStorage("corptie.mobile.groupProjectsByHost") private var groupByHost = true
    private var hasCreationAlternatives: Bool { otherDevices.contains(where: \.canOpenSessions) }
    private var canCreateHere: Bool {
        connection.showsCurrentDevice && connection.connected && connection.recoveryBlockedMessage == nil && !entityCommands.isBusy
    }

    @ViewBuilder private func hostChoices(createSession: Bool) -> some View {
        if connection.showsCurrentDevice {
            Button(hostName) {
                if createSession { openCreation(selectedProjectID) } else { onEntityRoute(.createProject) }
            }
            .disabled(isPhone && !canCreateHere)
        }
        ForEach(otherDevices.filter(\.canOpenSessions)) { device in
            Button(device.name) {
                switch device.route {
                case .current: break
                case .paired(let id, _):
                    creationHost = CreationHost(id: id, address: device.name, createSession: createSession)
                case .relay(let host):
                    creationHost = CreationHost(id: device.id, address: host.name,
                        relayConnection: PadConnection(gateway: connection, host: host), createSession: createSession)
                }
            }
        }
    }

    private var hostName: String { connection.connectedCloudMacName ?? connection.address }
    private struct CreationHost: Identifiable {
        let id: String
        let address: String
        var relayConnection: PadConnection? = nil
        var createSession = false
    }
    @State private var creationHost: CreationHost?
    @State private var orderedProjects: [ClientProject] = []
    @State private var archivedSessions: [ClientSession] = []
    @State private var archiveLoaded = false
    @State private var expandedParentIDs: Set<String> = []
    @State private var hierarchyProjection = PadTaskOutlineHierarchy()
    @State private var revealedSelection: String?
    @State private var workerSessions: [ClientSession] = []
    @State private var workersByProject: [String: PadProjectWorkerGroup] = [:]
    @State private var taskMetadata: [String: ClientTask] = [:]
    @State private var actionChat: ClientSession?
    @State private var chatTitle = ""
    @State private var renamingChat = false
    @State private var deletingChat = false
    @State private var modifyingChat = false
    @State private var activeSwipeID: String?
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
    @Environment(\.colorScheme) private var scheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    private var phoneFonts: PadPhoneTypography { PadPhoneTypography(dynamicTypeSize) }
    private var sort: PadOutlineSort { PadOutlineSort(rawValue: sortRaw) ?? .standard }
    private var hasSearch: Bool { !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    private var isPhone: Bool { UIDevice.current.userInterfaceIdiom == .phone }
    private var headerFont: Font {
        isPhone ? phoneFonts.title : PadOutlineMetrics.projectTitle
    }

    private func headerColor(selected: Bool) -> Color {
        if selected && showsPersistentSelection { return .primary }
        return isPhone ? .primary : PadOutlineMetrics.projectColor(scheme)
    }
    private var rowPadding: CGFloat { isPhone ? 8 : ProjectOutlineMetrics.rowPadding }
    private var headerPadding: CGFloat { isPhone ? 8 : ProjectOutlineMetrics.headerPadding }

    private var selectedProjectID: String? {
        workspace.selection.flatMap { workspace.sessionsByID[$0]?.projectId }
    }

    var body: some View {
        presentedOutline
        .onChange(of: workspace.projects, initial: true) { _, _ in rebuildOrder() }
        .onChange(of: workspace.tasks) { _, _ in rebuildOrder(); revealSelectedChild() }
        .onChange(of: workspace.selection, initial: true) { _, _ in
            revealedSelection = nil
            revealSelectedChild()
        }
        .onChange(of: "\(connection.automationNotificationScope)|\(connection.address)", initial: true) { _, _ in
            activeSwipeID = nil
            workspace.prepareTaskChildrenScope(connection)
            expandedParentIDs.removeAll()
            revealedSelection = nil
            revealSelectedChild()
        }
        .onChange(of: expandedParentIDs) { _, _ in rebuildOrder() }
        .onChange(of: sortRaw) { _, _ in rebuildOrder() }
        .onChange(of: viewMode) { _, _ in activeSwipeID = nil; rebuildOrder() }
        .onChange(of: searchText) { _, _ in activeSwipeID = nil; rebuildOrder() }
        .onChange(of: showingArchived) { _, _ in activeSwipeID = nil; rebuildOrder() }
        .onChange(of: workspace.sessions) { _, _ in rebuildOrder() }
        .onChange(of: workspace.latestSessionActivityByProject) { _, activity in
            guard sort == .updated else { return }
            rebuildOrder()
        }
        .onChange(of: workspace.latestSessionActivityByTask) { _, activity in
            guard sort == .updated else { return }
            rebuildOrder()
        }
        .confirmationDialog("归档会话", isPresented: Binding<Bool>(
            get: { selectedArchivedTask != nil },
            set: { if !$0 { selectedArchivedTask = nil } }
        ), titleVisibility: .visible, presenting: selectedArchivedTask) { task in
            Button("恢复会话") { toggleTaskArchive(task) }
            Button("编辑会话") { onEntityRoute(.editTask(task)) }
        } message: { task in
            Text(task.title)
        }
    }

    private var presentedOutline: some View {
        outlineList
        .task(id: [String(showingArchived), connection.address, connection.automationNotificationScope,
                   String(connection.connected), String(isActive), String(connection.showsCurrentDevice),
                   showingArchived ? String(workspace.tasks.lazy.filter(\.archived).count) : ""]) {
            archivedSessions = []
            archiveLoaded = false
            rebuildOrder()
            guard isActive, showingArchived, connection.connected, connection.showsCurrentDevice else { return }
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
        .sheet(item: $creationHost) { host in
            if host.createSession {
                PadHostSessionCreation(hostID: host.id, address: host.address, relayConnection: host.relayConnection)
            } else {
                PadHostProjectCreation(hostID: host.id, address: host.address, relayConnection: host.relayConnection)
                    .onDisappear { PadPairedHosts.shared.refreshProjects(on: host.id) }
            }
        }
        .background(isPhone ? phoneBackground : WorkbenchCanvasSurface.color)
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
                    ?? workspace.sessions.first(where: { $0.projectId == task.projectId && $0.taskId == (workspace.parentTask(of: task)?.id ?? task.id) }) else {
                    throw ClientConnectionError.invalidResponse
                }
                return ClientTaskStartupAPI(transport: try await connection.transport(), route: .paired, sourceSessionId: source.logicalSessionId ?? source.id, logicalSessionID: task.logicalSessionId)
            }, openSession: onOpenSession, openParent: { parentId in
                if let sessionId = workspace.sessionIDByTaskID[parentId] { onOpenSession(sessionId) }
            })
        }
    }

    private var outlineList: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 8) {
                if let notice = connection.connectionStatusNotice(reconnectFailed: workspace.realtimeReconnectFailed) {
                    HStack {
                        Label(notice, systemImage: "wifi.slash")
                        Spacer(minLength: 8)
                        if connection.connected, connection.networkAvailable, connection.recoveryBlockedMessage == nil {
                            Button("重试") { connection.retryRealtimeRecovery() }
                                .buttonStyle(.corptieInline)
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
                if connection.showsCurrentDevice {
                    currentDeviceRows
                } else if otherDevices.isEmpty {
                    PadPhoneDeviceEmptyState(connection: connection).padding()
                }
                ForEach(otherDevices) { device in
                    otherDeviceRows(device)
                }
            }
            .padding(.horizontal, isPhone ? 16 : ConsoleProjectOutlineMetrics.groupHorizontalInset)
            .padding(.vertical, 4)
            .environment(\.layoutDirection, .leftToRight)
        }
        .accessibilityIdentifier("project-outline-scroll")
        .onScrollPhaseChange { _, phase in
            if phase == .interacting { activeSwipeID = nil }
        }
        .simultaneousGesture(TapGesture().onEnded { activeSwipeID = nil }, isEnabled: isPhone)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if isPhone && !isSearching { phoneBottomBar }
        }
        .sheet(isPresented: $choosingView) { phoneViewOptions }
        .environment(\.layoutDirection, isPhone ? .leftToRight : .rightToLeft)
        .scrollIndicators(.automatic)
    }

    @ViewBuilder private func otherDeviceRows(_ device: PadWorkspaceDevice) -> some View {
        if !isFlat && !showingArchived {
            switch device.route {
            case .current: EmptyView()
            case .relay(let host):
                PadSharedHostProjects(connection: connection, host: host, query: searchText, grouped: groupByHost, sort: sort)
                    .id([connection.automationNotificationScope, host.id.uuidString])
            case .paired(let hostID, let fallback):
                PadPairedHostProjects(hostID: hostID, address: device.name, query: searchText,
                                      sort: sort, grouped: groupByHost, active: isActive,
                                      gateway: connection, relayHost: fallback)
                    .id([hostID, device.name])
            }
        }
        if isPhone && (isFlat || showingArchived || hasSearch) {
            PadPhoneHostSessions(device: device, gateway: connection, active: isActive,
                                 archived: showingArchived, query: searchText, sort: sort,
                                 showHostName: isFlat || showingArchived || !groupByHost)
                .id(device.sessionPageKey(gateway: connection.automationNotificationScope, archived: showingArchived))
        }
    }

    @ViewBuilder private var currentDeviceRows: some View {
        if !showingArchived, focusedProject == nil, !isPhone || !workspace.independentSessions.isEmpty {
            chatGroup
        }
        if showingArchived && archiveLoaded && workerSessions.isEmpty && (!isPhone || otherDevices.isEmpty) {
            Text("没有归档会话")
                .font(.caption).foregroundStyle(.secondary)
                .frame(maxWidth: .infinity).padding()
        }
        if isPhone, otherDevices.isEmpty, !showingArchived, !connection.busy, workspace.sessionCursor == nil,
           workerSessions.isEmpty, visibleChats.isEmpty, isFlat || orderedProjects.isEmpty {
            ContentUnavailableView(hasSearch ? PadL10n("没有匹配的会话") : PadL10n("暂无任务会话"),
                                   systemImage: hasSearch ? "magnifyingglass" : "bubble.left")
        }
        if isFlat {
            LazyVStack(alignment: .leading, spacing: usesCards ? 12 : 0) {
                ForEach(workerSessions.enumerated(), id: \.element.id) { index, session in
                    workerRow(session, grouped: false, showsSeparator: !usesCards && index + 1 < workerSessions.count)
                        .padding(.horizontal, usesCards ? 5 : 0)
                        .phoneSessionCard(usesCards)
                }
            }
        } else {
            if groupByHost, !otherDevices.isEmpty {
                PadProjectHostHeader(name: hostName, id: connection.serverID, icon: connection.currentHostIcon) { onEntityRoute(.createProject) }
                    .disabled(isPhone && !canCreateHere)
            }
            LazyVStack(alignment: .leading, spacing: isPhone ? PadOutlineMetrics.groupSpacing : 0) {
                ForEach(orderedProjects) { project in
                    projectGroup(project)
                }
            }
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

    private func rebuildOrder() {
        guard connection.showsCurrentDevice else { return }
        let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
        orderedProjects = sort.projects(workspace.projects, latestSessionActivity: workspace.latestSessionActivityByProject,
                                        formalMessagesOnly: isPhone)
        if let focusedProject { orderedProjects = orderedProjects.filter { $0.id == focusedProject.id } }
        projectsByID = Dictionary(workspace.projects.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let orderedTasks = sort.tasks(workspace.tasks, latestSessionActivity: workspace.latestSessionActivityByTask,
                                 showingArchived: showingArchived).filter {
            query.isEmpty || $0.title.localizedCaseInsensitiveContains(query)
                    || (projectsByID[$0.projectId]?.displayName ?? "").localizedCaseInsensitiveContains(query)
        }
        hierarchyProjection = PadTaskOutlineHierarchy(filtered: orderedTasks, inventory: workspace.tasks,
            expanded: expandedParentIDs, searching: !query.isEmpty)
        taskMetadata = Dictionary(workspace.tasks.map { ($0.id, $0) }, uniquingKeysWith: { _, newer in newer })
        let matching = PadOutlineSort.filteredWorkerSessions(
            showingArchived ? archivedSessions : workspace.sessions, showingArchived: showingArchived,
            focusedProjectID: focusedProject?.id, query: query, projectName: { projectsByID[$0]?.displayName })
        let sorted = isPhone ? workspace.orderedPhoneSessions(matching, sort: sort)
            : sort.ordered(matching, id: { $0.id }, title: { $0.title },
                           updatedAt: { $0.updatedAt }, activityAt: { $0.lastMessageAt })
        let visibleByLogicalID = Dictionary(sorted.map { ($0.logicalSessionId ?? $0.id, $0) },
                                            uniquingKeysWith: { first, _ in first })
        let children = Dictionary(grouping: sorted) { session -> String? in
            guard !showingArchived, let owner = session.parentLogicalSessionId,
                  let parent = visibleByLogicalID[owner], parent.projectId == session.projectId,
                  parent.id != session.id else { return nil }
            return parent.id
        }
        let roots = children[nil] ?? []
        let rootWorkerIDs = Set(roots.map(\.id))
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
        workersByProject = Dictionary(grouping: ordered, by: { $0.projectId ?? "" })
            .mapValues { PadProjectWorkerGroup($0, rootIDs: rootWorkerIDs) }
        if !query.isEmpty || showingArchived {
            orderedProjects = orderedProjects.filter {
                workersByProject[$0.id] != nil || (!showingArchived && $0.name.localizedCaseInsensitiveContains(query))
            }
        }
        let chats = showingArchived ? [] : workspace.independentSessions.filter {
            query.isEmpty || $0.title.localizedCaseInsensitiveContains(query)
        }
        visibleChats = isPhone ? workspace.orderedPhoneSessions(chats, sort: sort)
            : sort.ordered(chats, id: { $0.id }, title: { $0.title },
                           updatedAt: { $0.updatedAt }, activityAt: { $0.lastMessageAt })
    }

    private func revealSelectedChild() {
        guard connection.showsCurrentDevice, let selected = workspace.selection,
              selected != revealedSelection,
              let taskID = workspace.sessionsByID[selected]?.taskId,
              let child = workspace.tasks.first(where: { $0.id == taskID }) else { return }
        revealedSelection = selected
        guard let parent = workspace.parentTask(of: child)?.id else { return }
        expandedProjectIDs.insert(child.projectId)
        fullyExpandedProjectIDs.insert(child.projectId)
        expandedParentIDs.insert(parent)
        if let parentTask = workspace.tasks.first(where: { $0.id == parent }) {
            Task { await workspace.loadTaskChildren(parentTask, connection: connection) }
        }
    }

    private var phoneToolbar: some View {
        HStack(spacing: 8) {
            if !showingArchived, focusedProject == nil, !connection.additionalHost {
                Button(action: openAccount) {
                    AccountIdentityLabel(signedIn: connection.cloudSignedIn, style: .phoneWorkbench,
                                         needsLogin: connection.cloudNeedsLogin)
                        .font(PadPhoneTypography.navigationTitle)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.corptieContainer)
                .accessibilityHint("打开我的账号")
                .accessibilityIdentifier("workbench-account")
            } else {
                Text(showingArchived ? PadL10n("归档会话") : focusedProject?.displayName ?? hostName)
                    .font(PadPhoneTypography.navigationTitle).lineLimit(1).accessibilityAddTraits(.isHeader)
            }
            Spacer(minLength: 0)
            HStack(spacing: 0) {
                Button {
                    isSearching = true
                    searchFocused = true
                } label: {
                    Image(systemName: "magnifyingglass").frame(width: 44, height: 44)
                }
                .accessibilityLabel("搜索").accessibilityIdentifier("project-outline-search")
                Menu {
                    Button("视图", systemImage: "slider.horizontal.3") { choosingView = true }
                        .accessibilityIdentifier("project-outline-view")
                    Button(showingArchived ? PadL10n("返回活动会话") : PadL10n("查看归档会话"), systemImage: "archivebox") {
                        showingArchived.toggle()
                    }
                    .accessibilityIdentifier("project-outline-archive")
                    if !connection.additionalHost, focusedProject == nil, connection.showsCurrentDevice {
                        Button("新建项目", systemImage: "folder.badge.plus") { onEntityRoute(.createProject) }
                            .disabled(!canCreateHere)
                        Button("新建聊天", systemImage: "plus.bubble") { onEntityRoute(.createChat) }
                            .disabled(!canCreateHere)
                    } else if hasCreationAlternatives {
                        Menu("新建项目", systemImage: "folder.badge.plus") { hostChoices(createSession: false) }
                        Menu("新建聊天", systemImage: "plus.bubble") { hostChoices(createSession: true) }
                    }
                    if let openTab, !unpinnedTabs.isEmpty {
                        Section("更多功能") {
                            ForEach(unpinnedTabs) { tab in
                                Button(tab.title, systemImage: tab.symbol) { openTab(tab) }
                            }
                        }
                    }
                } label: { Image(systemName: "ellipsis").frame(width: 44, height: 44) }
                .corptieIconMenuStyle()
                .accessibilityLabel("更多")
                .accessibilityIdentifier("project-outline-more")
            }
            .background(Color(uiColor: .secondarySystemGroupedBackground), in: Capsule())
            if showingArchived {
                Button { showingArchived = false } label: {
                    Image(systemName: "xmark").frame(width: 44, height: 44)
                }.accessibilityLabel("返回活动会话")
            } else if !hasCreationAlternatives {
                Button { openCreation(focusedProject?.id ?? selectedProjectID) } label: { phoneAddIcon }
                    .disabled(!canCreateHere)
                    .accessibilityLabel("新建会话").accessibilityIdentifier("project-outline-create")
            } else {
                Menu {
                    Menu("新建会话") { hostChoices(createSession: true) }
                    Menu("新建项目") { hostChoices(createSession: false) }
                } label: { phoneAddIcon }
                .corptieIconMenuStyle()
                .accessibilityLabel("新建").accessibilityIdentifier("project-outline-create")
            }
        }
        .padding(.horizontal, 16).padding(.vertical, 8)
    }

    private var phoneAddIcon: some View {
        Image(systemName: "plus").font(.title3)
            .foregroundStyle(Color(uiColor: .systemBackground))
            .frame(width: 44, height: 44).background(Color.primary, in: Circle())
    }

    @ViewBuilder private var phoneBottomBar: some View {
        if !showingArchived, let id = workspace.previousMobileTaskSession(connection),
           let session = workspace.sessionsByID[id],
           focusedProject == nil || session.projectId == focusedProject?.id {
            Button { onOpenSession(id) } label: {
                HStack(spacing: 7) {
                    Image(systemName: "arrow.uturn.backward")
                    Text("回到").foregroundStyle(.secondary)
                    Text(session.title).font(phoneFonts.title).lineLimit(1)
                    Spacer(minLength: 0)
                    Image(systemName: "chevron.right").font(.caption2).foregroundStyle(.secondary)
                }
                .padding(.horizontal, 14).frame(minHeight: 44)
                .padGlassSurface(in: Capsule(), interactive: true)
            }
            .accessibilityIdentifier("project-outline-resume")
            .buttonStyle(.corptieContainer).font(.subheadline)
            .padding(.horizontal, 16).padding(.vertical, 6)
            .environment(\.layoutDirection, .leftToRight)
        }
    }

    private var phoneViewOptions: some View {
        NavigationStack {
            Form {
                Section("布局") {
                    viewOption("项目分组", icon: "rectangle.3.group", value: "groups", selection: $viewMode)
                    viewOption("平铺卡片", icon: "rectangle.stack", value: "cards", selection: $viewMode)
                    viewOption("紧凑列表", icon: "list.bullet", value: "tasks", selection: $viewMode)
                    if !isFlat, !otherDevices.isEmpty {
                        Toggle("按主机分组", isOn: $groupByHost)
                    }
                }
                Section("排序方式") {
                    ForEach(PadOutlineSort.allCases, id: \.rawValue) { mode in
                        viewOption(mode == .updated ? "消息时间" : mode.title,
                                   icon: mode == .updated ? "clock" : mode == .name ? "textformat" : "list.number",
                                   value: mode.rawValue, selection: $sortRaw)
                    }
                }
                .accessibilityIdentifier("project-outline-sort")
            }
            .navigationTitle("工作台视图").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") { choosingView = false }.buttonStyle(.corptieInline)
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .environment(\.layoutDirection, .leftToRight)
    }

    private func viewOption(_ title: String, icon: String, value: String, selection: Binding<String>) -> some View {
        Button {
            selection.wrappedValue = value
        } label: {
            HStack {
                Label(PadL10n(title), systemImage: icon)
                Spacer()
                if selection.wrappedValue == value { Image(systemName: "checkmark") }
            }
            .foregroundStyle(.primary).frame(minHeight: 36).contentShape(Rectangle())
        }
        .buttonStyle(.corptieRow)
        .accessibilityAddTraits(selection.wrappedValue == value ? .isSelected : [])
    }

    private var outlineToolbar: some View {
        VStack(spacing: 4) {
            if isPhone { phoneToolbar } else { tabletToolbar }
            if isSearching {
                HStack {
                    Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                    TextField("搜索项目和会话", text: $searchText)
                        .textFieldStyle(.plain).focused($searchFocused)
                        .submitLabel(.search)
                    Button {
                        searchText = ""
                        isSearching = false
                        searchFocused = false
                    } label: { Image(systemName: "xmark.circle.fill") }
                    .buttonStyle(.corptieShaped)
                    .accessibilityLabel("关闭搜索")
                }
                .padding(8)
                .background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 8))
                .padding(.horizontal, PlatformProjectOutlineLayout.horizontalInset)
                .padding(.bottom, PlatformProjectOutlineLayout.verticalInset)
            }
        }
        .buttonStyle(.corptieInline)
        .environment(\.layoutDirection, .leftToRight)
        .background(isPhone ? phoneBackground : .clear)
    }

    private var tabletToolbar: some View {
        PlatformProjectOutlineToolbar(
            density: showsPersistentSelection ? .compact : .regular,
            topInset: isPhone ? 0 : nil
        ) {
            Menu {
                Picker("排序方式", selection: $sortRaw) {
                    ForEach(PadOutlineSort.allCases, id: \.rawValue) { mode in
                        Text(PadL10n(mode.title)).tag(mode.rawValue)
                    }
                }
            } label: { PlatformProjectOutlineToolbarGlyph(symbol: "arrow.up.arrow.down") }
            .platformProjectOutlineToolbarControl()
            .accessibilityLabel("排序方式")
            .accessibilityValue(PadL10n(sort.title))
            .accessibilityIdentifier("project-outline-sort")
            Menu {
                Picker("视图", selection: $viewMode) {
                    Text("项目分组").tag("groups")
                    Text("任务列表").tag("tasks")
                }
                if viewMode != "tasks", !otherDevices.isEmpty {
                    Toggle("按主机分组", isOn: $groupByHost)
                }
                if let openTab, !unpinnedTabs.isEmpty {
                    Section("更多功能") {
                        ForEach(unpinnedTabs) { tab in
                            Button(tab.title, systemImage: tab.symbol) { openTab(tab) }
                        }
                    }
                }
            } label: {
                PlatformProjectOutlineToolbarGlyph(
                    symbol: viewMode == "tasks" ? "list.bullet" : "rectangle.3.group"
                )
            }
            .platformProjectOutlineToolbarControl()
            .accessibilityLabel(unpinnedTabs.isEmpty ? PadL10n("切换视图") : PadL10n("切换视图与更多功能"))
            .accessibilityValue(viewMode == "tasks" ? PadL10n("任务列表") : PadL10n("项目分组"))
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
            .accessibilityLabel(showingArchived ? PadL10n("返回活动会话") : PadL10n("查看归档会话"))
            .accessibilityIdentifier("project-outline-archive")
        } trailing: {
            if !hasCreationAlternatives {
                Button { openCreation(focusedProject?.id ?? selectedProjectID) } label: { PlatformProjectOutlineToolbarGlyph(symbol: "plus") }
                    .platformProjectOutlineToolbarControl()
                    .accessibilityLabel("新建会话")
                    .accessibilityIdentifier("project-outline-create")
            } else {
                Menu {
                    Menu("新建会话") { hostChoices(createSession: true) }
                    Menu("新建项目") { hostChoices(createSession: false) }
                } label: { PlatformProjectOutlineToolbarGlyph(symbol: "plus") }
                .platformProjectOutlineToolbarControl()
                .accessibilityLabel("新建")
                .accessibilityIdentifier("project-outline-create")
            }
        }
    }

    // MARK: Chat group (independent Sessions)

    private var chatGroup: some View {
        LazyVStack(alignment: .leading, spacing: 0) {
            Button(action: toggleChat) {
                HStack(spacing: 0) {
                    ProjectOutlineDisclosureChevron(isExpanded: isChatExpanded || hasSearch)
                    HStack(spacing: isPhone ? 7 : ProjectOutlineMetrics.rowSpacing) {
                        ChatGroupIcon()
                            .frame(width: isPhone ? ProjectOutlineMetrics.headerIconSize : PadOutlineMetrics.avatarSize)
                        Text("聊天")
                            .font(headerFont)
                            .foregroundStyle(headerColor(selected: selectedProjectID == nil))
                            .lineLimit(1)
                        Spacer(minLength: 0)
                        if workspace.hasUnreadIndependentSessions {
                            UnreadSessionDot()
                        }
                    }
                }
                .padding(.vertical, headerPadding)
                .frame(minHeight: isPhone ? 44 : PadOutlineMetrics.minimumHeight)
                .contentShape(Rectangle())
            }
            .buttonStyle(ProjectOutlineRowButtonStyle())
            .projectOutlineRowFeedback(selected: false)
            .accessibilityLabel("聊天")
            .accessibilityValue(isChatExpanded || hasSearch ? PadL10n("已展开") : PadL10n("已折叠"))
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
                    emptyRow(showingArchived ? "归档会话显示在项目分组中" : "暂无匹配聊天")
                } else {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        ForEach(visibleChats.enumerated(), id: \.element.id) { index, session in
                            sessionRow(session, layout: sessionListRow(session, grouped: true, showsSeparator: index + 1 < visibleChats.count))
                                .contextMenu {
                                    Button {
                                        renameChat(session)
                                    } label: { Label("重命名", systemImage: "pencil") }
                                    .disabled(!connection.connected || modifyingChat)
                                    Button(role: .destructive) {
                                        confirmChatDeletion(session)
                                    } label: { Label("删除", systemImage: "trash") }
                                    .disabled(!connection.connected || modifyingChat)
                                }
                                .modifier(sessionSwipe(session))
                        }
                    }
                    .phoneSessionCard(isPhone, radius: 18)
                }
            }
        }
    }

    private func renameChat(_ chat: ClientSession) {
        actionChat = chat
        chatTitle = chat.title
        renamingChat = true
    }

    private func confirmChatDeletion(_ chat: ClientSession) {
        actionChat = chat
        deletingChat = true
    }

    private func sessionSwipe(_ session: ClientSession, task: ClientTask? = nil) -> PadSessionSwipe {
        let kind: PadSessionSwipeOptions.Kind = task.map { $0.archived ? .archivedTask : .task } ?? .chat
        let options = PadSessionSwipeOptions(kind: kind, unread: workspace.unreadSessionIDs.contains(session.id))
        let allowed = isPhone && isActive && connection.connected && connection.showsCurrentDevice
            && connection.recoveryBlockedMessage == nil
            && (task == nil ? !modifyingChat : !entityCommands.isBusy && task?.deletionStatus != "deleting")
        return PadSessionSwipe(sessionID: session.id, options: options, activeID: $activeSwipeID, enabled: allowed) { action in
            switch action {
            case .read:
                workspace.acknowledgeSession(session.id, connection: connection)
            case .rename:
                if let task { onEntityRoute(.renameTask(task, session)) }
                else { renameChat(session) }
            case .archive, .restore:
                if let task, task.archived == (action == .restore) { toggleTaskArchive(task) }
            case .delete:
                if let task { onEntityRoute(.deleteTask(task)) }
                else { confirmChatDeletion(session) }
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
        withAnimation(reduceMotion ? nil : ConsoleProjectOutlineMetrics.disclosureAnimation) { isChatExpanded.toggle() }
    }

    private func sessionListRow(_ session: ClientSession, grouped: Bool, showsSeparator: Bool,
                                nextDepth: Int? = nil) -> PadSessionListRow {
        PadSessionListRow(grouped: grouped, selected: showsPersistentSelection && workspace.selection == session.id,
                          showsSeparator: showsSeparator, tablet: !isPhone,
                          depth: session.taskId.flatMap { hierarchyProjection.depthByTaskID[$0] } ?? 0,
                          showsProjectAvatar: isPhone && viewMode == "tasks" && session.projectId.flatMap { projectsByID[$0] } != nil,
                          nextDepth: nextDepth)
    }

    private func phoneSessionLabelForVoiceOver(_ session: ClientSession, scheduled: Bool = false,
                                               verificationPaused: Bool = false) -> Text {
        var label = Text(verbatim: session.title)
        if workspace.unreadSessionIDs.contains(session.id) { label = Text("\(label)，未读会话") }
        if scheduled { label = Text("\(label)，存在等待执行的计划任务") }
        if verificationPaused { label = Text("\(label)，验证预算耗尽") }
        return label
    }

    private func groupedSession<Indicators: View, Actions: View>(
        _ session: ClientSession, layout: PadSessionListRow, activity: TaskSessionActivity?, lifecycleState: String,
        @ViewBuilder indicators: () -> Indicators, @ViewBuilder actions: () -> Actions
    ) -> some View {
        layout.phoneContent(session.title, dynamicTypeSize: dynamicTypeSize) {
            phoneTimestamp(ConversationTimestampText.date(from: workspace.phoneMessageTime(session)))
        } status: {
            HStack(spacing: 4) {
                if let activity {
                    if activity == .waitingForInput {
                        Image(systemName: "exclamationmark.circle").foregroundStyle(.orange)
                    } else {
                        TaskActivityIndicator(activity: activity, lifecycleState: lifecycleState,
                                              isActive: isActive, runningColor: .green)
                    }
                    Text(LocalizedStringKey(phoneStatusTitle(activity)))
                        .foregroundStyle(phoneStatusColor(activity)).layoutPriority(1)
                }
                if workspace.unreadSessionIDs.contains(session.id) { UnreadSessionDot() }
                indicators()
                if let roleID = session.roleId {
                    Text("·")
                    PadRoleAvatar(roleID: roleID, reference: controls.roleAvatars[roleID], size: 18)
                }
            }
            .foregroundStyle(.secondary)
        } actions: {
            actions()
        }
    }

    @ViewBuilder private func phoneSessionLabel<Trailing: View>(
        _ session: ClientSession, activity: TaskSessionActivity?, lifecycleState: String,
        @ViewBuilder trailing: () -> Trailing
    ) -> some View {
        let project = session.projectId.flatMap { projectsByID[$0] }
        let unread = workspace.unreadSessionIDs.contains(session.id)
        let card = usesCards && session.projectId != nil
        let compact = viewMode == "tasks" && session.projectId != nil
        let date = ConversationTimestampText.date(from: workspace.phoneMessageTime(session))
        HStack(alignment: compact ? .center : .top, spacing: ProjectOutlineMetrics.rowSpacing) {
            if compact, let project {
                phoneProjectIcon(project, size: PadSessionListRow.avatarSize)
            } else if !card {
                if let activity {
                    TaskActivityIndicator(activity: activity, lifecycleState: lifecycleState, isActive: isActive)
                        .frame(width: TaskActivityIndicator.size, height: 21)
                        .accessibilityHidden(true)
                }
            }
            VStack(alignment: .leading, spacing: card ? 9 : 5) {
                if card {
                    HStack(spacing: 7) {
                        if let project { phoneProjectIcon(project, size: 24) }
                        Text(project?.displayName ?? "项目").lineLimit(1)
                        Spacer(minLength: 4)
                        phoneTimestamp(date).font(phoneFonts.date)
                    }
                    .font(phoneFonts.preview).foregroundStyle(.secondary)
                }
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(session.title).font(phoneFonts.title)
                        .multilineTextAlignment(.leading).lineLimit(card || dynamicTypeSize.isAccessibilitySize ? 2 : 1)
                    Spacer(minLength: 0)
                    if !card { phoneTimestamp(date).font(phoneFonts.date) }
                }
                if card, let summary = session.summary, !summary.isEmpty, summary != session.title {
                    Text(summary).font(phoneFonts.preview).foregroundStyle(.secondary)
                        .multilineTextAlignment(.leading).lineLimit(2)
                }
                HStack(spacing: 6) {
                    if compact, let project {
                        Text(project.displayName).lineLimit(1)
                        Text("·")
                    }
                    if card, let activity {
                        TaskActivityIndicator(activity: activity, lifecycleState: lifecycleState, isActive: isActive)
                            .accessibilityHidden(true)
                    }
                    if unread { UnreadSessionDot() }
                    if let activity {
                        Text(LocalizedStringKey(phoneStatusTitle(activity)))
                            .foregroundStyle(phoneStatusColor(activity)).layoutPriority(1)
                    }
                    trailing()
                    if let roleID = session.roleId {
                        Text("·")
                        PadRoleAvatar(roleID: roleID, reference: controls.roleAvatars[roleID], size: 18)
                    }
                    if card {
                        Spacer(minLength: 0)
                        Image(systemName: "chevron.right").font(.caption2)
                    }
                }
                .font(phoneFonts.preview).foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, card ? 15 : 12)
    }

    private func phoneProjectIcon(_ project: ClientProject, size: CGFloat) -> some View {
        PadProjectAvatar(project: project, size: size, image: projectAvatars.image(for: project), style: .projectCircle)
            .onChange(of: project.updatedAt, initial: true) { projectAvatars.ensure(project, connection: connection) }
    }

    @ViewBuilder private func phoneTimestamp(_ date: Date?) -> some View {
        if let date {
            Group {
                if Calendar.current.isDateInToday(date) {
                    Text(date, format: .dateTime.hour().minute())
                } else if Calendar.current.isDateInYesterday(date) {
                    Text("昨天")
                } else {
                    Text(date, format: .dateTime.month(.defaultDigits).day())
                }
            }
            .foregroundStyle(.secondary).lineLimit(1)
        }
    }

    private func phoneStatusTitle(_ activity: TaskSessionActivity) -> String {
        switch activity {
        case .processing: "执行中"
        case .waitingForInput: "等待回复"
        case .idle: "已完成"
        case .paused: "已暂停"
        case .failed: "已失败"
        case .interrupted: "已停止"
        case .noSession: "尚未启动"
        case .unknown: "状态未知"
        }
    }

    private func phoneStatusColor(_ activity: TaskSessionActivity) -> Color {
        switch activity {
        case .processing: .green
        case .waitingForInput: .orange
        case .failed: .red
        default: .secondary
        }
    }

    @ViewBuilder private func sessionLabel<Trailing: View>(_ session: ClientSession, activity: TaskSessionActivity?,
        lifecycleState: String, @ViewBuilder trailing: () -> Trailing = { EmptyView() }) -> some View {
        if isPhone {
            phoneSessionLabel(session, activity: activity, lifecycleState: lifecycleState, trailing: trailing)
        } else {
            VStack(alignment: .leading, spacing: 2) {
                ProjectOutlineSessionRow(session.title, activity: activity, lifecycleState: lifecycleState,
                    isActive: isActive, isUnread: workspace.unreadSessionIDs.contains(session.id),
                    titleFont: PadOutlineMetrics.sessionTitle) {
                        trailing()
                        if let roleID = session.roleId {
                            PadRoleAvatar(roleID: roleID, reference: controls.roleAvatars[roleID], size: 23)
                        }
                    }
                    .foregroundStyle(isPhone || (showsPersistentSelection && workspace.selection == session.id)
                        ? Color.primary : PadOutlineMetrics.sessionColor(scheme))
                if viewMode == "tasks", let projectID = session.projectId {
                    Text(projectsByID[projectID]?.displayName ?? "项目")
                        .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                        .padding(.leading, activity == nil ? 0 : PadSessionListRow.titleInset)
                }
            }
            .padding(.vertical, rowPadding)
        }
    }

    private func sessionRow(_ session: ClientSession, layout: PadSessionListRow) -> some View {
        let activity = TaskSessionActivity.resolve(hasBinding: true, sessionExecutionStatus: session.executionStatus,
                                                   taskExecutionStatus: nil)
        return Button {
            onOpenSession(session.id)
        } label: {
            if layout.phoneGroup {
                groupedSession(session, layout: layout, activity: activity, lifecycleState: session.lifecycleState ?? "",
                               indicators: { EmptyView() }, actions: { EmptyView() })
                    .contentShape(Rectangle())
                    .accessibilityLabel(phoneSessionLabelForVoiceOver(session))
            } else {
                layout.label {
                    sessionLabel(session, activity: activity, lifecycleState: session.lifecycleState ?? "")
                }
            }
        }
        .buttonStyle(ProjectOutlineRowButtonStyle())
        .modifier(layout)
        .accessibilityValue(layout.phoneGroup ? phoneStatusTitle(activity)
            : showsPersistentSelection && workspace.selection == session.id ? "已选中" : "")
        .accessibilityIdentifier("outline-session-\(session.id)")
    }

    // MARK: Project group

    @ViewBuilder private func workerRow(_ session: ClientSession, grouped: Bool, showsSeparator: Bool,
                                        nextDepth: Int? = nil) -> some View {
        let layout = sessionListRow(session, grouped: grouped, showsSeparator: showsSeparator, nextDepth: nextDepth)
        // Open integration conversations directly, without ordinary task management actions.
        if (session.sessionPurpose ?? .ordinary) == .ordinary, let task = session.taskId.flatMap({ taskMetadata[$0] }) {
            hierarchyTaskRow(task, session: session, layout: layout)
        } else {
            sessionRow(session, layout: layout)
        }
    }

    private func projectGroup(_ project: ClientProject) -> some View {
        let isExpanded = expandedProjectIDs.contains(project.id) || hasSearch
        let showsAll = fullyExpandedProjectIDs.contains(project.id) || hasSearch || showingArchived
        return LazyVStack(alignment: .leading, spacing: 0) {
            projectHeader(project, isExpanded: isExpanded)
            if isExpanded, let group = workersByProject[project.id] {
                let rows = group.rows(showsAll: showsAll, selection: workspace.selection, unreadIDs: workspace.unreadSessionIDs)
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(rows.items.enumerated(), id: \.element.id) { index, session in
                        let next = rows.items.startIndex + index + 1
                        workerRow(session, grouped: true,
                                  showsSeparator: next < rows.items.endIndex || (isPhone && rows.hiddenCount > 0),
                                  nextDepth: isPhone && next < rows.items.endIndex
                                      ? rows.items[next].taskId.flatMap { hierarchyProjection.depthByTaskID[$0] } ?? 0 : 0)
                    }
                    if rows.hiddenCount > 0 { showAllTasksButton(projectID: project.id, hiddenCount: rows.hiddenCount) }
                }
                .phoneSessionCard(isPhone)
            }
        }
        .padding(.bottom, !isPhone && isExpanded && workersByProject[project.id] != nil
            ? PadOutlineMetrics.groupSpacing : 0)
        // Lazy project avatar fetch; the store dedups by (project, updatedAt) so re-appearance is free.
        .onChange(of: project.updatedAt, initial: true) { projectAvatars.ensure(project, connection: connection) }
    }

    private func projectHeader(_ project: ClientProject, isExpanded: Bool) -> some View {
        let toggle = { toggleProject(project.id) }
        let isSelected = selectedProjectID == project.id
        let discussions = workspace.discussionsByProject[project.id] ?? []
        return ProjectOutlineHeaderRow(minimumHeight: PadOutlineMetrics.minimumHeight,
            trailingDiscussion: !isPhone, toggleExpanded: toggle) {
            Button(action: toggle) {
                HStack(spacing: 0) {
                    if !isPhone { ProjectOutlineDisclosureChevron(isExpanded: isExpanded) }
                    HStack(spacing: isPhone ? 7 : ProjectOutlineMetrics.rowSpacing) {
                        PadProjectAvatar(project: project, size: isPhone ? 28 : PadOutlineMetrics.avatarSize,
                            image: projectAvatars.image(for: project), style: isPhone ? .projectCircle : .project)
                        VStack(alignment: .leading, spacing: 2) {
                            ConsoleProjectTitle(title: project.displayName,
                            isWorking: workspace.processingProjectIDs.contains(project.id),
                            isActive: isActive)
                            .font(headerFont)
                            .truncationMode(.middle)
                            .foregroundStyle(headerColor(selected: isSelected))
                            .lineLimit(dynamicTypeSize.isAccessibilitySize ? 2 : 1)
                            if !groupByHost, !otherDevices.isEmpty {
                                Text(hostName).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                            }
                        }
                        if isPhone {
                            Text(String(workersByProject[project.id]?.count ?? 0)).font(.caption).foregroundStyle(.secondary)
                            ProjectOutlineDisclosureChevron(isExpanded: isExpanded)
                        }
                    }
                }
                .padding(.vertical, headerPadding)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(ProjectOutlineTitleButtonStyle())
            .accessibilityLabel(project.displayName)
            .accessibilityValue(isExpanded ? PadL10n("已展开") : PadL10n("已折叠"))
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
                .corptieIconMenuStyle()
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
                Label("新建会话", systemImage: "plus")
            }
            .disabled(entityCommands.isBusy || (isPhone && !connection.connected))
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
        withAnimation(reduceMotion ? nil : ConsoleProjectOutlineMetrics.disclosureAnimation) {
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
            withAnimation(!isPhone || reduceMotion ? nil : ConsoleProjectOutlineMetrics.disclosureAnimation) {
                _ = fullyExpandedProjectIDs.insert(projectID)
            }
        } label: {
            Label("展开其余 \(hiddenCount) 个会话", systemImage: "chevron.down")
                .font(isPhone ? .caption : .system(size: 10, weight: .medium))
                .foregroundStyle(.secondary)
                .padding(.vertical, rowPadding)
                .frame(maxWidth: isPhone ? .infinity : nil, minHeight: isPhone ? 44 : nil)
                .contentShape(Rectangle())
        }
        .buttonStyle(.corptieInline)
        .padding(.leading, isPhone ? 0 : ConsoleProjectOutlineMetrics.childIndent + 24)
        .accessibilityLabel("展开全部会话，还剩 \(hiddenCount) 个")
    }

    private func hierarchyTaskRow(_ task: ClientTask, session: ClientSession, layout: PadSessionListRow) -> some View {
        let count = max(task.hierarchy?.childCount ?? 0, hierarchyProjection.childCountByParent[task.id] ?? 0)
        let parent = count > 0 || task.hierarchy?.pendingChildren?.isEmpty == false
        let expanded = hasSearch || expandedParentIDs.contains(task.id)
        return VStack(alignment: .leading, spacing: 0) {
            taskRow(task, session: session, layout: layout) {
                if !showingArchived, let activity = task.hierarchy?.activity, let target = activity.deliveryTarget {
                    OutlineDeliveryButton(target: target, api: {
                        ClientTaskHierarchyAPI(transport: try await connection.transport(), surface: .pairedDevice)
                    }) {
                        Label(activity.title, systemImage: activity.symbol).font(.caption).frame(minHeight: 44)
                    }.buttonStyle(.corptieInline)
                } else if !showingArchived, let activity = task.hierarchy?.activity,
                   activity.phase == "conflict_resolution", let target = activity.sessionId {
                    Button {
                        processingTarget = .init(sessionID: target, messageID: activity.messageId,
                                                 title: activity.title, reason: activity.reason, jobID: activity.jobId)
                    } label: {
                        Label(activity.title, systemImage: activity.symbol)
                            .font(.caption).frame(minHeight: 44)
                    }
                    .buttonStyle(.corptieInline)
                    .accessibilityHint("打开合并冲突处理会话")
                }
                if parent || task.hierarchy?.reclamationBatch != nil {
                    let expansion = expanded ? "已展开" : "已收起"
                    Button {
                        if !expandedParentIDs.insert(task.id).inserted {
                            expandedParentIDs.remove(task.id)
                        } else {
                            Task { await workspace.loadTaskChildren(task, connection: connection) }
                        }
                    } label: {
                        HStack(spacing: layout.phoneGroup ? 6 : 3) {
                            if layout.phoneGroup {
                                PadPhoneChildProgress(hierarchy: task.hierarchy, count: count, isActive: isActive)
                            } else {
                                Text(task.hierarchy?.disclosureSummary() ?? "0/\(count)")
                                    .font(.caption2.monospacedDigit())
                            }
                            Image(systemName: expanded ? "chevron.down" : "chevron.right")
                                .font(.caption).frame(width: layout.phoneGroup ? 11 : nil)
                        }
                        .foregroundStyle(.secondary).frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
                    }
                    .buttonStyle(.corptieInline)
                    .disabled(hasSearch)
                    .accessibilityLabel(String(format: expanded ? PadL10n("收起%@的子会话") : PadL10n("展开%@的子会话"), task.title))
                    .accessibilityValue(layout.phoneGroup
                        ? "\(expansion)，\(task.hierarchy?.disclosureSummary() ?? "0/\(count)")" : expansion)
                    .accessibilityIdentifier("task-children-disclosure-\(task.id)")
                }
            }
            .modifier(layout)
            .modifier(sessionSwipe(session, task: task))
            if let parentID = hierarchyProjection.footerParentByRowID[task.id],
               let parentTask = hierarchyProjection.taskByID[parentID] {
                childrenFooter(parentTask)
                    .padding(.leading, 64)
            }
        }
    }

    @ViewBuilder private func childrenFooter(_ parent: ClientTask) -> some View {
        let pending = showingArchived ? [] : (parent.hierarchy?.pendingChildren ?? [])
        ForEach(pending) { child in
            let label = HStack {
                Text(child.title).font(isPhone ? phoneFonts.title : nil).lineLimit(1)
                Spacer()
                Text(child.activity.title).font(isPhone ? phoneFonts.preview : .caption).foregroundStyle(.secondary)
            }.frame(minHeight: 44).contentShape(Rectangle())
            if let target = child.activity.deliveryTarget {
                OutlineDeliveryButton(target: target, api: {
                    ClientTaskHierarchyAPI(transport: try await connection.transport(), surface: .pairedDevice)
                }) { label }.buttonStyle(.corptieInline)
            } else {
                label.accessibilityHint(child.activity.reason)
            }
        }
        if workspace.taskChildrenLoading.contains(parent.id) {
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text("正在加载子会话…").font(.caption).foregroundStyle(.secondary)
            }.frame(minHeight: 44)
                .accessibilityIdentifier("task-children-loading-\(parent.id)")
        } else if let error = workspace.taskChildrenErrors[parent.id] {
            VStack(alignment: .leading, spacing: 2) {
                Text(error).font(.caption).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                Button("重试加载子会话") {
                    Task { await workspace.loadTaskChildren(parent, connection: connection,
                        more: workspace.taskChildrenCursors[parent.id] != nil, force: true) }
                }.font(.caption).frame(minHeight: 44).buttonStyle(.corptieInline)
                    .accessibilityIdentifier("task-children-retry-\(parent.id)")
            }
        } else if workspace.taskChildrenCursors[parent.id] != nil {
            Button {
                Task { await workspace.loadTaskChildren(parent, connection: connection, more: true) }
            } label: {
                Label("加载更多子会话", systemImage: "chevron.down")
                    .font(.caption).foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .contentShape(Rectangle())
            }.buttonStyle(.corptieInline)
                .accessibilityIdentifier("task-children-more-\(parent.id)")
        } else if pending.isEmpty, workspace.loadedTaskChildrenVersions[parent.id] != nil,
                  (hierarchyProjection.childCountByParent[parent.id] ?? 0) == 0 {
            Text(showingArchived ? PadL10n("没有归档子会话") : PadL10n("没有可显示的子会话"))
                .font(.caption).foregroundStyle(.secondary).frame(minHeight: 44)
        }
    }

    @ViewBuilder private func taskRow<Actions: View>(
        _ task: ClientTask, session: ClientSession, layout: PadSessionListRow, @ViewBuilder actions: () -> Actions
    ) -> some View {
        let sessionID: String? = session.id
        // Use the same activity projection that drives the running Project title.
        let activity = workspace.activityByTaskID[task.id]
            ?? .resolve(hasBinding: sessionID != nil, sessionExecutionStatus: session.executionStatus,
                        taskExecutionStatus: task.executionStatus)
        let isDeleting = task.deletionStatus == "deleting"
        let reclamation = (task.hierarchy?.activity).flatMap {
            ["reclamation", "reclamation_request"].contains($0.phase) ? $0 : nil
        }
        let scheduled = task.hasPendingScheduledWake
        let verificationPaused = workspace.sessionsByID[session.id]?.verificationPause != nil
        let indicators = Group {
            if scheduled {
                ScheduledWakeIcon(isActive: isActive)
            }
            if verificationPaused {
                Label("验证预算耗尽", systemImage: "pause.circle").font(.caption2).foregroundStyle(.orange)
            }
            if isDeleting {
                TaskReclaimingLabel()
            } else if let reclamation {
                Label(LocalizedStringKey(reclamation.title), systemImage: reclamation.symbol)
                    .font(.caption2).fixedSize()
            }
        }
        let visibleActivity = isDeleting || reclamation != nil ? nil : activity
        let primary = Button {
            if showingArchived {
                selectedArchivedTask = task
            } else if let sessionID, !workspace.sessionIsKnownUnavailable(sessionID) {
                onOpenSession(sessionID)
            }
        } label: {
            if layout.phoneGroup {
                Color.clear.contentShape(Rectangle())
                    .accessibilityLabel(phoneSessionLabelForVoiceOver(session, scheduled: scheduled,
                                                                     verificationPaused: verificationPaused))
            } else {
                layout.label {
                    sessionLabel(session, activity: visibleActivity, lifecycleState: task.lifecycleState) { indicators }
                }
            }
        }
        .buttonStyle(ProjectOutlineRowButtonStyle())
        .disabled(isDeleting)
        .accessibilityValue(Text(LocalizedStringKey(isDeleting ? "回收中"
            : reclamation?.title ?? (isPhone ? phoneStatusTitle(activity) : activity.labelKey))))
        .accessibilityIdentifier("project-task-\(task.id)")
        .contextMenu {
            if (sessionID == nil || task.logicalSessionId == nil) && task.deletionStatus == nil {
                Button("启动状态与恢复", systemImage: "arrow.clockwise") { startupRecoveryTask = task }
            }
            if task.hierarchy?.canCreateChild == true {
                Button("新建子会话",systemImage:"plus") {createChild(task)}
            }
            if let parentID = task.parentLogicalSessionId, let sessionID = workspace.detailSession(parentID)?.id {
                Button("打开父会话",systemImage:"arrow.turn.up.left") {onOpenSession(sessionID)}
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
                    _ = await entityCommands.run(connection, target: .task(task.id), kind: "task_restart", label: "重启会话") { api, requestID in
                        try await api.taskCommand(logicalSessionID: task.logicalSessionId, command: .restart, body: ClientEntityRequest(requestId: requestID))
                    }
                }
            } label: {
                Label("重启会话", systemImage: "arrow.clockwise")
            }
            .disabled(isDeleting || entityCommands.isBusy || sessionID == nil)

            Button {
                toggleTaskArchive(task)
            } label: {
                Label(task.archived ? PadL10n("恢复会话") : PadL10n("归档会话"), systemImage: "archivebox")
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

        if layout.phoneGroup {
            // As in ProjectOutlineHeaderRow, the main action fills the row
            // behind the independent controls, without nesting buttons.
            groupedSession(session, layout: layout, activity: visibleActivity, lifecycleState: task.lifecycleState,
                           indicators: { indicators }, actions: actions)
                .background { primary }
        } else {
            HStack(spacing: 0) {
                primary
                actions()
            }
        }
    }

    // MARK: Shared pieces

    private func toggleTaskArchive(_ task: ClientTask) {
        guard !entityCommands.isBusy, task.deletionStatus != "deleting" else { return }
        let willArchive = !task.archived
        Task {
            _ = await entityCommands.run(connection, target: .task(task.id), kind: "task_archive",
                                          label: willArchive ? "归档会话" : "恢复会话") { api, requestID in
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

/// Additional sources keep their own cursor and authorization. Searching and
/// sorting only re-project loaded rows, without starting a request per keypress.
struct PadPhoneHostSessions: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let device: PadWorkspaceDevice
    let gateway: PadConnection
    let active: Bool
    let archived: Bool
    let query: String
    let sort: PadOutlineSort
    var showHostName = true
    var workspace: PadWorkspace?

    @State private var source: PadConnection?
    @State private var sessions: [ClientSession] = []
    @State private var opened: ClientSession?
    @State private var cursor: String?
    @State private var next: String?
    @State private var revision = 0
    @State private var loading = false
    @State private var error: String?

    private struct Request: Equatable {
        let device: PadWorkspaceDevice
        let gateway: String
        let archived: Bool
        let cursor: String?
        let revision: Int
    }

    var body: some View {
        let request = Request(device: device, gateway: gateway.automationNotificationScope,
                              archived: archived, cursor: cursor, revision: revision)
        LazyVStack(alignment: .leading, spacing: 6) {
            if showHostName {
                Label { Text(device.name) } icon: {
                    DeviceBadge(id: device.id, icon: gateway.icon(for: device), side: 20)
                }.font(.subheadline).foregroundStyle(.secondary).lineLimit(1)
            }
            if !device.canOpenSessions {
                Text("此设备仅共享项目目录，无法读取会话。").font(.footnote).foregroundStyle(.secondary)
            } else {
                if let source {
                    if archived && source.supportsHostManagement {
                        let commands = source.projectCommands()
                        if commands.pending?.kind == "task_archive" {
                            Button("核对恢复结果") { Task { await commands.reconcile(source) } }
                                .buttonStyle(.corptieActionRow).disabled(commands.checking || commands.submitting)
                        }
                        if !commands.notice.isEmpty &&
                            (commands.outcome?.pending.kind == "task_archive" || commands.pending != nil) {
                            Text(commands.notice).font(.footnote)
                        }
                    }
                    rows(source)
                }
                if loading {
                    ProgressView().accessibilityLabel("正在读取会话")
                } else if let error {
                    Text(error).font(.footnote).foregroundStyle(.secondary)
                    Button("重试") { revision &+= 1 }.buttonStyle(.corptieActionRow)
                } else if let next {
                    Button("加载更多") { cursor = next }.buttonStyle(.corptieActionRow)
                }
            }
        }
        .task(id: active && device.canOpenSessions ? request : nil) {
            guard active, device.canOpenSessions else { return }
            await load(request)
        }
        .onChange(of: archived ? source?.projectCommands().outcome : nil) { _, value in
            guard value?.pending.kind == "task_archive",
                  value?.status == "completed", let source else { return }
            cursor = nil
            revision &+= 1
            if source === gateway, let workspace { Task { await workspace.inventory(source) } }
        }
        .sheet(item: $opened) { session in
            if let source {
                PadHostProjectWorkspace(connection: source, project: nil, hostName: device.name, initialSession: session.id)
            }
        }
    }

    @ViewBuilder private func rows(_ source: PadConnection) -> some View {
        let visible = workspace == nil ? sort.phoneHostSessions(sessions, archived: archived, query: query) : sessions
        if visible.isEmpty && !loading && error == nil && next == nil {
            Text(query.isEmpty ? (archived ? PadL10n("没有归档会话") : PadL10n("暂无任务会话")) : PadL10n("没有匹配的会话"))
                .font(.footnote).foregroundStyle(.secondary)
        }
        ForEach(visible) { session in
            if archived {
                PadArchivedSessionRow(session: session, connection: source, active: active && source.connected)
            } else {
                let row = PadSessionListRow(grouped: false, selected: false, showsSeparator: session.id != visible.last?.id)
                Button { opened = session } label: {
                    row.label {
                        Text(session.title).font(PadPhoneTypography(dynamicTypeSize).title)
                            .lineLimit(2).frame(minHeight: 44)
                    }
                }
                .buttonStyle(ProjectOutlineRowButtonStyle())
                .modifier(row)
                .accessibilityIdentifier("host-session-\(device.id)-\(session.id)")
            }
        }
    }

    private func load(_ request: Request) async {
        loading = true
        error = nil
        defer { if !Task.isCancelled { loading = false } }
        do {
            let (target, page) = try await gateway.sessionPage(for: device, source: source,
                                                              cursor: request.cursor, archived: archived)
            try Task.checkCancellation()
            guard gateway.automationNotificationScope == request.gateway else { return }
            if let tail = page.nextCursor, tail == request.cursor || page.items.isEmpty {
                throw ClientConnectionError.invalidResponse
            }
            source = target
            sessions = PadWorkspace.merge(request.cursor == nil ? [] : sessions, page.items)
            next = page.nextCursor
        } catch {
            guard !Task.isCancelled else { return }
            if case .paired(let id, _) = device.route {
                let direct = PadPairedHosts.shared.session(id: id, address: device.name)
                if !direct.connected, !direct.lanConnectionNotice.isEmpty {
                    self.error = direct.lanConnectionNotice
                    return
                }
            }
            self.error = PadConnection.explain(error)
        }
    }
}

private struct PadProjectHostHeader: View {
    let name: String
    let id: String
    let icon: DeviceIcon
    let create: () -> Void

    var body: some View {
        HStack {
            Label { Text(name) } icon: {
                DeviceBadge(id: PadWorkspaceDevice.key(id), icon: icon, side: 20)
            }.lineLimit(1)
            Spacer()
            Button(action: create) {
                Image(systemName: "folder.badge.plus").frame(minWidth: 44, minHeight: 44)
            }
            .buttonStyle(.corptieAction)
            .accessibilityLabel("在 \(name) 新建项目")
        }
        .font(.subheadline).foregroundStyle(.secondary)
    }
}

private struct PadHostProjectLabel: View {
    let project: ClientProject
    let hostName: String?
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let tablet = UIDevice.current.userInterfaceIdiom == .pad
        HStack(spacing: tablet ? ProjectOutlineMetrics.rowSpacing : nil) {
            PadProjectAvatar(project: project,
                size: tablet ? PadOutlineMetrics.avatarSize : ProjectOutlineMetrics.headerIconSize, image: nil,
                style: UIDevice.current.userInterfaceIdiom == .phone ? .projectCircle : .project)
            VStack(alignment: .leading, spacing: 2) {
                Text(project.displayName)
                    .font(tablet ? PadOutlineMetrics.projectTitle : PadPhoneTypography(dynamicTypeSize).title)
                    .foregroundStyle(tablet ? PadOutlineMetrics.projectColor(scheme) : Color.primary)
                    .lineLimit(2)
                if let hostName { Text(hostName).font(.caption2).foregroundStyle(.secondary).lineLimit(1) }
            }
        }
        .frame(minHeight: PadOutlineMetrics.minimumHeight)
        .contentShape(Rectangle())
    }
}

struct PadPairedHostProjects: View {
    let hostID: String
    let address: String
    let query: String
    let sort: PadOutlineSort
    let grouped: Bool
    let active: Bool
    let gateway: PadConnection
    let relayHost: ClientSharedHost?
    @State private var useSharedReads = false
    private var connection: PadConnection { PadPairedHosts.shared.session(id: hostID, address: address) }
    @State private var expanded = Set<String>()
    @State private var openedProject: ClientProject?
    @State private var commands: PadEntityCommandState?
    @State private var projects: [ClientProject] = []
    @State private var route: PadEntityRoute?
    @State private var failure: String?
    @State private var loading = true
    @State private var revision = 0

    private var visible: [ClientProject] {
        let search = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return sort.projects(projects).filter { search.isEmpty || $0.displayName.localizedCaseInsensitiveContains(search) }
    }

    var body: some View {
        let tablet = UIDevice.current.userInterfaceIdiom == .pad
        VStack(alignment: .leading, spacing: tablet ? 0 : 4) {
            if grouped {
                PadProjectHostHeader(name: address, id: hostID,
                                     icon: PadPairedHosts.shared.icon(for: hostID) ?? relayHost?.deviceIcon ?? .computer) { route = .createProject }
                    .disabled(commands == nil || failure != nil)
            }
            if let failure {
                if !useSharedReads || relayHost == nil { Text(grouped ? failure : "\(address) · \(failure)").font(.caption).foregroundStyle(.secondary) }
                Button("重试直连") { revision += 1 }.buttonStyle(.corptieActionRow)
                if let relayHost {
                    if useSharedReads {
                        PadSharedHostProjects(connection: gateway, host: relayHost, query: query, grouped: grouped, sort: sort)
                    }
                }
            } else if loading {
                ProgressView(grouped ? PadL10n("正在读取项目…") : address).font(.caption)
            } else if projects.isEmpty, query.isEmpty {
                Text(grouped ? "暂无项目" : "\(address) · 暂无项目").font(.caption).foregroundStyle(.secondary)
            }
            ForEach(failure != nil && useSharedReads ? [] : visible) { project in
                let toggle: () -> Void = {
                    if !expanded.insert(project.id).inserted { expanded.remove(project.id) }
                }
                ProjectOutlineHeaderRow(minimumHeight: 44, toggleExpanded: toggle) {
                    Button(action: toggle) {
                        HStack(spacing: tablet ? 0 : nil) {
                            ProjectOutlineDisclosureChevron(isExpanded: expanded.contains(project.id))
                            PadHostProjectLabel(project: project, hostName: grouped ? nil : address)
                        }
                        .contentShape(Rectangle())
                    }.buttonStyle(ProjectOutlineTitleButtonStyle())
                } discussion: { EmptyView() } actions: {
                    Menu {
                        Button("打开项目") { openedProject = project }
                        Button("编辑项目") { route = .editProject(project) }
                        Button("在此主机新建项目") { route = .createProject }
                    } label: { Image(systemName: "ellipsis.circle").frame(minWidth: 44, minHeight: 44) }
                    .corptieIconMenuStyle()
                }
                .disabled(failure != nil || commands == nil)
                if expanded.contains(project.id), failure == nil {
                    Button("打开项目工作区") { openedProject = project }.buttonStyle(.corptieActionRow)
                        .padding(.leading, ConsoleProjectOutlineMetrics.childIndent)
                    PadPairedProjectTasks(connection: connection, project: project, revision: revision) {
                        route = .editTask($0)
                    }
                    .padding(.leading, ConsoleProjectOutlineMetrics.childIndent)
                    .padding(.bottom, tablet ? PadOutlineMetrics.groupSpacing : 0)
                }
            }
            if !grouped, projects.isEmpty, commands != nil, failure == nil {
                Button("在 \(address) 新建项目") { route = .createProject }.buttonStyle(.corptieActionRow)
            }
            if let commands, commands.pending != nil {
                Button("核对操作状态") { Task { await commands.reconcile(connection) } }
                    .buttonStyle(.corptieActionRow)
                    .disabled(commands.checking)
            }
        }
        .task(id: [String(active), String(revision), String(PadPairedHosts.shared.projectRevisions[hostID] ?? 0)]) {
            guard active else { return }
            await load()
        }
        .onChange(of: commands?.outcome) { _, outcome in
            if outcome?.status == "completed" { revision += 1 }
        }
        .sheet(item: $openedProject, onDismiss: { revision += 1 }) { project in
            PadHostProjectWorkspace(connection: connection, project: project, hostName: address)
                .id([hostID, project.id])
        }
        .sheet(item: $route, onDismiss: { revision += 1 }) { destination in
            if let commands {
                switch destination {
                case .createProject:
                    PadCreateProjectSheet(connection: connection, commands: commands)
                case .editProject(let project):
                    PadEditProjectSheet(connection: connection, commands: commands, project: project) {}
                case .editTask(let task):
                    PadEditTaskSheet(connection: connection, commands: commands, task: task) {}
                default: EmptyView()
                }
            }
        }
    }

    private func load() async {
        loading = true
        failure = nil
        await connection.connectIfNeeded()
        guard !Task.isCancelled else { return }
        guard connection.connected else {
            useSharedReads = connection.lanRouteUnreachable
            projects = []
            failure = connection.lanConnectionNotice
            loading = false
            return
        }
        commands = connection.projectCommands()
        do {
            let api = ClientInventory(transport: try await connection.transport())
            var cursor: String?
            var visited = Set<String>()
            var records = [String: ClientProject]()
            repeat {
                let page = try await api.projects(cursor: cursor)
                try Task.checkCancellation()
                for project in page.items { records[project.id] = project }
                cursor = page.nextCursor
                if let cursor, !visited.insert(cursor).inserted { throw ClientConnectionError.invalidResponse }
            } while cursor != nil
            useSharedReads = false
            projects = records.values.sorted { $0.id < $1.id }
        } catch {
            guard !Task.isCancelled else { return }
            projects = []
            useSharedReads = PadConnection.isRouteUnavailable(error)
            failure = PadConnection.explain(error)
        }
        loading = false
    }
}

private struct PadPairedProjectTasks: View {
    let connection: PadConnection
    let project: ClientProject
    let revision: Int
    let editTask: (ClientTask) -> Void
    @State private var tasks: [ClientTask] = []
    @State private var error: String?
    @State private var loading = true
    @State private var retry = 0

    var body: some View {
        VStack(alignment: .leading) {
            if loading { ProgressView().controlSize(.small) }
            else if let error {
                Text(error).font(.caption).foregroundStyle(.secondary)
                Button("重试") { retry += 1 }.buttonStyle(.corptieActionRow)
            } else if tasks.isEmpty {
                Text("暂无进行中的会话").font(.caption).foregroundStyle(.secondary)
            } else {
                ForEach(tasks) { task in
                    Button { editTask(task) } label: {
                        Label(task.title, systemImage: "checklist").frame(minHeight: 44)
                    }.buttonStyle(.corptieInline)
                }
            }
        }
        .task(id: [revision, retry]) {
            loading = true
            error = nil
            do {
                let api = ClientTaskHierarchyAPI(transport: try await connection.transport(), surface: .pairedDevice)
                var cursor: String?
                var cursors = Set<String>()
                var ids = Set<String>()
                var result: [ClientTask] = []
                repeat {
                    let page = try await api.page(projectID: project.id, parentLogicalSessionID: nil, cursor: cursor, includeCompleted: false)
                    try Task.checkCancellation()
                    for task in page.tasks where task.projectId == project.id && ids.insert(task.id).inserted {
                        result.append(task)
                    }
                    cursor = page.nextCursor
                    if let cursor, !cursors.insert(cursor).inserted { throw ClientConnectionError.invalidResponse }
                } while cursor != nil
                tasks = result
            } catch {
                guard !Task.isCancelled else { return }
                self.error = PadConnection.explain(error)
            }
            loading = false
        }
    }
}

private struct PadHostSessionCreation: View {
    let hostID: String
    let address: String
    let relayConnection: PadConnection?
    @State private var attempt = 0
    private var connection: PadConnection { relayConnection ?? PadPairedHosts.shared.session(id: hostID, address: address) }

    var body: some View {
        Group {
            if connection.connected {
                PadHostProjectWorkspace(connection: connection, project: nil, hostName: address)
            } else if connection.lanConnectionNotice.isEmpty || connection.lanConnecting {
                ProgressView("正在连接 \(address)…")
            } else {
                Text(connection.lanConnectionNotice)
                Button("重试") { attempt += 1 }.buttonStyle(.corptieAction)
            }
        }.task(id: attempt) { await connection.connectIfNeeded() }
    }
}

private struct PadHostProjectCreation: View {
    let hostID: String
    let address: String
    var relayConnection: PadConnection? = nil
    @State private var commands: PadEntityCommandState?
    @State private var retry = 0
    @State private var error: String?
    @Environment(\.dismiss) private var dismiss

    private var connection: PadConnection { relayConnection ?? PadPairedHosts.shared.session(id: hostID, address: address) }

    var body: some View {
        Group {
            if let commands {
                PadCreateProjectSheet(connection: connection, commands: commands)
            } else if let error {
                VStack {
                    Text(address)
                    Text(error).foregroundStyle(.secondary)
                    Button("重试") { retry += 1 }.buttonStyle(.corptieAction)
                    Button("取消") { dismiss() }.buttonStyle(.corptieInline)
                }
            } else { ProgressView("正在连接 \(address)…") }
        }
        .task(id: retry) {
            error = nil
            await connection.connectIfNeeded()
            guard !Task.isCancelled else { return }
            if connection.connected { commands = connection.projectCommands() }
            else { error = connection.lanConnectionNotice }
        }
        .task(id: commands?.pending?.requestID) {
            guard let commands, commands.pending != nil else { return }
            do { try await Task.sleep(for: .seconds(3)) } catch { return }
            await commands.reconcile(connection)
        }
    }
}

private struct PadSharedHostProjects: View {
    let connection: PadConnection
    let host: ClientSharedHost
    let query: String
    let grouped: Bool
    let sort: PadOutlineSort
    @State private var projects: [ClientProject] = []
    @State private var error: String?
    @State private var loading = true
    @State private var revision = 0
    @State private var browsing = false
    @State private var selectedProject: ClientProject?
    @State private var routedConnection: PadConnection?
    @State private var creating = false

    var body: some View {
        VStack(alignment: .leading, spacing: UIDevice.current.userInterfaceIdiom == .pad ? 0 : nil) {
            HStack {
                if grouped {
                    Label { Text(host.name) } icon: {
                        DeviceBadge(id: host.id.uuidString.lowercased(), icon: host.deviceIcon ?? .computer, side: 20)
                    }.lineLimit(1)
                }
                Spacer()
                Menu {
                    if host.canOperate {
                        Button("新建项目") {
                            routedConnection = PadConnection(gateway: connection, host: host)
                            creating = true
                        }
                    }
                    Button("刷新项目") { revision += 1 }
                    Button("浏览项目目录") { browsing = true }
                } label: { Image(systemName: "ellipsis.circle").frame(minHeight: 44) }
                .corptieIconMenuStyle()
                .accessibilityLabel("管理 \(host.name)")
            }
            if let error {
                Text(error).font(.caption).foregroundStyle(.secondary)
                Button("重试") { revision += 1 }.buttonStyle(.corptieActionRow)
            } else if loading { ProgressView() }
            else if projects.isEmpty { Text("暂无项目").font(.caption).foregroundStyle(.secondary) }
            ForEach(sort.projects(projects).filter { query.isEmpty || $0.displayName.localizedCaseInsensitiveContains(query) }) { project in
                Button {
                    routedConnection = PadConnection(gateway: connection, host: host)
                    selectedProject = project
                } label: {
                    PadHostProjectLabel(project: project, hostName: grouped ? nil : host.name)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                }
                .buttonStyle(ProjectOutlineRowButtonStyle())
                .projectOutlineRowFeedback(selected: false)
                .disabled(!host.canOperate)
            }
        }
        .sheet(item: $selectedProject, onDismiss: { revision += 1 }) { project in
            if let routedConnection {
                PadHostProjectWorkspace(connection: routedConnection, project: project, hostName: host.name)
            }
        }
        .sheet(isPresented: $creating, onDismiss: { revision += 1 }) {
            if let routedConnection {
                PadHostProjectCreation(hostID: host.id.uuidString.lowercased(), address: host.name, relayConnection: routedConnection)
            }
        }
        .sheet(isPresented: $browsing) { PadSharedHostDirectory(connection: connection, host: host) }
        .task(id: [revision, PadPairedHosts.shared.projectRevisions[host.id.uuidString.lowercased()] ?? 0]) {
            loading = true
            error = nil
            do {
                let transport = try await connection.transport().readOnlyTransport(to: host)
                let api = ClientInventory(transport: transport)
                var result = [String: ClientProject]()
                var cursor: String?
                var seen = Set<String>()
                repeat {
                    let page = try await api.projects(cursor: cursor)
                    try Task.checkCancellation()
                    for project in page.items { result[project.id] = project }
                    cursor = page.nextCursor
                    if let cursor, !seen.insert(cursor).inserted { throw ClientConnectionError.invalidResponse }
                } while cursor != nil
                projects = result.values.sorted { $0.id < $1.id }
            } catch {
                guard !Task.isCancelled else { return }
                projects = []
                self.error = PadConnection.explain(error)
            }
            loading = false
        }
    }
}

struct PadSharedHostDirectory: View {
    let connection: PadConnection
    let host: ClientSharedHost
    @State private var listing: ClientProjectDirectory?
    @State private var path: String?
    @State private var retry = 0
    @State private var error: String?
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                if let error {
                    Text(error)
                    Button("重试") { retry += 1 }.corptieFormRow()
                } else if let listing {
                    DirectoryPathLabel(listing.path)
                    if let parent = listing.parent { Button("上一级") { path = parent }.corptieFormRow() }
                    ForEach(listing.directories, id: \.self) { name in
                        Button { path = (listing.path as NSString).appendingPathComponent(name) } label: {
                            DirectoryPathLabel(name)
                        }
                        .corptieFormRow()
                    }
                } else { ProgressView() }
            }
            .navigationTitle(host.name)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() }.buttonStyle(.corptieInline) } }
            .task(id: [path ?? "", String(retry)]) {
                listing = nil
                error = nil
                do {
                    let transport = try await connection.transport().readOnlyTransport(to: host)
                    let result = try await ClientSessionAPI(transport: transport).browseProjectDirectory(path)
                    try Task.checkCancellation()
                    listing = result
                } catch {
                    guard !Task.isCancelled else { return }
                    self.error = PadConnection.explain(error)
                }
            }
        }
    }
}

/// A project opened from the cross-host list keeps its own selection, command
/// receipts, timeline and inventory throughout the life of the presentation.
struct PadHostProjectWorkspace: View {
    let connection: PadConnection
    let project: ClientProject?
    let hostName: String
    var initialSession: String? = nil
    @State var workspace = PadWorkspace()
    @State private var controls = PadControlStore()
    @State private var controlTab: PadTab?
    @State private var openRequest = 0
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                VStack(alignment: .leading) {
                    Text(project?.displayName ?? (initialSession == nil ? PadL10n("新建会话") : PadL10n("任务会话"))).font(.headline).lineLimit(1)
                    Text(hostName).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
                Spacer()
                Button("完成") { dismiss() }.buttonStyle(.corptieAction)
            }.padding(.horizontal).padding(.vertical, 8)
            WorkspaceView(connection: connection, workspace: workspace, compactOpenSessionRequest: openRequest,
                onOpenWorktrees: { controlTab = .worktrees },
                openAutomation: { id, preview in controlTab = controls.selectAutomation(id: id, preview: preview) },
                focusedProject: project, startInCreation: project == nil && initialSession == nil)
                .environment(controls)
                .onAppear {
                    if let initialSession, openRequest == 0 {
                        workspace.selection = initialSession
                        openRequest += 1
                    }
                }
        }
        .sheet(isPresented: Binding(get: { controlTab != nil }, set: { if !$0 { controlTab = nil } })) {
            if let tab = controlTab {
                PadControlView(tab: tab, connection: connection, store: controls, openSession: { id in
                    controlTab = nil
                    workspace.selection = id
                    openRequest += 1
                })
                .task { controls.activate(tab, connection: connection) }
            }
        }
        .onChange(of: workspace.controlRevision) {
            if !workspace.controlPages.isEmpty { controls.apply(workspace.controlPages) }
            else if let snapshot = workspace.directControlSnapshot { controls.apply(snapshot) }
            else { controls.invalidate(connection) }
        }
        .onChange(of: scenePhase) {
            workspace.messageDeliverySceneChanged(active: scenePhase == .active, connection: connection)
            if scenePhase == .active { connection.requestRealtimeRecovery() }
            else { controls.pause() }
        }
        .task { await connection.monitorNetwork() }
        .task(id: connection.recoveryRevision) {
            guard connection.networkAvailable, connection.recoveryBlockedMessage == nil else { return }
            await workspace.runRealtime(connection, ownsGlobalNotifications: false)
        }
        .task(id: scenePhase == .active ? workspace.reconciliationKey(connection) : nil) {
            if scenePhase == .active { await workspace.reconcileAutomatically(connection) }
        }
        .onChange(of: workspace.deliveryKey(connection), initial: true) {
            workspace.scheduleMessageDelivery(connection)
        }
    }
}
