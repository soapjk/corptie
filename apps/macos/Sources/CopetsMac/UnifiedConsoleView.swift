import Combine
import CorptieConversation
import CorptieClientCore
import AppKit
import SwiftUI
import Observation

/// Navigation resources are not a second Session selection authority. Pane
/// roots read only the fields they use, so a Task highlight does not invalidate
/// the window-sized split and replace both native hosting roots.
@MainActor
@Observable
final class ConsoleNavigationSelectionState {
    var category: SessionCategory = .worker
    var projectID: String?
    var workerSessionID: String?

    func commit(category: SessionCategory, projectID: String?, workerSessionID: String?) {
        if self.category != category { self.category = category }
        if self.projectID != projectID { self.projectID = projectID }
        if self.workerSessionID != workerSessionID { self.workerSessionID = workerSessionID }
    }
}

struct UnifiedConsoleView: View {
    @State private var detailPresentation = ConversationDetailPresentationRepository(defaults: CorptieAppEnvironment.userDefaults)
    let modelCatalog = BackendClient.shared.modelCatalog
    let backendClient = BackendClient.shared
    @ObservedObject var sessionIndexStore = BackendClient.shared.sessionIndexStore
    @ObservedObject var archivedSessionState = BackendClient.shared.archivedSessionController
    /// Archived rows are loaded only after the archive surface is opened and
    /// never enter the resident active State Sync index.
    @StateObject var archivedSessionIndexStore = SessionIndexStore()
    let entityClient = EntityAPIClient.shared
    @ObservedObject var deviceProjects = AppStateStore.shared.deviceProjects
    @StateObject var layoutState = PanelLayoutState()
    @ObservedObject var presentationCache = SessionPresentationCache.shared
    @ObservedObject var viewportController = SessionViewportController.shared
    let selectionController = BackendClient.shared.sessionSelectionController
    @StateObject var sessionGroupProjectionStore = SessionGroupProjectionStore()
    @StateObject var outlineProjectionStore: ConsoleOutlineProjectionStore

    init(outlineProjectionStore: ConsoleOutlineProjectionStore? = nil) {
        let preferences = ConsoleOutlineExpansionPreferences()
        _outlineExpansionPreferences = State(initialValue: preferences)
        _collapsedGroupKeys = State(initialValue: preferences.loadCollapsedBots())
        _outlineProjectionStore = StateObject(wrappedValue: outlineProjectionStore ?? ConsoleOutlineProjectionStore(defaults: .standard))
    }

    @State var composerDraftRepository = ComposerDraftRepository.shared
    @State var detailRenderTask: Task<Void, Never>?
    @State var pendingSelectionTask: Task<Void, Never>?
    @State private var navigationSelection = ConsoleNavigationSelectionState()
    @State private var pagePresentation = SessionPagePresentationState()
    @AppStorage("ui.conversation.showDetails", store: CorptieAppEnvironment.userDefaults) private var showsDetailColumn = false
    var selectedCategory: SessionCategory {
        get { navigationSelection.category }
        nonmutating set { if navigationSelection.category != newValue { navigationSelection.category = newValue } }
    }
    /// nil 表示 Assistant 空间；非 nil 表示对应 Project 的 Task 空间。
    var selectedProjectId: String? {
        get { navigationSelection.projectID }
        nonmutating set { if navigationSelection.projectID != newValue { navigationSelection.projectID = newValue } }
    }
    var selectedWorkerSessionId: String? {
        get { navigationSelection.workerSessionID }
        nonmutating set { if navigationSelection.workerSessionID != newValue { navigationSelection.workerSessionID = newValue } }
    }
    @State var projectPendingEdit: Project?
    @State var projectPendingDeletion: Project?
    @State var projectDeletionError: String?
    @State var taskArchiveError: String?
    @State var taskPendingEdit: CorptieWorkerSession?
    @State var taskPendingRename: CorptieWorkerSession?
    @State var sessionPendingRename: TaskSession?
    @State var taskDeletionPresentation: TaskDeletionPresentation?
    @State var cleanupScope: TaskSessionCleanupScope?
    @State var taskDeletionError: String?
    @State var taskRestartError: String?
    @State var pendingTaskDeletionIds = Set<String>()
    @State var pendingTaskRestartIds = Set<String>()
    @State var pendingTaskChatIds = Set<String>()
    @State var isShowingWorkerArchive = false
    @State var submittedReadSequencesBySessionID: [String: Int] = [:]
    @AppStorage(
        "sessions.workerGroupingMode",
        store: CorptieAppEnvironment.userDefaults
    ) var workerGroupingModeRawValue = WorkerSessionGroupingMode.project.rawValue
    @Environment(\.accessibilityReduceMotion) var reduceOutlineMotion
    @EnvironmentObject var router: AppTabRouter
    @EnvironmentObject var sidebarState: TabSidebarState
    /// Chat「+」只创建 Assistant Chat；Project Chat 与 Task Session 由系统伴生创建。
    @State var showNewSessionCreation = false
    @State var isCreatingProject = false
    @State var isCreatingBot = false
    @State var choosingBotHost = false
    @State var createdBotID: String?
    @State var creationFocus: ConsoleCreationFocus?
    @State private var creationIssue: String?
    @State private var lastOpenedChatID: String?
    @State private var creationDraft = UnifiedCreationDraft()
    @State private var pendingCreationSwitch: (UnifiedCreationContext, String?)?

    struct TaskCreationTarget: Identifiable {
        let id = UUID()
        let projectID: String?
        var parentWorkerSessionId: String? = nil
    }
    @State var taskCreationTarget: TaskCreationTarget?
    struct StartupRecoveryTarget: Identifiable {
        let id: String
        var sourceID: String? = nil
    }
    @State var taskStartupRecoveryTarget: StartupRecoveryTarget?
    @State var narrowProjectHeaders = false
    @State var expandedParentWorkerSessionIDs: Set<String> = []
    /// Only explicitly folded BOT groups are saved across window lifetimes.
    @State var collapsedGroupKeys: Set<String>
    @State var entityGroupingRevision: UInt64 = 0
    /// 搜索交互状态。
    @State var searchText = ""
    // The results overlay owns its query. Keep the underlying outline and its scroll position intact.
    @State private var sidebarQuery = ""
    @State var searchSubmitRevision = 0
    // Recent-Session writes notify the whole defaults domain. Publish only
    // actual changes to these existing preferences into the window split.
    @State private var navigationModeValue = CorptieAppEnvironment.userDefaults.string(
        forKey: "console.navigationCard.navigationMode") ?? ConsoleNavigationMode.projectOutline.rawValue
    @State private var outlineSortValue = CorptieAppEnvironment.userDefaults.string(
        forKey: "console.workOutline.sort") ?? ProjectOutlineSort.initial.rawValue
    var navigationModeRawValue: String {
        get { navigationModeValue }
        nonmutating set {
            guard navigationModeValue != newValue else { return }
            navigationModeValue = newValue
            CorptieAppEnvironment.userDefaults.set(newValue, forKey: "console.navigationCard.navigationMode")
        }
    }
    var outlineSortRaw: String {
        get { outlineSortValue }
        nonmutating set {
            guard outlineSortValue != newValue else { return }
            outlineSortValue = newValue
            CorptieAppEnvironment.userDefaults.set(newValue, forKey: "console.workOutline.sort")
        }
    }
    @State var outlineExpansionPreferences: ConsoleOutlineExpansionPreferences
    @State var outlineFullyExpandedProjectIDs = Set<String>()
    @State var fullChatGroups: Set<String> = []
    @State var cardAttentionCount = 0
    @State var cardSelectionExplicitlyCleared = false
    @State private var didResolveInitialSession = false
    /// 每个 Tab（SessionCategory）独立记录其上一次选中的 Session，跨窗口/重启恢复，
    /// 避免不同 Tab 的选择相互覆盖。key 形如 `sessions.lastSelectedSessionId.<category>`。
    static let recentSessionIdsKey = "sessions.recentSessionIds"

