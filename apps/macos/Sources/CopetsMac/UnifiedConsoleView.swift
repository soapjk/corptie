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
    var workID: String?
    var taskID: String?

    func commit(category: SessionCategory, workID: String?, taskID: String?) {
        if self.category != category { self.category = category }
        if self.workID != workID { self.workID = workID }
        if self.taskID != taskID { self.taskID = taskID }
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
    @StateObject var layoutState = PanelLayoutState()
    @ObservedObject var presentationCache = SessionPresentationCache.shared
    @ObservedObject var viewportController = SessionViewportController.shared
    let selectionController = BackendClient.shared.sessionSelectionController
    @StateObject var sessionGroupProjectionStore = SessionGroupProjectionStore()
    @StateObject var outlineProjectionStore = ConsoleOutlineProjectionStore(defaults: .standard)
    @State var composerDraftRepository = ComposerDraftRepository()
    @State var detailRenderTask: Task<Void, Never>?
    @State var pendingSelectionTask: Task<Void, Never>?
    @State private var navigationSelection = ConsoleNavigationSelectionState()
    @State private var pagePresentation = SessionPagePresentationState()
    @AppStorage("ui.conversation.showDetails", store: CorptieAppEnvironment.userDefaults) private var showsDetailColumn = false
    var selectedCategory: SessionCategory {
        get { navigationSelection.category }
        nonmutating set { if navigationSelection.category != newValue { navigationSelection.category = newValue } }
    }
    /// nil 表示 Assistant 空间；非 nil 表示对应 Work 的 Task 空间。
    var selectedWorkId: String? {
        get { navigationSelection.workID }
        nonmutating set { if navigationSelection.workID != newValue { navigationSelection.workID = newValue } }
    }
    var selectedTaskId: String? {
        get { navigationSelection.taskID }
        nonmutating set { if navigationSelection.taskID != newValue { navigationSelection.taskID = newValue } }
    }
    @State var workPendingEdit: Work?
    @State var workPendingDeletion: Work?
    @State var workDeletionError: String?
    @State var taskArchiveError: String?
    @State var taskPendingEdit: CorptieTask?
    @State var taskPendingRename: CorptieTask?
    @State var sessionPendingRename: TaskSession?
    @State var taskDeletionPresentation: CorptieTask?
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
    ) var workerGroupingModeRawValue = WorkerSessionGroupingMode.work.rawValue
    @Environment(\.accessibilityReduceMotion) var reduceOutlineMotion
    @EnvironmentObject var router: AppTabRouter
    private static let usesResidentDetailHosts = CorptieAppEnvironment.isDevelopment
        && ProcessInfo.processInfo.environment["CORPTIE_DETAIL_RESIDENT_HOSTS"] == "1"
    static let usesResidentPages = true
    static let usesPageGateProof = CorptieAppEnvironment.isDevelopment
        && ProcessInfo.processInfo.environment["CORPTIE_SESSION_FRAME_GATE"] == "1"
    @EnvironmentObject var sidebarState: TabSidebarState
    /// Chat「+」只创建 Assistant Chat；Work Chat 与 Task Session 由系统伴生创建。
    @State var showNewSessionCreation = false
    @State var isCreatingWork = false
    @State private var creationDraft = UnifiedCreationDraft()

    struct TaskCreationTarget: Identifiable {
        let id = UUID()
        let workID: String?
        var parentTaskId: String? = nil
    }
    @State var taskCreationTarget: TaskCreationTarget?
    struct StartupRecoveryTarget: Identifiable {
        let id: String
        let parentTaskId: String?
        let workId: String
    }
    @State var taskStartupRecoveryTarget: StartupRecoveryTarget?
    @State var expandedParentTaskIDs: Set<String> = []
    /// 已收起的子分类分组 key 集合（仅内存态，跟随当前页面生命周期）。
    @State var collapsedGroupKeys: Set<String> = []
    @State var entityGroupingRevision: UInt64 = 0
    /// 搜索交互状态。
    @State var isSearching = false
    @State var searchText = ""
    @State var searchSubmitRevision = 0
    @FocusState var isSearchFieldFocused: Bool
    // Recent-Session writes notify the whole defaults domain. Publish only
    // actual changes to these existing preferences into the window split.
    @State private var navigationModeValue = CorptieAppEnvironment.userDefaults.string(
        forKey: "console.navigationCard.navigationMode") ?? ConsoleNavigationMode.workOutline.rawValue
    @State private var outlineSortValue = CorptieAppEnvironment.userDefaults.string(
        forKey: "console.workOutline.sort") ?? WorkOutlineSort.standard.rawValue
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
    @State var outlineExpansionPreferences = ConsoleOutlineExpansionPreferences()
    @State var outlineFullyExpandedWorkIDs = Set<String>()
    @State var showsAllChatSessions = false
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
        ConsoleWindowSplitView(mode: navigationMode, isActive: sidebarState.isSelected) {
            consoleNavigationContent
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(WorkbenchStyle.workColumnColor)
                .ignoresSafeArea(.container, edges: .top)
                .environmentObject(router)
                .environmentObject(sidebarState)
                .environmentObject(backendClient)
                .environmentObject(layoutState)
        } detail: {
            sessionConversation
                .ignoresSafeArea(.container, edges: .top)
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
        .onAppear {
            sessionIndexStore.updateWorkTasks(entityClient.tasks)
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
                deactivateSessions()
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: UserDefaults.didChangeNotification,
            object: CorptieAppEnvironment.userDefaults)) { _ in
            let defaults = CorptieAppEnvironment.userDefaults
            let mode = defaults.string(forKey: "console.navigationCard.navigationMode") ?? ConsoleNavigationMode.workOutline.rawValue
            let sort = defaults.string(forKey: "console.workOutline.sort") ?? WorkOutlineSort.standard.rawValue
            if navigationModeValue != mode { navigationModeValue = mode }
            if outlineSortValue != sort { outlineSortValue = sort }
        }
        .onReceive(backendClient.sessionsDidChange) { sessions in
            guard sidebarState.isSelected else { return }
            attemptPendingSelection(sessions)
            restoreInitialSessionIfAvailable(sessions)
            restoreConsoleContentIfNeeded()
            if let selectedSessionID = backendClient.selectedSession?.id {
                markOpenedSessionRead(sessions.first(where: { $0.id == selectedSessionID }))
            }
        }
        .onReceive(archivedSessionState.$sessions) { sessions in
            archivedSessionIndexStore.replaceAll(with: sessions)
            guard !showNewSessionCreation, sidebarState.isSelected, router.pendingSessionId == nil,
                  isShowingWorkerArchive else { return }
            restoreSelection(for: .worker)
        }
        .onChange(of: router.pendingSessionId) { _, _ in
            attemptPendingSelection(backendClient.sessions)
        }
        .onReceive(selectionController.$selectedSessionID) { sessionID in
            if Self.usesPageGateProof || Self.usesResidentPages { pagePresentation.businessSelectionWillChange(to: sessionID) }
            // @Published emits before storing the new value. Use the emitted
            // identity and never write back into the selection publisher.
            guard let sessionID,
                  let session = backendClient.sessions.first(where: { $0.id == sessionID })
                    ?? backendClient.archivedSessions.first(where: { $0.id == sessionID }) else { return }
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
            sessionIndexStore.updateWorkTasks(entityClient.tasks)
            entityGroupingRevision &+= 1
            guard sidebarState.isSelected, router.pendingSessionId == nil else { return }
            restoreConsoleSpaceIfNeeded()
            if selectedCategory == .worker {
                restoreConsoleContentIfNeeded()
            }
        }
        .sheet(item: $router.processingTarget) { MacConflictProcessingPanel(target: $0) }
        .sheet(item: $workPendingEdit) { work in
            WorkDetailView(work: work)
        }
        .sheet(isPresented: $isCreatingWork) {
            WorkCreateView()
        }
        .onChange(of: taskCreationTarget?.id) { _, _ in
            guard let target = taskCreationTarget else { return }
            creationDraft.prepare(.resolve(session: backendClient.selectedSession, workID: target.workID), parentTaskID: target.parentTaskId)
            showNewSessionCreation = true
            taskCreationTarget = nil
        }
        .sheet(item: $taskPendingEdit) { task in
            CorptieTaskEditView(task: task) {}
        }
        .sheet(item: $taskStartupRecoveryTarget) { task in
            ConversationTaskStartupRecovery(taskId: task.id, api: {
                let preferred = backendClient.sessions.first { $0.workId == task.workId && $0.sessionKind == .workChat }
                    ?? backendClient.sessions.first { $0.workId == task.workId && $0.taskId == (task.parentTaskId ?? task.id) }
                guard let source = CorptieTaskSessionSourcePolicy.resolve(workId: task.workId,
                    preferred: preferred, sessions: backendClient.sessions),
                      let sourceId = CorptieTaskSessionSourcePolicy.sourceSessionId(for: source) else {
                    throw ClientConnectionError.invalidResponse
                }
                return ClientTaskStartupAPI(transport: try BackendTransport(endpoint: BackendEndpoint(CorptieAppEnvironment.backendBaseURL)),
                    route: .desktop, sourceSessionId: sourceId)
            }, openSession: { sessionId in
                router.pendingSessionId = sessionId
            }, openParent: { parentId in
                if let parent = entityClient.tasks.first(where: { $0.id == parentId }) {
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
        .sheet(item: $taskDeletionPresentation) { task in
            TaskDeletionInspectionView(task: task, client: entityClient, onCancel: { taskDeletionPresentation = nil }) { plan in
                CorptieTaskDeletionConfirmationView(
                    task: task,
                    plan: plan,
                    onCancel: { taskDeletionPresentation = nil },
                    onMergeFirst: {
                        taskDeletionPresentation = nil
                        taskDeletionError = L10nFormat(
                            plan.parentTaskId == nil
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
        .alert(L10n("删除 Work"), isPresented: Binding(
            get: { workPendingDeletion != nil },
            set: { if !$0 { workPendingDeletion = nil } }
        )) {
            Button(L10n("删除"), role: .destructive) {
                guard let work = workPendingDeletion else { return }
                workPendingDeletion = nil
                Task { await deleteWork(work) }
            }
            Button(L10n("取消"), role: .cancel) { workPendingDeletion = nil }
        } message: {
            Text(L10nFormat(
                "Delete “%@”? All of its CorptieTasks will be deleted. This action cannot be undone.",
                workPendingDeletion?.name ?? ""
            ))
        }
        .alert(L10n("操作失败"), isPresented: Binding(
            get: {
                workDeletionError != nil || taskDeletionError != nil || taskRestartError != nil || taskArchiveError != nil
            },
            set: {
                if !$0 {
                    workDeletionError = nil
                    taskDeletionError = nil
                    taskArchiveError = nil
                    taskRestartError = nil
                }
            }
        )) {
            Button(L10n("OK"), role: .cancel) {
                workDeletionError = nil
                taskDeletionError = nil
                taskRestartError = nil
                taskArchiveError = nil
            }
        } message: {
            Text(
                workDeletionError
                    ?? taskDeletionError
                    ?? taskRestartError
                    ?? taskArchiveError
                    ?? ""
            )
        }
    }


    var consoleNavigationContent: some View {
        VStack(spacing: 0) {
            // Keep one search field mounted as the query gains/loses results.
            // Replacing the field here would lose focus and marked input.
            if isSearching {
                sessionSearchBar.padding(.horizontal, 16).padding(.bottom, 8)
            }
            if isSearching, !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                UnifiedSearchResultsView(query: searchText, currentWorkID: selectedWorkId,
                                         submitRevision: searchSubmitRevision, open: openSearchHit)
                    .frame(maxHeight: .infinity)
            } else {
                normalConsoleNavigationContent
            }
            ConflictDecisionInboxView()
        }
        .safeAreaInset(edge: .top, spacing: 0) { consoleSidebarHeader }

    }

    var normalConsoleNavigationContent: some View {
        HStack(spacing: 0) {
            if navigationMode == .workOutline {
                unifiedWorkOutlineSidebar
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

    /// Keep the first row aligned across panes; the sidebar alone grows for Create.
    private var consoleSidebarHeader: some View {
        VStack(spacing: MainWindowPageLayoutMetrics.sidebarHeaderRowSpacing) {
            HStack(spacing: 4) {
                Spacer(minLength: 8)
                searchToggleButton
                    .consoleHoverFeedback()
                Menu {
                    outlineSortMenu
                    navigationModeToggle
                    taskArchiveToggle
                } label: {
                    Image(systemName: "ellipsis").frame(width: 28, height: 28)
                }
                .menuStyle(.borderlessButton).menuIndicator(.hidden)
                .consoleHoverFeedback()
                .fixedSize().help(L10n("更多选项"))
                WorkColumnCollapseButton()
                    .frame(width: 28, height: 28)
                    .consoleHoverFeedback()
            }
            .frame(height: MainWindowPageLayoutMetrics.headerPrimaryRowHeight)
            .padding(.horizontal, 16)
            outlineCreationMenu
                .padding(.leading, 13)
                .padding(.trailing, 16)
        }
        .platformWorkOutlineToolbarDensity(.titlebar)
        .padding(.bottom, MainWindowPageLayoutMetrics.sidebarHeaderBottomInset)
    }

    var navigationMode: ConsoleNavigationMode {
        ConsoleNavigationMode.resolved(navigationModeRawValue)
    }

    var outlineSort: WorkOutlineSort {
        WorkOutlineSort(rawValue: outlineSortRaw) ?? .standard
    }

    var outlineSortMenu: some View {
        Picker("排序方式", selection: Binding(get: { outlineSortRaw }, set: { outlineSortRaw = $0 })) {
            ForEach(WorkOutlineSort.allCases, id: \.rawValue) { mode in
                Text(mode.title).tag(mode.rawValue)
            }
        }
        .accessibilityLabel("排序方式").accessibilityValue(outlineSort.title)
        .accessibilityIdentifier("work-outline-sort")
        .help("排序方式")
    }

    var navigationModeToggle: some View {
        Menu("视图") {
            navigationModeOption(.workOutline, title: "分组")
            navigationModeOption(.sessionList, title: "列表")
            navigationModeOption(.taskCards, title: "卡片 · 实验")
        }
        .accessibilityLabel("视图")
        .accessibilityValue(navigationMode.accessibilityValue)
        .accessibilityIdentifier("work-outline-view")
        .help(navigationModeTitle)
    }

    private var navigationModeTitle: String {
        switch navigationMode {
        case .workOutline: "分组"
        case .sessionList: "列表"
        case .taskCards: "卡片 · 实验"
        }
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
            ConsoleCardWorkspace(isActive: navigationMode == .taskCards, works: entityClient.works, tasks: entityClient.tasks,
                // The clipped, hit-test-disabled card column must not rebuild
                // the full session projection on every window geometry frame.
                sessions: navigationMode == .taskCards ? sessionIndexStore.rows.map(\.session) : [],
                selectedTaskID: selectedTaskId,
                selectedSessionID: selectionController.presentationSessionID, query: searchText,
                sortMode: outlineSort, showsArchive: isShowingWorkerArchive,
                attentionCount: $cardAttentionCount,
                openChat: openSessionFromUserSelection, createChat: { showNewSessionCreation = true },
                openTask: { task, session in
                    openTask(task, session: session)
                    if session == nil, let id = task.currentSessionId {
                        Task { @MainActor in
                            var hydrated = await AppStateSyncController.shared.hydrateSession(id)
                            if hydrated == nil { hydrated = await backendClient.loadArchivedSession(id: id) }
                            guard selectedTaskId == task.id, let hydrated else { return }
                            // A delayed history load may open the explicitly
                            // selected Task, but must not steal a newer focus.
                            openSessionFromUserSelection(hydrated)
                        }
                    }
                }, clearSelection: {
                    cardSelectionExplicitlyCleared = true
                    pendingSelectionTask?.cancel()
                    pendingSelectionTask = nil
                    selectedTaskId = nil
                    backendClient.closeDetail()
                }, discuss: { work in
                    if let session = workChatSession(for: work.id) { openWorkChat(for: work, session: session) }
                }, createTask: { presentTaskCreation(for: $0.id) },
                taskMenu: { task in taskContextMenuContent(for: task, session: workerSession(for: task)) })
        }
        .sheet(isPresented: Binding(
            get: { navigationMode == .taskCards && showNewSessionCreation },
            set: { if navigationMode == .taskCards { showNewSessionCreation = $0 } }
        )) { NewSessionCreationSheet(fixedKind: .assistantChat) }
    }





    func restoreConsoleSpaceIfNeeded() {
        guard !showNewSessionCreation, sidebarState.isSelected, router.pendingSessionId == nil else { return }
        if let session = backendClient.selectedSession {
            synchronizeConsoleSelection(with: session)
            return
        }
        if let selectedWorkId,
           entityClient.works.contains(where: { $0.id == selectedWorkId }) {
            return
        }
        guard selectionController.selectedSessionID == nil else { return }
        restoreInitialSessionIfAvailable(backendClient.sessions)
        guard selectionController.selectedSessionID == nil else { return }
        selectedWorkId = entityClient.works.first?.id
        selectedCategory = selectedWorkId == nil ? .assistant : .worker
        selectDefaultContentForCurrentSpace()
    }

    private func restoreInitialSessionIfAvailable(_ sessions: [TaskSession]) {
        guard !showNewSessionCreation, !didResolveInitialSession, !sessions.isEmpty else { return }
        didResolveInitialSession = true
        guard router.pendingSessionId == nil, selectionController.selectedSessionID == nil else { return }
        // Restore the existing recent-selection history before any default or
        // development preview. Explicit navigation/current selection still wins.
        if let restoredID = SessionSelectionRecoveryPolicy.restoring(
            recentSessionIDs: Self.restoredRecentSessionIds(), sessions: sessions),
           let session = sessions.first(where: { $0.id == restoredID }) {
            selectSessionAfterHighlight(session)
            return
        }
        guard let previewID = ProcessInfo.processInfo.environment["CORPTIE_DEVELOPMENT_PREVIEW_SESSION_ID"],
              let session = sessions.first(where: { $0.id == previewID }) else { return }
        selectSessionAfterHighlight(session)
    }

    func selectAssistantSpace() {
        selectedWorkId = nil
        selectedTaskId = nil
        selectedCategory = .assistant
        selectDefaultContentForCurrentSpace()
    }

    func selectWorkSpace(_ workId: String) {
        guard selectedWorkId != workId else { return }
        selectedWorkId = workId
        selectedTaskId = nil
        selectedCategory = .worker
        selectDefaultContentForCurrentSpace()
    }

    func workChatSession(for workId: String) -> TaskSession? {
        sessionIndexStore.taskSessionLookup.workChat(for: workId)
    }

    func openWorkChat(for work: Work, session: TaskSession) {
        selectedWorkId = work.id
        selectedTaskId = nil
        selectedCategory = .work
        openSessionFromUserSelection(session)
    }

    func selectDefaultContentForCurrentSpace() {
        if selectedWorkId == nil {
            if let session = assistantSessionRows.first?.session {
                selectSessionAfterHighlight(session)
            } else {
                backendClient.closeDetail()
            }
            return
        }
        if let task = visibleWorkTasks.first {
            selectedTaskId = task.id
            if let session = workerSession(for: task) {
                selectSessionAfterHighlight(session)
            } else {
                backendClient.closeDetail()
            }
        } else if let session = workChatRows.first?.session {
            selectedCategory = .work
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
        // Keep an unresolved selected identity while its data is hydrating.
        guard selectionController.selectedSessionID == nil else { return }
        restoreInitialSessionIfAvailable(backendClient.sessions)
        guard selectionController.selectedSessionID == nil else { return }
        // A Task without a Session is still an explicit, valid user selection.
        // Keep it authoritative across session-index refreshes instead of
        // treating the empty detail selection as a reason to jump to the
        // first Task in the Work. Once its Session appears, connect it here.
        if let selectedTask, selectedTask.workId == selectedWorkId {
            if ConsoleTaskSelectionPolicy.isValidSelection(
                task: selectedTask,
                selectedWorkID: selectedWorkId
            ), let session = workerSession(for: selectedTask) {
                if backendClient.selectedSession?.id != session.id {
                    selectSessionAfterHighlight(session)
                }
            }
            return
        }
        guard ConsoleSelectionRefreshPolicy.permitsAutomaticDefaultSelection(
            selectedTaskID: selectedTaskId,
            selectedSessionID: selectionController.selectedSessionID,
            explicitlyCleared: navigationMode == .taskCards && cardSelectionExplicitlyCleared
        ) else { return }
        selectDefaultContentForCurrentSpace()
    }

    func synchronizeConsoleSelection(with session: TaskSession) {
        commitNavigationSelection(session)
        isShowingWorkerArchive = selectedCategory == .worker && isArchivedWorkerSession(session)
    }

    func commitNavigationSelection(_ session: TaskSession) {
        navigationSelection.commit(category: SessionCategory(session: session),
            workID: session.resolvedSessionKind == .assistantChat ? nil : session.workId,
            taskID: session.resolvedSessionKind == .worker ? session.taskId : nil)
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
        let pendingTaskId = router.pendingTaskId
        if let session = sessionMatchingPendingSelection(pendingId, in: sessions) {
            pendingSelectionTask?.cancel()
            selectPendingRoute(session, requestedSessionId: pendingId, taskId: pendingTaskId)
            return
        }
        guard pendingSelectionTask == nil else { return }
        pendingSelectionTask = Task { @MainActor in
            defer { pendingSelectionTask = nil }
            var resolved = await AppStateSyncController.shared.hydrateSession(pendingId)
            if resolved == nil {
                // A global snapshot intentionally contains active Sessions
                // only. A deep link may explicitly target an archive, so fall
                // back to the Corptie-local archive endpoint on demand.
                resolved = await backendClient.loadArchivedSession(id: pendingId)
            }
            guard router.pendingSessionId == pendingId,
                  router.pendingTaskId == pendingTaskId else { return }
            if let session = resolved {
                selectPendingRoute(session, requestedSessionId: pendingId, taskId: pendingTaskId)
            } else {
                router.failSessionNavigation(pendingId)
            }
        }
    }

    func selectPendingRoute(
        _ session: TaskSession,
        requestedSessionId: String,
        taskId: String?
    ) {
        selectedCategory = SessionCategory(session: session)
        if selectedCategory == .worker {
            selectedWorkId = session.workId
            selectedTaskId = taskId ?? session.taskId
            isShowingWorkerArchive = isArchivedWorkerSession(session)
        } else {
            selectedWorkId = nil
            selectedTaskId = nil
        }
        backendClient.select(session: session, focusComposer: router.pendingSessionNavigationSource == .userSelection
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
            rows: index.rows,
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
        selectSessionAfterHighlight(session, focusComposer: true)
    }

    func selectSessionAfterHighlight(_ session: TaskSession, focusComposer: Bool = false) {
        SessionSwitchTrace.shared.ensureSelection(sessionID: session.id)
        let trace = SessionSwitchTrace.shared.start(.navigationSelection, sessionID: session.id)
        defer { SessionSwitchTrace.shared.finish(trace) }
        cardSelectionExplicitlyCleared = false
        pendingSelectionTask?.cancel()
        pendingSelectionTask = nil
        if Self.usesResidentPages, pagePresentation.settledSessionID == session.id,
           backendClient.sessionSelectionController.selectedSessionID == session.id {
            backendClient.select(session: session, focusComposer: focusComposer)
            return
        }
        if Self.usesPageGateProof || Self.usesResidentPages, pagePresentation.request(sessionID: session.id, title: session.title, activate: {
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

    var searchToggleButton: some View {
        Button {
            withAnimation(.easeInOut(duration: 0.15)) {
                isSearching = true
            }
            isSearchFieldFocused = true
        } label: {
            PlatformWorkOutlineToolbarGlyph(symbol: "magnifyingglass")
        }
        .platformWorkOutlineToolbarControl()
        .help(L10n("Search sessions"))
        .accessibilityLabel("搜索").accessibilityIdentifier("work-outline-search")
    }

    var sessionSearchBar: some View {
        HStack(spacing: 7) {
            Image(systemName: "magnifyingglass")
                .font(WorkbenchTypography.font(for: .navigationHeading))
                .foregroundStyle(.secondary)
            TextField(L10n("Search Work, Task and chat history"), text: $searchText)
                .textFieldStyle(.plain)
                .focused($isSearchFieldFocused)
                .onSubmit { searchSubmitRevision &+= 1 }
                .onKeyPress(.escape) { searchText = ""; isSearching = false; return .handled }
            Button {
                searchText = ""
                withAnimation(.easeInOut(duration: 0.15)) {
                    isSearching = false
                }
                isSearchFieldFocused = false
            } label: {
                Image(systemName: "xmark.circle.fill")
                    .font(WorkbenchTypography.font(for: .navigationHeading))
            }
            .buttonStyle(.plain)
            .foregroundStyle(.secondary)
        }
        .padding(.horizontal, 10)
        .frame(height: 30)
        .background {
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(Color(nsColor: .quaternaryLabelColor).opacity(0.4))
        }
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
                .buttonStyle(.plain)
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
            rows: sessionIndexStore.rows,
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

    var outlineCreationMenu: some View {
        Button {
            guard !showNewSessionCreation else { return }
            creationDraft.prepare(.resolve(session: backendClient.selectedSession, workID: selectedWorkId, chatSpace: selectedCategory == .assistant))
            showNewSessionCreation = true
            pendingSelectionTask?.cancel()
            pendingSelectionTask = nil
            pagePresentation.cancel()
            selectedTaskId = nil
            backendClient.closeDetail()
        } label: {
            HStack(spacing: 8) {
                Image(systemName: "square.and.pencil").font(.system(size: 13))
                Text(L10n("Create")).font(WorkbenchTypography.font(for: .navigation))
                Spacer(minLength: 0)
            }
            .foregroundStyle(.primary)
            .frame(maxWidth: .infinity, alignment: .leading)
            .frame(minHeight: MainWindowPageLayoutMetrics.sidebarCreationRowHeight)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(L10n("新建会话"))
        .accessibilityLabel(L10n("新建会话"))
        .accessibilityIdentifier("work-outline-create")
        .consoleHoverFeedback()

    }

    func presentTaskCreation(for workID: String?) {
        taskCreationTarget = TaskCreationTarget(workID: workID)
    }

    var taskArchiveToggle: some View {
        Button {
            setWorkerArchiveVisible(!isShowingWorkerArchive)
        } label: {
            Label(isShowingWorkerArchive ? L10n("返回活动 Task") : L10n("查看归档 Task"),
                  systemImage: isShowingWorkerArchive ? "archivebox.fill" : "archivebox")
        }
        .help(isShowingWorkerArchive ? L10n("返回活动 Task") : L10n("查看归档 Task"))
        .accessibilityLabel(isShowingWorkerArchive ? L10n("返回活动 Task") : L10n("查看归档 Task"))
        .accessibilityIdentifier("work-outline-archive")
    }

    var workerSessionFunctionBar: some View {
        HStack(spacing: 7) {
            Menu {
                ForEach(WorkerSessionGroupingMode.allCases) { mode in
                    Button {
                        workerGroupingModeRawValue = mode.rawValue
                    } label: {
                        if mode == workerGroupingMode {
                            Label(mode.title, systemImage: "checkmark")
                        } else {
                            Text(mode.title)
                        }
                    }
                }
            } label: {
                HStack(spacing: 7) {
                    Image(systemName: "rectangle.3.group")
                        .font(.system(size: 11, weight: .semibold))
                    Text(workerGroupingMode.title)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    Image(systemName: "chevron.up.chevron.down")
                        .font(.system(size: 8, weight: .bold))
                        .foregroundStyle(.secondary)
                }
                .foregroundStyle(.primary)
                .padding(.leading, 10)
                .padding(.trailing, 6)
                .frame(maxWidth: .infinity, minHeight: 32, alignment: .leading)
                .contentShape(Rectangle())
            }
            .menuStyle(.borderlessButton)
            .frame(maxWidth: .infinity)
            .help(L10n("Work Session Grouping"))

            Divider()
                .frame(height: 16)

            Button {
                setWorkerArchiveVisible(true)
            } label: {
                Image(systemName: "archivebox")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(.primary)
                    .frame(width: 32, height: 32)
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .help(L10n("View Archived Work Sessions"))
        }
        .font(.system(size: 11, weight: .semibold))
        .padding(.leading, 3)
        .padding(.trailing, 3)
        .frame(height: 38)
        .contentShape(Capsule())
        .modifier(SessionSidebarFunctionBarGlassModifier())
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
        .buttonStyle(.plain)
    }

    // MARK: - 会话分组

    var workerSessionScope: WorkerSessionScope {
        isShowingWorkerArchive ? .archived : .active
    }

    var workerGroupingMode: WorkerSessionGroupingMode {
        WorkerSessionGroupingMode(rawValue: workerGroupingModeRawValue) ?? .work
    }

    /// 一级分类依据 provider-neutral sessionKind；Worker 会话按 Work 分组。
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
                tasks: entityClient.tasks,
                works: entityClient.works,
                category: selectedCategory,
                workerScope: workerSessionScope,
                workerGroupingMode: workerGroupingMode
            )
        }
    }

    func setWorkerArchiveVisible(_ isVisible: Bool) {
        guard isShowingWorkerArchive != isVisible else { return }
        isShowingWorkerArchive = isVisible
        searchText = ""
        isSearching = false
        isSearchFieldFocused = false
        if isVisible {
            if archivedSessionIndexStore.rows.isEmpty {
                backendClient.closeDetail()
            } else {
                restoreSelection(for: .worker)
            }
            Task { await backendClient.refreshArchivedSessions(sessionKind: .worker) }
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

    // 按搜索词筛选当前 Tab 下的会话（匹配标题/摘要/Agent/工作目录）。
    var searchFilteredRows: [SessionRowModel] {
        filteredSessionRows(visibleSessionIndexStore.rows, query: searchText)
    }

    var visibleSessionIndexStore: SessionIndexStore {
        isShowingWorkerArchive ? archivedSessionIndexStore : sessionIndexStore
    }

    // MARK: - 中：对话（纸面卡片 + 常驻详情 side panel）

    @ViewBuilder var sessionConversation: some View {
        if showNewSessionCreation {
            if sidebarState.isSelected {
                UnifiedConversationCreateView(draft: creationDraft) { session, followup in
                    composerDraftRepository.draft(for: session.id).updateFromEditor(followup)
                    backendClient.acceptCreatedSession(session)
                    showNewSessionCreation = false
                    creationDraft = UnifiedCreationDraft()
                }
            } else {
                Color.clear
            }
        } else if Self.usesResidentPages {
            ResidentSessionPageSwitcher(presentation: pagePresentation,
                selectedSessionID: residentSelectedSessionID, isActive: sidebarState.isSelected,
                backend: backendClient, cache: presentationCache, drafts: composerDraftRepository,
                viewport: viewportController, detailPresentation: detailPresentation, layout: layoutState) {
                legacySessionConversation.environmentObject(router).environmentObject(sidebarState)
                    .environmentObject(backendClient).environmentObject(layoutState)
            }
        } else if Self.usesPageGateProof {
            SessionPageHostSwitcher(presentation: pagePresentation,
                selectedSessionID: backendClient.selectedSession?.id, isActive: sidebarState.isSelected) {
                legacySessionConversation
                    .environmentObject(router)
                    .environmentObject(sidebarState)
                    .environmentObject(backendClient)
                    .environmentObject(layoutState)
            }
        } else {
            legacySessionConversation
        }
    }

    private var residentSelectedSessionID: String? {
        guard let session = backendClient.selectedSession, session.hasValidProductClassification,
              SessionCategory(session: session) == selectedCategory,
              navigationMode == .taskCards || selectedCategory != .worker
                || isArchivedWorkerSession(session) == isShowingWorkerArchive else { return nil }
        return session.id
    }

    @ViewBuilder var legacySessionConversation: some View {
        if let session = backendClient.selectedSession,
           session.hasValidProductClassification,
           SessionCategory(session: session) == selectedCategory,
           navigationMode == .taskCards || selectedCategory != .worker
                || isArchivedWorkerSession(session) == isShowingWorkerArchive {
            AdaptiveConversationColumns(isVisible: $showsDetailColumn) {
                // All navigation modes share the full conversation surface.
                // Keep details present without replacing the editor or timeline.
                VStack(spacing: 6) {
                    SearchMessageNavigationBar(sessionID: session.id)
                    DetailView(
                    sessionId: session.id,
                    presentationCache: presentationCache,
                    composerDraftRepository: composerDraftRepository,
                    initialTimelinePosition: viewportController.position(for: session.id),
                    onTimelinePositionChange: { position in
                        viewportController.store(position, for: session.id)
                    },
                    showsHeader: false
                )
                .frame(minWidth: 0, maxWidth: .infinity, minHeight: 0, maxHeight: .infinity, alignment: .top)
                }
                .modifier(ConversationColumnSurface(.transcript))
            } detail: {
                Group {
                if Self.usesResidentDetailHosts {
                    SessionDetailHostSwitcher(session: session,
                        scope: ClientDetailBusinessScope(serverID: CorptieAppEnvironment.backendBaseURL.absoluteString,
                            ownerID: backendClient.detailBusinessOwnerID, principalID: "local-user", sessionID: session.id,
                            taskID: session.taskId, workID: session.workId),
                        repository: backendClient.detailBusinessRepository, presentation: detailPresentation,
                        revision: entityGroupingRevision, railWidth: ConversationDetailWidgetMetrics.railWidth,
                        isActive: sidebarState.isSelected)
                        .frame(width: ConversationDetailWidgetMetrics.railWidth, alignment: .top)
                } else {
                    SessionDetailPanel(session: session, railWidth: ConversationDetailWidgetMetrics.railWidth, detailPresentation: detailPresentation)
                        .frame(maxHeight: .infinity)
                }
                }
            } header: {
                // The header owns its own top inset; adding bottom padding here
                // would push the pinned 48pt accessory past its divider.
                DetailHeaderView(session: session,
                    historicalWorkspacePath: backendClient.selectedDetail?.cwd)
            }
            .padding(MainWindowPageLayoutMetrics.outerPadding)
            .environment(\.detailColumnVisibility, $showsDetailColumn)
        } else if let task = selectedTask {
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
                         : L10n("此 Task 的聊天会话尚未就绪。"))
                        .font(.system(size: 12))
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                        .frame(maxWidth: 360)
                    if task.currentSessionId == nil && task.archived != true
                        && task.deletionStatus == nil && task.lifecycleState == "todo" {
                        Button(L10n("准备聊天"), systemImage: "bubble.left") {
                            prepareTaskChat(task)
                        }
                        .disabled(pendingTaskChatIds.contains(task.id))
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .modifier(ConversationDetailCardSurface(enabled: navigationMode == .taskCards))

                SessionCorptieTaskDetailCard(taskId: task.id)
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
                    Text("合并冲突待处理")
                    Spacer(minLength: 4)
                    Text(inbox.pending.count, format: .number).monospacedDigit()
                    Image(systemName: "chevron.up").font(.caption2).accessibilityHidden(true)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text("合并冲突待处理（\(inbox.pending.count)）"))
            .popover(isPresented: $showing) {
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        ForEach(inbox.pending, id: \.id) { notice in
                            VStack(alignment: .leading, spacing: 6) {
                                Text(L10n(notice.title)).font(.headline)
                                Text(notice.body).fixedSize(horizontal: false, vertical: true)
                                Button("查看待处理消息") {
                                    showing = false
                                    AppDelegate.shared?.openProcessing(session: notice.sessionId, message: notice.messageId, title: notice.title, reason: notice.body, jobID: notice.jobId)
                                }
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