    static func lastSelectedSessionKey(for category: SessionCategory) -> String {
        "sessions.lastSelectedSessionId.\(category.rawValue)"
    }

    var body: some View {
        sessionConversation
            .creationTransitionCanvas(requestID: creationDraft.requestID)
            .mainSidebar(.console, configuration: sidebarConfiguration) {
            consoleNavigationContent
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .environmentObject(router)
                .environmentObject(sidebarState)
                .environmentObject(backendClient)
                .environmentObject(layoutState)
        }
        .ignoresSafeArea(.container, edges: .top)
        .environmentObject(backendClient)
        .environmentObject(layoutState)
        .environment(\.isLiquidGlass, false)
        .modifier(ConversationSkinHost())

        .task(id: outlinePreparationKey) { await prepareOutline() }
        .task(id: entityGroupingRevision) {
            await sessionIndexStore.updateProjectTasks(backendClient.appState.outlineTasks)
        }
        .onReceive(router.failedWorkerDeletion) { id in
            guard let session = deviceProjects.sessions[id], session.status == .failed, session.awaitingStartupBinding,
                  let task = entityClient.task(id), task.logicalSessionId == session.logicalSessionId else { return }
            requestTaskSessionDeletion(task, session: session)
        }
        .onReceive(NotificationCenter.default.publisher(for: FailedCreationCleanup.didDelete)) { note in
            guard let receipt = note.object as? ClientDesktopCreation else { return }
            creationDraft.restoreAfterDiscard(receipt)
        }
        .onAppear {
            PerfStopwatch.event("UnifiedConsoleView·onAppear", value: 1)
            restoreInitialSessionIfAvailable(backendClient.sessions)
            restoreConsoleSpaceIfNeeded()
            activateSessions()
        }
        .onDisappear {
            deactivateSessions()
        }
        .onChange(of: sidebarState.isSelected) { _, isSelected in
            // 常驻子树后 onAppear/onDisappear 不再随 Tab 切换触发，改用
            // 每 Tab 独立激活状态驱动进入/离开语义，避免让其他四页失效。
            if isSelected {
                activateSessions()
            } else {
                ComposerCreationTransition.shared.cancel()
                deactivateSessions()
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: UserDefaults.didChangeNotification,
            object: CorptieAppEnvironment.userDefaults)) { _ in
            let defaults = CorptieAppEnvironment.userDefaults
            let mode = defaults.string(forKey: "console.navigationCard.navigationMode") ?? ConsoleNavigationMode.projectOutline.rawValue
            let sort = defaults.string(forKey: "console.workOutline.sort") ?? ProjectOutlineSort.initial.rawValue
            if navigationModeValue != mode { navigationModeValue = mode }
            if outlineSortValue != sort { outlineSortValue = sort }
        }
        .onReceive(backendClient.sessionsDidChange) { sessions in
            guard sidebarState.isSelected else { return }
            attemptPendingSelection(sessions)
            restoreInitialSessionIfAvailable(sessions)
            restoreConsoleContentIfNeeded()
            if let selectedSessionID = backendClient.selectedSession?.id {
                markOpenedSessionRead(sessionIndexStore.row(id: selectedSessionID)?.session)
            }
        }
        .task(id: sidebarState.isSelected && isShowingWorkerArchive && deviceProjects.includesLocal) {
            guard sidebarState.isSelected, isShowingWorkerArchive, deviceProjects.includesLocal else { return }
            await backendClient.refreshArchivedSessions(sessionKind: .worker)
        }
        .onReceive(archivedSessionState.$sessions) { sessions in
            updateArchiveIndex(sessions)
            guard deviceProjects.includesLocal, !showNewSessionCreation, sidebarState.isSelected, router.pendingSessionId == nil,
                  isShowingWorkerArchive else { return }
            restoreSelection(for: .worker)
        }
        .onChange(of: deviceProjects.archiveRevision) { _, _ in updateArchiveIndex(archivedSessionState.sessions) }
        .onChange(of: deviceProjects.selection.ids) { _, _ in
            creationFocus = nil
            createdBotID = nil
            updateArchiveIndex(archivedSessionState.sessions)
        }
        .onChange(of: [router.pendingSessionId, router.pendingWorkerSessionId]) { previous, _ in
            if previous.contains(where: { $0 != nil }) {
                pendingSelectionTask?.cancel()
                pendingSelectionTask = nil
            }
            attemptPendingSelection(backendClient.sessions)
        }
        .onReceive(selectionController.$selectedSessionID) { sessionID in
            pagePresentation.businessSelectionWillChange(to: sessionID)
            // @Published emits before storing the new value. Use the emitted
            // identity and never write back into the selection publisher.
            guard let sessionID,
                  let session = backendClient.appState.session(sessionID)
                    ?? backendClient.archivedSessions.first(where: { $0.id == sessionID }) else { return }
            // Keep the failed editor available for deletion from the sidebar.
            // Only a different creation needs to take its place.
            if showNewSessionCreation && creationDraft.failedCreation?.allowsDiscard != true { backgroundSubmittedCreation() }
            showNewSessionCreation = false
            synchronizeConsoleSelection(with: session)
            Self.recordSessionId(session.id, category: SessionCategory(session: session))
            if sidebarState.isSelected {
                viewportController.hydrate(session.id)
                markOpenedSessionRead(session)
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
            markOpenedSessionRead(backendClient.selectedSession)
        }
        .onChange(of: selectedCategory) { _, newValue in
            if newValue != .worker {
                isShowingWorkerArchive = false
            }
        }
        .onReceive(entityClient.sessionGroupingDidChange) { _ in
            entityGroupingRevision &+= 1
            guard sidebarState.isSelected, router.pendingSessionId == nil else { return }
            restoreConsoleSpaceIfNeeded()
            if selectedCategory == .worker {
                restoreConsoleContentIfNeeded()
            }
        }
        .sheet(item: $cleanupScope) { scope in
            TaskSessionCleanupSheet(scope: scope, cleanup: taskSessionCleanup, open: { try DesktopTaskSessionDeletion.client(for: scope.projectId) },
                                    protected: ComposerDraftRepository.shared.protectedWorkerSessionIDs) { selected in
                beginCleanup(projectId: scope.projectId, items: selected)
            }
        }
        .onChange(of: canStartSessionCleanup) { _, ready in
            if !ready {
                taskSessionCleanup.cancelUnsent()
                cleanupScope = nil
            }
        }
        .sheet(item: $router.processingTarget) { MacConflictProcessingPanel(target: $0) }
        .sheet(item: $projectPendingEdit) { project in
            ProjectDetailView(project: project)
        }
        .sheet(isPresented: $isCreatingProject) {
            ProjectCreateView()
        }
        .confirmationDialog(L10n("带着当前草稿切换目标？"), isPresented: Binding(
            get: { pendingCreationSwitch != nil }, set: { if !$0 { pendingCreationSwitch = nil } }
        ), titleVisibility: .visible, presenting: pendingCreationSwitch) { value in
            Button(L10n("带草稿切换")) {
                creationDraft.prepare(value.0, parentWorkerSessionID: value.1, keepingContent: true)
            }
            Button(L10n("取消"), role: .cancel) {}
        }
        .alert(L10n("无法新建会话"), isPresented: Binding(
            get: { creationIssue != nil }, set: { if !$0 { creationIssue = nil } }
        )) {
            Button(L10n("OK"), role: .cancel) {}
        } message: {
            Text(creationIssue ?? "")
        }
        .sheet(isPresented: $isCreatingBot) {
            RoleCreateView { role in
                let key = BotChatKey(roleID: role.roleId)
                outlineExpansionPreferences.setAssistantExpanded(true)
                setChatGroup(key.outlineID, expanded: true)
                creationFocus = .bot(key)
                createdBotID = key.outlineID
            }
        }
        .confirmationDialog(L10n("选择创建位置"), isPresented: $choosingBotHost, titleVisibility: .visible) {
            if deviceProjects.includesLocal {
                Button(backendClient.isOnline ? L10n("本机") : L10n("本机") + " · " + L10n("设备暂不可用")) {
                    if canCreateBotChat { isCreatingBot = true }
                }.disabled(!canCreateBotChat)
            }
            // The workspace relay does not grant host management rights.
            ForEach(deviceProjects.visibleHosts) { host in
                Button(host.label + " · " + L10n("无 BOT 管理权限")) {}.disabled(true)
            }
            Button(L10n("取消"), role: .cancel) {}
        }
        .onChange(of: taskCreationTarget?.id) { _, _ in
            guard let target = taskCreationTarget else { return }
            beginCreation(.resolve(session: backendClient.selectedSession, projectID: target.projectID), parentWorkerSessionID: target.parentWorkerSessionId)
            taskCreationTarget = nil
        }
        .sheet(item: $taskPendingEdit) { task in
            CorptieTaskEditView(task: task) {}
        }
        .sheet(item: $taskStartupRecoveryTarget) { task in
            ConversationTaskStartupRecovery(workerSessionId: ClientWorkspaceScope.parse(task.id)?.resource ?? task.id, api: {
                try DesktopSessionSync.startup(for: task.id, via: task.sourceID)
            }, openSession: { sessionId in
                router.pendingSessionId = ClientWorkspaceScope.isScoped(task.id) ? task.id : sessionId
            }, openParent: { parentId in
                if let id = deviceProjects.presentationID(parentId, from: task.sourceID ?? task.id),
                   let parent = entityClient.task(id) {
                    openTask(parent, session: workerSession(for: parent))
                }
            }, localize: L10n)
        }
        .sheet(item: $taskPendingRename) { task in
            RenameCorptieTaskSheet(task: task) {
                taskPendingRename = nil
            }
            .presentationBackground(.clear)
        }
        .sheet(item: $sessionPendingRename) { session in
            RenameSessionSheet(session: session) {
                sessionPendingRename = nil
            }
            .environmentObject(backendClient)
            .presentationBackground(.clear)
        }
        .sheet(item: $taskDeletionPresentation) { presentation in
            TaskDeletionInspectionView(task: presentation.task, client: entityClient, onCancel: { taskDeletionPresentation = nil }) { task, plan in
                CorptieTaskDeletionConfirmationView(
                    task: task,
                    plan: plan,
                    cleanupReason: presentation.reason,
                    onCancel: { taskDeletionPresentation = nil },
                    onMergeFirst: {
                        taskDeletionPresentation = nil
                        taskDeletionError = L10nFormat(
                            plan.parentWorkerSessionId == nil
                                ? "CorptieTask 未删除。请先在项目 Worktree 管理中将分支 %@ 合并到目标主分支，确认无待提交文件后再重试删除。"
                                : "子任务未删除。可在 Worktree 管理中将分支 %@ 合并到父分支，或重新选择强制删除。",
                            plan.worktree?.branchName ?? ""
                        )
                    },
                    onDelete: { force, deleteWorktree, artifactDisposition, options in
                        deleteTask(
                            task,
                            force: force,
                            deleteWorktree: deleteWorktree,
                            artifactDisposition: artifactDisposition, options: options
                        )
                    }
                )
            }
        }
        .alert(L10n("删除项目"), isPresented: Binding(
            get: { projectPendingDeletion != nil },
            set: { if !$0 { projectPendingDeletion = nil } }
        )) {
            Button(L10n("删除"), role: .destructive) {
                guard let project = projectPendingDeletion else { return }
                projectPendingDeletion = nil
                Task { await deleteProject(project) }
            }
            Button(L10n("取消"), role: .cancel) { projectPendingDeletion = nil }
        } message: {
            Text(L10nFormat(
                "Delete “%@”? All of its CorptieTasks will be deleted. This action cannot be undone.",
                projectPendingDeletion?.displayName ?? ""
            ))
        }
        .alert(L10n("操作失败"), isPresented: Binding(
            get: {
                projectDeletionError != nil || taskDeletionError != nil || taskRestartError != nil || taskArchiveError != nil
                    || (sidebarState.isSelected && router.navigationError != nil)
            },
            set: {
                if !$0 {
                    projectDeletionError = nil
                    taskDeletionError = nil
                    taskArchiveError = nil
                    taskRestartError = nil
                    router.navigationError = nil
                }
            }
        )) {
            Button(L10n("OK"), role: .cancel) {
                projectDeletionError = nil
                taskDeletionError = nil
                taskRestartError = nil
                taskArchiveError = nil
                router.navigationError = nil
            }
        } message: {
            Text(
                projectDeletionError
                    ?? taskDeletionError
                    ?? taskRestartError
                    ?? taskArchiveError
                    ?? router.navigationError
                    ?? ""
            )
        }
    }


    var consoleNavigationContent: some View {
        let searching = !sidebarQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return VStack(spacing: 0) {
            ZStack {
                normalConsoleNavigationContent
                    .opacity(searching ? 0 : 1).allowsHitTesting(!searching).accessibilityHidden(searching)
                if searching {
                    UnifiedSearchResultsView(query: sidebarQuery,
                        currentProjectID: selectedProjectId.flatMap { deviceProjects.includes($0) ? $0 : nil },
                        submitRevision: searchSubmitRevision, open: openSearchHit, openDeviceResult: { id in
                            guard deviceProjects.includes(id) else { return }
                            if let session = deviceProjects.sessions[id] {
                                openSessionFromUserSelection(session)
                            } else if deviceProjects.projects[id] != nil {
                                outlineProjectExpandedBinding(id).wrappedValue = true
                                sidebarQuery = ""
                            }
                        })
                    .frame(maxHeight: .infinity)
                }
            }
            ConflictDecisionInboxView()
        }
    }

    private func updateArchiveIndex(_ local: [TaskSession]) {
        var rows = deviceProjects.includesLocal ? local : []
        rows.append(contentsOf: deviceProjects.visibleArchives.filter { $0.resolvedSessionKind == .worker })
        archivedSessionIndexStore.replaceAll(with: rows)
    }

    var normalConsoleNavigationContent: some View {
        VStack(spacing: 0) {
            consoleNavigationBody
            if isShowingWorkerArchive { DesktopArchivePagination(directory: deviceProjects) }
        }
    }

    private var consoleNavigationBody: some View {
        HStack(spacing: 0) {
            if navigationMode == .projectOutline {
                unifiedProjectOutlineSidebar
                    .frame(maxWidth: .infinity)
            }
            if navigationMode == .sessionList {
                flatSessionSidebar
                    .frame(maxWidth: .infinity)
            }
            cardWorkspaceSidebar
                .frame(maxWidth: .infinity)
                .frame(width: navigationMode == .taskCards ? nil : 0)
                .clipped()
                .allowsHitTesting(navigationMode == .taskCards)
                .accessibilityHidden(navigationMode != .taskCards)
        }
        .frame(maxHeight: .infinity)
        .modifier(ConsoleTopEdgeEffectModifier())
    }

    var sidebarConfiguration: MainSidebarConfiguration {
        MainSidebarConfiguration(
            placeholder: L10n("搜索项目和会话"), identifier: "project-outline-search", text: $sidebarQuery,
            submit: { searchSubmitRevision &+= 1 },
            primary: AnyView(outlineCreationMenu),
            tools: AnyView(outlineOptionsMenu),
            searchLabel: L10n("搜索项目和会话记录"),
            loadsDeviceProjects: true
        )
    }

    var navigationMode: ConsoleNavigationMode {
        ConsoleNavigationMode.resolved(navigationModeRawValue)
    }

    var outlineSort: ProjectOutlineSort {
        ProjectOutlineSort(rawValue: outlineSortRaw) ?? .initial
    }

    var outlineOptionsMenu: some View {
        Menu {
            navigationModeOption(.projectOutline, title: L10n("分组"))
            navigationModeOption(.sessionList, title: L10n("列表"))
            navigationModeOption(.taskCards, title: L10n("卡片 · 实验"))
            Divider()
            Picker(L10n("排序方式"), selection: Binding(get: { outlineSortRaw }, set: { outlineSortRaw = $0 })) {
                ForEach(ProjectOutlineSort.allCases, id: \.rawValue) { mode in
                    Text(L10n(mode.title)).tag(mode.rawValue)
                }
            }
            .pickerStyle(.inline)
            Divider()
            Button(isShowingWorkerArchive ? L10n("返回活动会话") : L10n("查看归档会话")) {
                setWorkerArchiveVisible(!isShowingWorkerArchive)
            }
            .accessibilityIdentifier("project-outline-archive")
        } label: {
            Image(systemName: "ellipsis").font(.system(size: 13, weight: .regular))
                .foregroundStyle(Color(nsColor: WorkbenchStyle.sidebarControlTint))
                .frame(width: 28, height: 28).contentShape(Rectangle())
        }
        .corptieIconMenuStyle()
        .menuIndicator(.hidden)
        .accessibilityLabel(L10n("侧栏选项"))
        .accessibilityValue(navigationMode.accessibilityValue + " · " + L10n(outlineSort.title))
        .accessibilityIdentifier("project-outline-view")
        .help(L10n("视图、排序和归档"))
    }

    private func navigationModeOption(_ mode: ConsoleNavigationMode, title: String) -> some View {
        Button {
            navigationModeRawValue = mode.rawValue
        } label: {
            if navigationMode == mode {
                Label(title, systemImage: "checkmark")
            } else {
                Text(title)
            }
        }
    }

    var cardWorkspaceSidebar: some View {
        VStack(spacing: 8) {
            if cardAttentionCount > 0 {
                Text("\(cardAttentionCount) 待处理")
                    .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 10).padding(.top, 10)
            }
            cardWorkspace
        }
    }

    private var cardWorkspace: some View {
        let active = navigationMode == .taskCards
        let local = active && deviceProjects.includesLocal
        var projects: [Project] = local ? entityClient.projects : []
        var tasks: [CorptieWorkerSession] = local ? entityClient.tasks : []
        if active {
            projects.append(contentsOf: visibleDeviceProjects)
            if isShowingWorkerArchive {
                tasks.append(contentsOf: deviceProjects.visibleArchives.compactMap { deviceProjects.archivedTask($0.id) })
            } else {
                tasks.append(contentsOf: deviceProjects.tasks.values.filter { deviceProjects.includes($0.id) })
            }
        }
        let createBot: ((String) -> Void)? = canCreateBotChat ? { id in beginBotChat(id) } : nil
        return ConsoleCardWorkspace(isActive: active,
                projects: projects, tasks: tasks,
                sessionIndex: visibleSessionIndexStore, entityRevision: entityGroupingRevision, deviceRevision: deviceProjects.revision,
                sessionRevision: active ? visibleSessionIndexStore.contentRevision : 0,
                selectedWorkerSessionID: selectedWorkerSessionId,
                selectedSessionID: selectionController.presentationSessionID, query: searchText,
                sortMode: outlineSort, showsArchive: isShowingWorkerArchive,
                attentionCount: $cardAttentionCount,
                openChat: openSessionFromUserSelection, createChat: { beginCreation(.resolve(session: backendClient.selectedSession, projectID: nil, chatSpace: true)) },
                availableRoleIDs: active ? availableChatRoleIDs : [],
                collapsedChatGroups: $collapsedGroupKeys, createBotChat: createBot,
                openTask: openCardTask, clearSelection: {
                    cardSelectionExplicitlyCleared = true
                    pendingSelectionTask?.cancel()
                    pendingSelectionTask = nil
                    selectedWorkerSessionId = nil
                    backendClient.closeDetail()
                }, discuss: { project in
                    if let session = projectChatSession(for: project.id) { openProjectChat(for: project, session: session) }
                }, createTask: { presentTaskCreation(for: $0.id) },
                taskMenu: { task in taskContextMenuContent(for: task, session: workerSession(for: task)) })
    }

    private func openCardTask(_ task: CorptieWorkerSession, session: TaskSession?) {
        let current = session ?? deviceProjects.archivedSessions[task.id]
        openTask(task, session: current)
        guard current == nil, let id = task.logicalSessionId, !ClientWorkspaceScope.isScoped(id) else { return }
        Task { @MainActor in
            var hydrated = await AppStateSyncController.shared.hydrateSession(id)
            if hydrated == nil { hydrated = await backendClient.loadArchivedSession(id: id) }
            // A delayed history load must not steal a newer focus.
            guard selectedWorkerSessionId == task.id, let hydrated else { return }
            openSessionFromUserSelection(hydrated)
        }
    }

    func restoreConsoleSpaceIfNeeded() {
        guard !showNewSessionCreation, sidebarState.isSelected, router.pendingSessionId == nil else { return }
        if let session = backendClient.selectedSession {
            synchronizeConsoleSelection(with: session)
            return
        }
        if let selectedProjectId,
           backendClient.appState.project(selectedProjectId) != nil && deviceProjects.includes(selectedProjectId) {
            return
        }
        guard selectionController.selectedSessionID == nil else { return }
        restoreInitialSessionIfAvailable(backendClient.sessions)
        guard selectionController.selectedSessionID == nil else { return }
        selectedProjectId = entityClient.projects.first(where: { deviceProjects.includes($0.id) })?.id ?? visibleDeviceProjects.first?.id
        selectedCategory = selectedProjectId == nil ? .assistant : .worker
        selectDefaultContentForCurrentSpace()
    }

    private func restoreInitialSessionIfAvailable(_ sessions: [TaskSession]) {
        guard !showNewSessionCreation, !isShowingWorkerArchive, !didResolveInitialSession, !sessions.isEmpty else { return }
        didResolveInitialSession = true
        guard router.pendingSessionId == nil, selectionController.selectedSessionID == nil else { return }
        // Restore the existing recent-selection history before any default or
        // development preview. Explicit navigation/current selection still wins.
        if let restoredID = SessionSelectionRecoveryPolicy.restoring(
            recentSessionIDs: Self.restoredRecentSessionIds().filter { deviceProjects.includes($0) }, sessions: sessions),
           let session = sessions.first(where: { $0.id == restoredID }) {
            selectSessionAfterHighlight(session)
            return
        }
        guard let previewID = ProcessInfo.processInfo.environment["CORPTIE_DEVELOPMENT_PREVIEW_SESSION_ID"],
              deviceProjects.includes(previewID), let session = sessions.first(where: { $0.id == previewID }) else { return }
        selectSessionAfterHighlight(session)
    }

    func selectAssistantSpace() {
        selectedProjectId = nil
        selectedWorkerSessionId = nil
        selectedCategory = .assistant
        selectDefaultContentForCurrentSpace()
    }

    func selectProjectSpace(_ projectId: String) {
        guard selectedProjectId != projectId else { return }
        selectedProjectId = projectId
        selectedWorkerSessionId = nil
        selectedCategory = .worker
        selectDefaultContentForCurrentSpace()
    }

    func projectChatSession(for projectId: String) -> TaskSession? {
        sessionIndexStore.taskSessionLookup.projectChat(for: projectId)
    }

    func openProjectChat(for project: Project, session: TaskSession) {
        selectedProjectId = project.id
        selectedWorkerSessionId = nil
        selectedCategory = .project
        openSessionFromUserSelection(session)
    }

    func selectDefaultContentForCurrentSpace() {
        if selectedProjectId == nil {
            if let session = assistantSessionRows.first?.session {
                selectSessionAfterHighlight(session)
            } else {
                backendClient.closeDetail()
            }
            return
        }
        guard let selectedProjectId, deviceProjects.includes(selectedProjectId) else { return }
        if let task = visibleProjectTasks.first {
            selectedWorkerSessionId = task.id
            if let session = workerSession(for: task) {
                selectSessionAfterHighlight(session)
            } else {
                backendClient.closeDetail()
            }
        } else if let session = projectChatRows.first?.session {
            selectedCategory = .project
            selectSessionAfterHighlight(session)
        } else {
            backendClient.closeDetail()
        }
    }

    func restoreConsoleContentIfNeeded() {
        guard !showNewSessionCreation, sidebarState.isSelected, router.pendingSessionId == nil else { return }
        // A committed Session selection wins over stale page-local Task state.
        // Only attach a newly created Session when no Session is selected.
        if let session = backendClient.selectedSession {
            synchronizeConsoleSelection(with: session)
            return
        }
        // An empty archive has no active session to restore when returning from Settings.
        guard !isShowingWorkerArchive else { return }
        // Keep an unresolved selected identity while its data is hydrating.
        guard selectionController.selectedSessionID == nil else { return }
        restoreInitialSessionIfAvailable(backendClient.sessions)
        guard selectionController.selectedSessionID == nil else { return }
        // A Task without a Session is still an explicit, valid user selection.
        // Keep it authoritative across session-index refreshes instead of
        // treating the empty detail selection as a reason to jump to the
        // first Task in the Project. Once its Session appears, connect it here.
        if let selectedTask, selectedTask.projectId == selectedProjectId {
            if ConsoleTaskSelectionPolicy.isValidSelection(
                task: selectedTask,
                selectedProjectID: selectedProjectId
            ), let session = workerSession(for: selectedTask) {
                if backendClient.selectedSession?.id != session.id {
                    selectSessionAfterHighlight(session)
                }
            }
            return
        }
        guard ConsoleSelectionRefreshPolicy.permitsAutomaticDefaultSelection(
            selectedWorkerSessionID: selectedWorkerSessionId,
            selectedSessionID: selectionController.selectedSessionID,
            explicitlyCleared: navigationMode == .taskCards && cardSelectionExplicitlyCleared
        ) else { return }
        selectDefaultContentForCurrentSpace()
    }

    func synchronizeConsoleSelection(with session: TaskSession) {
        commitNavigationSelection(session)
        let previousChat = lastOpenedChatID
        lastOpenedChatID = session.isPersonalChat ? session.id : nil
        if session.isPersonalChat, previousChat != session.id {
            let key = session.botChatKey
            collapsedGroupKeys.remove(key.outlineID)
            if let group = outlineProjectionStore.sidebar?.chatGroups.first(where: { $0.id == key }),
               let index = group.rows.firstIndex(of: session.id), index >= BotChatPreview.limit {
                fullChatGroups.insert(key.outlineID)
            }
        }
        isShowingWorkerArchive = selectedCategory == .worker && isArchivedWorkerSession(session)
    }

    func commitNavigationSelection(_ session: TaskSession) {
        navigationSelection.commit(category: SessionCategory(session: session),
            projectID: session.resolvedSessionKind == .assistantChat ? nil : session.projectId,
            workerSessionID: session.resolvedSessionKind == .worker ? session.workerSessionId : nil)
    }

    func activateSessions() {
        // 常驻子树后 onAppear 会在启动时（selectedTab 仍为 console）就触发，
        // 只有真正处于 Console Tab 时才执行激活逻辑。
        guard sidebarState.isSelected else { return }
        if let selectedSession = backendClient.selectedSession {
            viewportController.hydrate(selectedSession.id)
            markOpenedSessionRead(selectedSession)
        }
        scheduleDetailRendering()
        backendClient.suppressBackgroundPolling = true
        attemptPendingSelection(backendClient.sessions)
        if router.pendingSessionId == nil {
            restoreConsoleContentIfNeeded()
        }
        Task { await entityClient.refreshRoles() }
    }

    func deactivateSessions() {
        pagePresentation.cancel()
        detailRenderTask?.cancel()
        detailRenderTask = nil
        pendingSelectionTask?.cancel()
        pendingSelectionTask = nil
        viewportController.persistNow()
        layoutState.canRenderDetailMessages = false
        backendClient.suppressBackgroundPolling = false
    }

    func scheduleDetailRendering() {
        detailRenderTask?.cancel()
        layoutState.canRenderDetailMessages = false
        PerfStopwatch.event("会话切换.scheduleDetailRendering=false", value: 1)
        detailRenderTask = Task { @MainActor in
            // Let NavigationSplitView establish its columns and paint the
            // lightweight shell before constructing Markdown/process cards.
            // This keeps the tab click responsive without adding a visible
            // loading delay on a normal display refresh.
            try? await Task.sleep(for: .milliseconds(80))
            guard !Task.isCancelled, sidebarState.isSelected else { return }
            layoutState.canRenderDetailMessages = true
            PerfStopwatch.event("会话切换.scheduleDetailRendering=true", value: 1)
        }
    }

    // 控制台「打开对话」→ 切到本 Tab 后，选中目标会话（sessions 加载完成后）。
    func attemptPendingSelection(_ sessions: [TaskSession]) {
        guard let pendingId = router.pendingSessionId else { return }
        let pendingWorkerSessionId = router.pendingWorkerSessionId
        if let session = sessionMatchingPendingSelection(pendingId, in: sessions) {
            pendingSelectionTask?.cancel()
            pendingSelectionTask = nil
            selectPendingRoute(session, requestedSessionId: pendingId, workerSessionId: pendingWorkerSessionId)
            return
        }
        if ClientWorkspaceScope.isScoped(pendingId) {
            if let session = backendClient.appState.session(pendingId) {
                selectPendingRoute(session, requestedSessionId: pendingId, workerSessionId: pendingWorkerSessionId)
            } else {
                router.failSessionNavigation(pendingId)
            }
            return
        }
        guard pendingSelectionTask == nil else { return }
        pendingSelectionTask = Task { @MainActor in
            defer { if !Task.isCancelled { pendingSelectionTask = nil } }
            var resolved = await AppStateSyncController.shared.hydrateSession(pendingId, workerSessionID: pendingWorkerSessionId)
            guard !Task.isCancelled, router.pendingSessionId == pendingId,
                  router.pendingWorkerSessionId == pendingWorkerSessionId else { return }
            if resolved == nil {
                // A deep link may explicitly target an archived session.
                resolved = await backendClient.loadArchivedSession(id: pendingId)
            }
            guard !Task.isCancelled, router.pendingSessionId == pendingId,
                  router.pendingWorkerSessionId == pendingWorkerSessionId else { return }
            if let session = resolved {
                selectPendingRoute(session, requestedSessionId: pendingId, workerSessionId: pendingWorkerSessionId)
            } else {
                router.failSessionNavigation(pendingId)
            }
        }
    }

    func selectPendingRoute(
        _ session: TaskSession,
        requestedSessionId: String,
        workerSessionId: String?
    ) {
        guard router.pendingSessionId == requestedSessionId,
              router.pendingWorkerSessionId == workerSessionId else { return }
        if let workerSessionId, session.workerSessionId != workerSessionId {
            router.failSessionNavigation(requestedSessionId)
            return
        }
        selectedCategory = SessionCategory(session: session)
        if selectedCategory == .worker {
            selectedProjectId = session.projectId
            selectedWorkerSessionId = workerSessionId ?? session.workerSessionId
            isShowingWorkerArchive = isArchivedWorkerSession(session)
        } else {
            selectedProjectId = nil
            selectedWorkerSessionId = nil
        }
        selectSessionAfterHighlight(session, focusComposer: router.pendingSessionNavigationSource == .userSelection
            || router.pendingSessionNavigationSource == .createdSession)
        router.consumeSessionNavigation(requestedSessionId)
    }

    // 未选中时恢复上次选中的会话（跨窗口/重启记忆）。
    func restoreLastSelectedSession(_ sessions: [TaskSession]) {
        guard backendClient.selectedSession == nil, !sessions.isEmpty else { return }
        restoreSelection(for: selectedCategory)
    }

    static func recordSessionId(_ id: String, category: SessionCategory) {
        CorptieAppEnvironment.userDefaults.set(id, forKey: lastSelectedSessionKey(for: category))
        let recentIds = SessionSelectionRecoveryPolicy.recording(
            id,
            in: restoredRecentSessionIds()
        )
        CorptieAppEnvironment.userDefaults.set(recentIds, forKey: recentSessionIdsKey)
    }

    static func restoredSessionId(for category: SessionCategory) -> String? {
        CorptieAppEnvironment.userDefaults.string(forKey: lastSelectedSessionKey(for: category))
    }

    static func restoredRecentSessionIds() -> [String] {
        CorptieAppEnvironment.userDefaults.stringArray(forKey: recentSessionIdsKey) ?? []
    }

    // 恢复某个 Tab（SessionCategory）下的选择：优先保留仍有效的当前选择，
    // 否则恢复该 Tab 上次选中的会话；若已删除/不属于该 Tab，则回退到第一个。
    func restoreSelection(for category: SessionCategory) {
        let index = visibleSessionIndexStore
        let targetId = resolvedSessionSelection(
            category: category,
            rows: scopedRows(index.rows),
            selectedSessionId: backendClient.selectedSession?.id,
            lastSelectedId: Self.restoredSessionId(for: category),
            workerScope: workerSessionScope
        )
        guard let targetId else {
            if let selectedSession = backendClient.selectedSession,
               SessionCategory(session: selectedSession) == category {
                backendClient.closeDetail()
            }
            return
        }
        guard targetId != backendClient.selectedSession?.id else { return }
        if let session = index.sessions.first(where: { $0.id == targetId }) {
            selectSessionAfterHighlight(session)
        }
    }

    func openSessionFromUserSelection(_ session: TaskSession) {
        if let pending = router.pendingSessionId { router.consumeSessionNavigation(pending) }
        selectSessionAfterHighlight(session, focusComposer: true)
        // Clicking an already selected row must also retry a failed receipt.
        markOpenedSessionRead(backendClient.appState.session(session.id) ?? session)
    }

    func selectSessionAfterHighlight(_ session: TaskSession, focusComposer: Bool = false) {
        creationFocus = nil
        createdBotID = nil
        SessionSwitchTrace.shared.ensureSelection(sessionID: session.id)
        let trace = SessionSwitchTrace.shared.start(.navigationSelection, sessionID: session.id)
        defer { SessionSwitchTrace.shared.finish(trace) }
        cardSelectionExplicitlyCleared = false
        pendingSelectionTask?.cancel()
        pendingSelectionTask = nil
        if pagePresentation.settledSessionID == session.id,
           backendClient.sessionSelectionController.selectedSessionID == session.id {
            backendClient.select(session: session, focusComposer: focusComposer)
            return
        }
        if pagePresentation.request(sessionID: session.id, title: session.title, activate: {
            commitNavigationSelection(session)
            viewportController.hydrate(session.id)
            backendClient.select(session: session, focusComposer: focusComposer)
        }) { return }
        // Commit the lightweight local selection synchronously. The native
        // row highlight and a warm timeline host can therefore paint in the
        // same event turn; provider/network work starts only after the target
        // content identity is already correct.
        commitNavigationSelection(session)
        viewportController.hydrate(session.id)
        backendClient.select(session: session, focusComposer: focusComposer)
    }

    var sessionCategoryPicker: some View {
        let unreadCounts = unreadSessionCounts(in: sessionIndexStore.rows.map(\.session))
        return HStack(spacing: 2) {
            ForEach(SessionCategory.allCases) { category in
                Button {
                    switchSessionCategory(to: category)
                } label: {
                    Label(category.title, systemImage: category.systemImage)
                        .font(.system(size: 10, weight: .semibold))
                        .labelStyle(.titleAndIcon)
                        .lineLimit(1)
                        .frame(maxWidth: .infinity, minHeight: 24)
                        .contentShape(Rectangle())
                        .overlay(alignment: .topTrailing) {
                            let count = unreadCounts[category, default: 0]
                            if count > 0 {
                                SessionCountBadge(count: count, fill: .red, diameter: 15)
                                    .padding(.top, 1)
                                    .padding(.trailing, 1)
                            }
                        }
                        .background {
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(selectedCategory == category
                                    ? Color(nsColor: .controlBackgroundColor)
                                    : Color.clear)
                        }
                }
                .buttonStyle(.corptieContainer)
            }
        }
        .padding(2)
        .background {
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(Color(nsColor: .quaternaryLabelColor).opacity(0.35))
        }
        .help(selectedCategory.title)
    }

    func switchSessionCategory(to category: SessionCategory) {
        guard category != selectedCategory else { return }
        if category != .worker {
            isShowingWorkerArchive = false
        }
        let targetId = resolvedSessionSelection(
            category: category,
            rows: scopedRows(sessionIndexStore.rows),
            selectedSessionId: backendClient.selectedSession?.id,
            lastSelectedId: Self.restoredSessionId(for: category),
            workerScope: workerSessionScope
        )

        // Commit the category and its restored Session in one button action.
        // This prevents sessionConversation from observing the temporary state
        // where the new category is active but the old category's Session is
        // still selected.
        selectedCategory = category
        guard let targetId,
              let session = backendClient.sessions.first(where: { $0.id == targetId }) else {
            return
        }
        pendingSelectionTask?.cancel()
        pendingSelectionTask = nil
        viewportController.hydrate(session.id)
        backendClient.select(session: session)
    }

    private func backgroundSubmittedCreation() {
        guard creationDraft.submissionStarted, !creationDraft.completionClaimed, !creationDraft.discardPending else { return }
        creationDraft.moveToBackground(center: .shared, drafts: composerDraftRepository)
        creationDraft = UnifiedCreationDraft()
    }

    private func beginCreation(_ context: UnifiedCreationContext, parentWorkerSessionID: String? = nil) {
        var next = context
        if next.projectID == nil, next.workspace == nil, next.roleID == nil, !deviceProjects.includesLocal {
            let hosts = deviceProjects.visibleHosts
            if hosts.count == 1 { next.workspace = deviceProjects.connection(to: hosts[0])?.workspaceScope }
        }
        let host = next.workspace?.key ?? DesktopProjectDirectory.localID
        guard deviceProjects.allowsCreation(on: host) ||
                (next.projectID == nil && next.roleID == nil && next.workspace == nil) else {
            creationIssue = L10n("设备暂不可用")
            return
        }
        backgroundSubmittedCreation()
        if !creationDraft.prompt.isEmpty || creationDraft.editor.draft.hasAttachments {
            pendingCreationSwitch = (next, parentWorkerSessionID)
        } else {
            creationDraft.prepare(next, parentWorkerSessionID: parentWorkerSessionID)
        }
        showNewSessionCreation = true
    }

    var canCreateBotChat: Bool {
        backendClient.isOnline && !isShowingWorkerArchive &&
            (deviceProjects.includesLocal || !deviceProjects.visibleHosts.isEmpty)
    }

    func beginBotChat(_ roleID: String) {
        let key = BotChatKey(scopedRoleID: roleID)
        let available = key.workspace == nil
            ? backendClient.appState.agent(roleID)?.status == "available"
            : deviceProjects.role(key)?.status == "available"
        guard canCreateBotChat, available else { creationIssue = L10n("BOT 暂不可用"); return }
        setChatGroup(key.outlineID, expanded: true)
        beginCreation(.botChat(roleID: roleID))
        clearSelectionForCreation()
    }

    private func clearSelectionForCreation() {
        pendingSelectionTask?.cancel()
        pendingSelectionTask = nil
        pagePresentation.cancel()
        selectedWorkerSessionId = nil
        backendClient.closeDetail()
    }

    private func createFromOutline() {
        switch creationFocus {
        case .project(let id):
            guard deviceProjects.allowsCreation(in: id), backendClient.appState.project(id) != nil else {
                creationIssue = L10n("项目暂不可用")
                return
            }
            beginCreation(.resolve(session: backendClient.selectedSession, projectID: id))
        case .bot(let key):
            guard let roleID = key.scopedRoleID else { creationIssue = L10n("BOT 暂不可用"); return }
            beginBotChat(roleID)
            return
        case nil:
            let selected = backendClient.selectedSession
            beginCreation(.resolve(session: selected, projectID: selectedProjectId,
                                   chatSpace: selectedCategory == .assistant))
        }
        clearSelectionForCreation()
    }

    var outlineCreationMenu: some View {
        Button(action: createFromOutline) {
            ConsoleToolbarGlyph.plus
        }
        .buttonStyle(.corptieShaped)
        .help(L10n("新建会话"))
        .accessibilityLabel(L10n("新建会话"))
        .accessibilityIdentifier("project-outline-create")
    }

    func presentTaskCreation(for projectID: String?) {
        taskCreationTarget = TaskCreationTarget(projectID: projectID)
    }

    func sessionRow(_ row: SessionRowModel, showsHoverFeedback: Bool = true) -> some View {
        let isSelected = selectionController.presentationSessionID == row.session.id
        return ConsoleSessionRow(
            showsHoverFeedback: showsHoverFeedback,
            isActive: sidebarState.isSelected,
            row: row,
            selectionRequested: { openSessionFromUserSelection($0) },
            menuContent: { session, isRenaming in
                sessionContextMenuContent(for: session, isRenaming: isRenaming)
            }
        )
            .listRowBackground(
                RoundedRectangle(cornerRadius: 5, style: .continuous)
                    .fill(isSelected ? Color.accentColor.opacity(0.09) : Color.clear)
                    .padding(.horizontal, 8)
            )
    }

    @ViewBuilder
    func sessionGroupHeader(_ group: SessionGroup) -> some View {
        let isCollapsed = collapsedGroupKeys.contains(group.key)
        Button {
            withAnimation(.easeInOut(duration: 0.15)) {
                if isCollapsed {
                    collapsedGroupKeys.remove(group.key)
                } else {
                    collapsedGroupKeys.insert(group.key)
                }
            }
        } label: {
            HStack(spacing: 6) {
                Image(systemName: isCollapsed ? "chevron.right" : "chevron.down")
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(.secondary)
                    .frame(width: 12)
                Text(group.title)
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(.secondary)
                SessionCountBadge(
                    count: group.rows.count,
                    fill: Color.secondary.opacity(0.82),
                    diameter: 16
                )
                let unreadCount = group.rows.lazy.filter { isSessionUnread($0.session) }.count
                if unreadCount > 0 {
                    SessionCountBadge(count: unreadCount, fill: .red, diameter: 15)
                }
                Spacer()
            }
            .padding(.top, 4)
            .contentShape(Rectangle())
        }
        .buttonStyle(.corptieInline)
    }

    // MARK: - 会话分组

    var workerSessionScope: WorkerSessionScope {
        isShowingWorkerArchive ? .archived : .active
    }

    var workerGroupingMode: WorkerSessionGroupingMode {
        WorkerSessionGroupingMode(rawValue: workerGroupingModeRawValue) ?? .project
    }

    /// 一级分类依据 provider-neutral sessionKind；Worker 会话按 Project 分组。
    var groupedSessions: [SessionGroup] {
        let index = visibleSessionIndexStore
        let key = SessionGroupProjectionKey(
            groupingRevision: index.groupingRevision,
            filterRevision: index.filterRevision,
            entityRevision: entityGroupingRevision,
            category: selectedCategory,
            workerScope: workerSessionScope,
            workerGroupingMode: workerGroupingMode,
            searchText: searchText
        )
        return sessionGroupProjectionStore.groups(for: key) {
            makeSessionGroups(
                rows: searchFilteredRows,
                roles: entityClient.roles,
                tasks: backendClient.appState.outlineTasks,
                projects: (deviceProjects.includesLocal ? entityClient.projects : []) + visibleDeviceProjects,
                category: selectedCategory,
                workerScope: workerSessionScope,
                workerGroupingMode: workerGroupingMode
            )
        }
    }

    func setWorkerArchiveVisible(_ isVisible: Bool) {
        guard isShowingWorkerArchive != isVisible else { return }
        isShowingWorkerArchive = isVisible
        creationFocus = nil
        createdBotID = nil
        searchText = ""
        sidebarQuery = ""
        if isVisible {
            if archivedSessionIndexStore.rows.isEmpty {
                backendClient.closeDetail()
            } else {
                restoreSelection(for: .worker)
            }
        } else {
            restoreSelection(for: .worker)
        }
    }

    func markOpenedSessionRead(_ session: TaskSession?) {
        guard sidebarState.isSelected,
              NSApp.isActive,
              let session,
              let sequence = SessionReadAcknowledgementPolicy.sequenceForOpenedSession(
                  session,
                  alreadySubmittedSequence: submittedReadSequencesBySessionID[session.id]
              ) else { return }
        submittedReadSequencesBySessionID[session.id] = sequence
        Task { @MainActor in
            await Task.yield()
            let succeeded = await backendClient.markSessionMessagesRead(
                sessionID: session.id,
                throughSequence: sequence
            )
            if !succeeded, submittedReadSequencesBySessionID[session.id] == sequence {
                submittedReadSequencesBySessionID.removeValue(forKey: session.id)
            }
        }
    }

    private func scopedRows(_ rows: [SessionRowModel]) -> [SessionRowModel] {
        deviceProjects.selection.ids == nil ? rows : rows.filter { deviceProjects.includes($0.id) }
    }

    // 按搜索词筛选当前 Tab 下的会话（匹配标题/摘要/Agent/工作目录）。
    var searchFilteredRows: [SessionRowModel] {
        filteredSessionRows(scopedRows(visibleSessionIndexStore.rows), query: searchText)
    }

    var visibleSessionIndexStore: SessionIndexStore {
        isShowingWorkerArchive ? archivedSessionIndexStore : sessionIndexStore
    }

    // MARK: - 中：对话（纸面卡片 + 常驻详情 side panel）

    @ViewBuilder var sessionConversation: some View {
        if showNewSessionCreation {
            if sidebarState.isSelected {
                let draft = creationDraft
                UnifiedConversationCreateView(draft: draft) { session, _ in
                    guard creationDraft === draft, showNewSessionCreation,
                          let session = backendClient.appState.session(session.id) else { return }
                    ComposerCreationTransition.shared.complete(requestID: draft.requestID, sessionID: session.id)
                    draft.preserveFollowup(for: session, in: composerDraftRepository)
                    viewportController.pendingCreationSessionID = session.id
                    synchronizeConsoleSelection(with: session)
                    backendClient.select(session: session)
                    showNewSessionCreation = false
                    creationDraft = UnifiedCreationDraft()
                }
                .id(draft.requestID)
            } else {
                Color.clear
            }
        } else {
            ResidentSessionPageSwitcher(presentation: pagePresentation,
                selectedSessionID: residentSelectedSessionID, isActive: sidebarState.isSelected,
                backend: backendClient, cache: presentationCache, drafts: composerDraftRepository,
                viewport: viewportController, detailPresentation: detailPresentation, layout: layoutState) {
                unselectedConversation.environmentObject(router).environmentObject(sidebarState)
                    .environmentObject(backendClient).environmentObject(layoutState)
                    .overlay(alignment: .topTrailing) { MainWindowTaskSurfaceView().padding(.trailing, 12) }
            }
        }
    }

    private var residentSelectedSessionID: String? {
        guard let session = backendClient.selectedSession, session.hasValidProductClassification,
              SessionCategory(session: session) == selectedCategory,
              navigationMode == .taskCards || selectedCategory != .worker
                || isArchivedWorkerSession(session) == isShowingWorkerArchive else { return nil }
        return session.id
    }

    @ViewBuilder private var unselectedConversation: some View {
        if let task = selectedTask {
            HStack(spacing: MainWindowPageLayoutMetrics.columnSpacing) {
                VStack(spacing: 12) {
                    Image(systemName: "bubble.left.and.exclamationmark.bubble.right")
                        .font(.system(size: 32, weight: .light))
                        .foregroundStyle(.secondary)
                    Text(task.title)
                        .font(.system(size: 18, weight: .semibold))
                        .multilineTextAlignment(.center)
                    Text(pendingTaskChatIds.contains(task.id)
                         ? L10n("正在准备聊天…")
                         : L10n("Session is not ready. Try again shortly."))
                        .font(.system(size: 12))
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                        .frame(maxWidth: 360)
                    if task.currentSessionId == nil && task.archived != true
                        && task.deletionStatus == nil && task.lifecycleState == "todo" {
                        Button(L10n("准备聊天"), systemImage: "bubble.left") {
                            prepareTaskChat(task)
                        }
                        .buttonStyle(.corptieAction)
                        .disabled(pendingTaskChatIds.contains(task.id))
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .modifier(ConversationDetailCardSurface(enabled: navigationMode == .taskCards))

                SessionCorptieTaskDetailCard(workerSessionId: task.id)
                    .frame(width: ConversationDetailWidgetMetrics.railWidth)
                    .frame(maxHeight: .infinity)
            }
            .padding(MainWindowPageLayoutMetrics.outerPadding)
            .modifier(ConsoleDetailColumnBackground())
        } else {
            ContentUnavailableView(
                L10n("Select a Session"),
                systemImage: "bubble.left.and.bubble.right",
                description: Text(L10n("从左侧选择一个会话查看对话"))
            )
        }
    }

}

private struct ConsoleTopEdgeEffectModifier: ViewModifier {
    @ViewBuilder
    func body(content: Content) -> some View {
        if #available(macOS 26.0, *) {
            content.scrollEdgeEffectHidden(true, for: .top)
        } else {
            content
        }
    }
}

private struct ConflictDecisionInboxView: View {
    private let inbox = OperationNotificationManager.shared.conflictDecisions
    @State private var showing = false

    var body: some View {
        if !inbox.pending.isEmpty {
            Divider()
            Button { showing.toggle() } label: {
                HStack(spacing: 8) {
                    Image(systemName: "tray").accessibilityHidden(true)
                    Text(L10n("合并冲突待处理"))
                    Spacer(minLength: 4)
                    Text(inbox.pending.count, format: .number).monospacedDigit()
                    Image(systemName: "chevron.up").font(.caption2).accessibilityHidden(true)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
                .contentShape(Rectangle())
            }
            .buttonStyle(.corptieInline)
            .accessibilityLabel(Text(L10nFormat("合并冲突待处理（%lld）", inbox.pending.count)))
            .conversationCard(isPresented: $showing) {
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        ForEach(inbox.pending, id: \.id) { notice in
                            VStack(alignment: .leading, spacing: 6) {
                                Text(L10n(notice.title)).font(.headline)
                                Text(notice.body).fixedSize(horizontal: false, vertical: true)
                                Button(L10n("查看待处理消息")) {
                                    showing = false
                                    AppDelegate.shared?.openProcessing(session: notice.sessionId, message: notice.messageId, title: notice.title, reason: notice.body, jobID: notice.jobId)
                                }
                                .buttonStyle(.corptieAction)
                            }
                        }
                    }.padding()
                }.frame(width: 360, height: 240)
            }
        }
    }
}

struct MacConflictProcessingPanel: View {
    let target: ConflictProcessingTarget

    var body: some View {
        if let source = target.sourceSessionID, ClientWorkspaceScope.isScoped(source) {
            ConflictProcessingPanel(target: target, transport: { try DesktopSessionSync.workspace(source).transport })
                .frame(width: 520, height: 410)
        } else {
            localPanel
        }
    }

    private var localPanel: some View {
        ConflictProcessingPanel(target: target, recovery: { id, retry in
            let url = BackendClient.shared.baseURL.appending(path: "worktree-management/jobs").appending(path: id)
            @MainActor func request(_ request: URLRequest) async throws -> WorktreeIntegrationJob {
                let (data, response) = try await URLSession.shared.data(for: request)
                guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
                    throw BackendError.message(BackendClient.errorMessage(from: data) ?? "合并作业请求失败。")
                }
                return try JSONDecoder().decode(WorktreeIntegrationJobEnvelope.self, from: data).job
            }
            let job = try await request(URLRequest(url: url))
            guard job.supports("retry"), job.phase != "conflict_waiting_for_user" else {
                if retry { throw NSError(domain: "CorptieIntegration", code: 409, userInfo: [NSLocalizedDescriptionKey: "作业状态已变化，当前无法重试。"]) }
                return false
            }
            if retry {
                var command = URLRequest(url: url.appending(path: "retry"))
                command.httpMethod = "POST"
                command.setValue("application/json", forHTTPHeaderField: "Content-Type")
                command.httpBody = Data("{}".utf8)
                _ = try await request(command)
            }
            return !retry
        }) { id in
            let base = BackendClient.shared.baseURL.appending(path: "sessions").appending(path: target.sessionID)
            var url = URLComponents(url: base.appending(path: "timeline/window"), resolvingAgainstBaseURL: false)
            url?.queryItems = [URLQueryItem(name: "anchorKind", value: "item"), URLQueryItem(name: "anchor", value: id),
                URLQueryItem(name: "before", value: "1"), URLQueryItem(name: "after", value: "1")]
            guard let endpoint = url?.url else { throw URLError(.badURL) }
            let page = try await BackendClient.requestEarlierHistoryPage(at: endpoint)
            guard let item = page.items.first(where: { $0.id == id }) else {
                throw BackendError.message("该问题已移除。请查看子任务的最新状态。")
            }
            return (item.userInput, item.status)
        } respond: { id, answers, action in
            try await BackendClient.shared.respondToUserInput(sessionID: target.sessionID, itemID: id, answers: answers, action: action)
        }.frame(width: 520, height: 410)
    }
}
