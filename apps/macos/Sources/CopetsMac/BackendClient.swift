import AppKit
import Combine
import CorptieClientCore
import Foundation

extension NotificationCenter {
    func openConversation(sessionId: String, messageId: String?) {
        var info = ["sessionId": sessionId]
        info["messageId"] = messageId
        post(name: .openSessionConversation, object: nil, userInfo: info)
    }
}

extension Notification.Name {
    /// 请求在主悬浮窗（液态玻璃）打开某个 session 的对话，userInfo["sessionId"] 传 session id。
    /// 控制台 CorptieWorkerSession 详情「打开对话」用，桥接新版控制台与旧版 session 对话视图。
    static let openSessionConversation = Notification.Name("openSessionConversation")
    static let openSessionOverview = Notification.Name("openSessionOverview")
    static let showAgentOrb = Notification.Name("showAgentOrb")
    static let scrollSessionTimelineToTurn = Notification.Name("scrollSessionTimelineToTurn")
}

@MainActor
final class BackendClient: ObservableObject {
    static let shared = BackendClient()

    let appState: AppStateStore
    let detailBusinessRepository = ClientDetailBusinessRepository()
    let detailBusinessOwnerID = UUID().uuidString
    private let timelineDeltaProcessor = SessionTimelineDeltaProcessor()
    var sessions: [TaskSession] { appState.activeSessions }
    let sessionIndexStore = SessionIndexStore()
    let sessionRestartActivityController = SessionRestartActivityController()


    nonisolated static func reconciledActivityStatus(
        authoritativeStatus: TaskStatus,
        authoritativeActivityStatus: String?,
        fallbackActivityStatus: String?
    ) -> String? {
        switch authoritativeStatus {
        case .running, .blocked:
            return authoritativeActivityStatus ?? fallbackActivityStatus
        case .complete, .failed, .cancelled:
            return nil
        }
    }

    let sessionsDidChange = CurrentValueSubject<[TaskSession], Never>([])
    let sessionSelectionController = SessionSelectionController()
    let supplementaryDataController = SessionSupplementaryDataController()
    let sessionCommandController = SessionCommandController()
    let composerReasoningChanges = ComposerReasoningChanges()
    var archivedSessions: [TaskSession] { archivedSessionController.sessions }
    /// Selection has one owner: `SessionSelectionController.selectedSessionID`.
    /// Resolve the value from an authoritative collection instead of retaining
    /// a second mutable Session snapshot that can keep an obsolete status.
    var selectedSession: TaskSession? {
        guard let id = sessionSelectionController.presentationSessionID else { return nil }
        return appState.session(id) ?? archivedSessions.first(where: { $0.id == id })
    }
    @Published var selectedHistoricalDetail: SessionTimelineSnapshot?
    var selectedDetail: SessionTimelineSnapshot? {
        if viewingHistoricalThreadId != nil { return selectedHistoricalDetail }
        guard let sessionID = selectedSession?.id else { return nil }
        return SessionTimelineRepository.shared.detail(for: sessionID)
    }
    var selectedCanSendNow: Bool {
        if !isOnline || !storeReady { return false }
        if workspaceRecoveryStatus?.blocksSessionInput == true { return false }
        if let id = selectedSession?.id, bindingVerificationSessionIDs.contains(id) { return false }
        if viewingHistoricalThreadId != nil { return false }
        return selectedSession?.isReady ?? false
    }

    var selectedNotReadyReason: SessionNotReadyReason? {
        if let id = selectedSession?.id, bindingVerificationSessionIDs.contains(id) {
            return SessionNotReadyReason(
                code: "BINDING_RUNTIME_VERIFYING",
                message: L10n("The Provider Session binding is being verified."),
                retryable: true
            )
        }
        if viewingHistoricalThreadId != nil { return nil }
        return selectedSession?.notReadyReason
    }
    var selectedCanInterruptNow: Bool {
        if viewingHistoricalThreadId != nil { return false }
        return selectedSession?.executionTaskStatus == .running
            && selectedSession?.canInterruptNow == true
    }
    var selectedCurrentModel: String? {
        viewingHistoricalThreadId != nil
            ? nil
            : selectedSession?.external?.currentModel
    }
    var selectedCurrentReasoningLevel: String? {
        viewingHistoricalThreadId != nil
            ? nil
            : selectedSession?.external?.currentReasoningLevel
    }
    var selectedContentDirectory: String? {
        if viewingHistoricalThreadId != nil { return selectedHistoricalDetail?.cwd }
        return selectedSession?.external?.workspace?.path ?? selectedSession?.external?.cwd
    }
    // Sessions Tab 等轻量场景置 true：select 后不启动 usage/worktree 后台轮询，减少刷新。
    var suppressBackgroundPolling = false
    @Published var viewingHistoricalThreadId: String?
    @Published var isLoadingDetail = false
    @Published var selectedTimelineLoadError: String?
    @Published var bindingVerificationSessionIDs = Set<String>()
    private(set) var isSendingMessage: Bool {
        get { sessionCommandController.isSendingMessage }
        set { sessionCommandController.isSendingMessage = newValue }
    }
    var sendStatusMessage: String? {
        get { sessionCommandController.sendStatusMessage }
        set { sessionCommandController.sendStatusMessage = newValue }
    }
    @Published private(set) var isOnline = false
    @Published private(set) var storeReady = false
    @Published var lastError: String?
    var isCreatingTask: Bool { sessionCreationController.isCreatingTask }
    var settings: BackendSettings? { settingsController.settings }
    var isUpdatingSettings: Bool { settingsController.isUpdatingSettings }
    var dataRootMigration: DataRootMigrationOperation? { settingsController.dataRootMigration }
    var dataRootMigrationPresentationPhase: String? { settingsController.dataRootMigrationPresentationPhase }
    var isTestingChoiceParser: Bool { settingsController.isTestingChoiceParser }
    lazy var feishuStore = FeishuSettingsStore(
        baseURL: baseURL,
        currentError: { [weak self] in self?.lastError },
        publishError: { [weak self] in self?.lastError = $0 },
        decodeError: { Self.errorMessage(from: $0) }
    )
    lazy var modelCatalog = ProviderCatalogStore(
        baseURL: baseURL,
        publishError: { [weak self] in self?.lastError = $0 }
    )
    private(set) var isSwitchingModel: Bool { get { sessionCommandController.isSwitchingModel } set { sessionCommandController.isSwitchingModel = newValue } }
    private(set) var isSwitchingReasoning: Bool { get { sessionCommandController.isSwitchingReasoning } set { sessionCommandController.isSwitchingReasoning = newValue } }
    private(set) var connectionTransitionSessionIds: Set<String> { get { sessionCommandController.connectionTransitionSessionIds } set { sessionCommandController.connectionTransitionSessionIds = newValue } }
    private(set) var restartingSessionIds: Set<String> { get { sessionCommandController.restartingSessionIds } set { sessionCommandController.restartingSessionIds = newValue } }
    private(set) var restartActivityBySessionId: [String: SessionRestartActivity] {
        get { sessionRestartActivityController.activityBySessionID }
        set { sessionRestartActivityController.activityBySessionID = newValue }
    }
    var isLoadingArchivedSessions: Bool { archivedSessionController.isLoading }
    var isLoadingMoreArchivedSessions: Bool { archivedSessionController.isLoadingMore }
    var archivedSessionsHasMore: Bool { archivedSessionController.hasMore }
    var archivedSessionsLoadError: String? { archivedSessionController.loadError }
    private var archivedSessionsKind: SessionKind? { archivedSessionController.currentSessionKind }
    private(set) var selectedSessionUsage: SessionUsageResponse? {
        get { supplementaryDataController.selectedSessionUsage }
        set { supplementaryDataController.selectedSessionUsage = newValue }
    }
    var selectedContextReferences: [SessionContextReference] {
        get { supplementaryDataController.selectedContextReferences }
        set { supplementaryDataController.selectedContextReferences = newValue }
    }
    private(set) var isLoadingContextReferences: Bool {
        get { supplementaryDataController.isLoadingContextReferences }
        set { supplementaryDataController.isLoadingContextReferences = newValue }
    }
    var selectedRepositoryWorktreeStatus: RepositoryWorktreeStatusResponse? {
        get { supplementaryDataController.selectedRepositoryWorktreeStatus }
        set { supplementaryDataController.selectedRepositoryWorktreeStatus = newValue }
    }
    var selectedRepositoryIntegrationStatus: RepositoryIntegrationStatusResponse? {
        get { supplementaryDataController.selectedRepositoryIntegrationStatus }
        set { supplementaryDataController.selectedRepositoryIntegrationStatus = newValue }
    }
    var repositoryWorktreeLoadError: String? {
        get { supplementaryDataController.repositoryWorktreeLoadError }
        set { supplementaryDataController.repositoryWorktreeLoadError = newValue }
    }
    private(set) var repositoryWorktreeActionError: String? { get { sessionCommandController.repositoryWorktreeActionError } set { sessionCommandController.repositoryWorktreeActionError = newValue } }
    private(set) var isLoadingRepositoryWorktrees: Bool {
        get { supplementaryDataController.isLoadingRepositoryWorktrees }
        set { supplementaryDataController.isLoadingRepositoryWorktrees = newValue }
    }
    private(set) var repositoryWorktreeActionIds: Set<String> { get { sessionCommandController.repositoryWorktreeActionIds } set { sessionCommandController.repositoryWorktreeActionIds = newValue } }
    private(set) var isCleaningMergedRepositoryWorktrees: Bool { get { sessionCommandController.isCleaningMergedRepositoryWorktrees } set { sessionCommandController.isCleaningMergedRepositoryWorktrees = newValue } }
    private(set) var isIntegratingCompletedWorktrees: Bool { get { sessionCommandController.isIntegratingCompletedWorktrees } set { sessionCommandController.isIntegratingCompletedWorktrees = newValue } }
    private(set) var isCreatingIntegrationConflictCorptieTask: Bool { get { sessionCommandController.isCreatingIntegrationConflictCorptieTask } set { sessionCommandController.isCreatingIntegrationConflictCorptieTask = newValue } }
    var gitHubPushPreparation: GitHubPushPreparation? { gitHubPushController.preparation }
    var gitHubPushError: String? { gitHubPushController.error }
    var isPreparingGitHubPush: Bool { gitHubPushController.isPreparing }
    var isGeneratingGitHubCommitMessage: Bool { gitHubPushController.isGeneratingCommitMessage }
    var gitHubPushingSessionId: String? { gitHubPushController.pushingSessionID }
    var workspaceRecoveryStatus: WorkspaceRecoveryStatus? {
        get { supplementaryDataController.workspaceRecoveryStatus }
        set { supplementaryDataController.workspaceRecoveryStatus = newValue }
    }
    private(set) var isRecoveringWorkspace: Bool {
        get { sessionCommandController.isRecoveringWorkspace }
        set { sessionCommandController.isRecoveringWorkspace = newValue }
    }
    var worktreeCommitReviewPrompt: WorktreeCommitReviewPrompt? {
        repositoryWorkspaceCommandController.worktreeCommitReviewPrompt
    }
    var gitEffectReview: RepositoryWorkspaceCommandController.GitEffectReview? {
        repositoryWorkspaceCommandController.gitEffectReview
    }
    var unresolvedGitEffects: [ClientGitWorkspaceEffect] {
        repositoryWorkspaceCommandController.unresolvedGitEffects
    }
    var gitEffectReviewBusy: Bool { repositoryWorkspaceCommandController.gitEffectReviewBusy }
    var gitEffectReviewError: String? { repositoryWorkspaceCommandController.gitEffectReviewError }
    func loadUnresolvedGitEffects(sessionID: String, worktreeID: String) async {
        await repositoryWorkspaceCommandController.loadUnresolvedGitEffects(sessionID: sessionID, worktreeID: worktreeID)
    }
    func resolveGitEffect(effectID: String, decision: String) async {
        await repositoryWorkspaceCommandController.resolveGitEffect(effectID: effectID, decision: decision)
    }
    func closeGitEffectReview() {
        repositoryWorkspaceCommandController.closeGitEffectReview()
    }
    private(set) var isGeneratingWorktreeCommitMessage: Bool { get { sessionCommandController.isGeneratingWorktreeCommitMessage } set { sessionCommandController.isGeneratingWorktreeCommitMessage = newValue } }
    var selectedScheduledTasks: [ScheduledSessionTask] {
        get { supplementaryDataController.selectedScheduledTasks }
        set { supplementaryDataController.selectedScheduledTasks = newValue }
    }
    var automations: [ScheduledSessionTask] { scheduledTaskController.automations }
    var isLoadingAutomations: Bool { scheduledTaskController.isLoadingAutomations }
    var automationsError: String? { scheduledTaskController.automationsError }
    private(set) var isLoadingScheduledTasks: Bool {
        get { supplementaryDataController.isLoadingScheduledTasks }
        set { supplementaryDataController.isLoadingScheduledTasks = newValue }
    }
    private(set) var scheduledTaskMutationIds: Set<String> {
        get { sessionCommandController.scheduledTaskMutationIds }
        set { sessionCommandController.scheduledTaskMutationIds = newValue }
    }
    var scheduledTaskError: String? {
        get { sessionCommandController.scheduledTaskError }
        set { sessionCommandController.scheduledTaskError = newValue }
    }
    let sessionReplacements = PassthroughSubject<SessionReplacement, Never>()
    let collaborationFlowEvents = PassthroughSubject<TaskCollaborationFlowEvent, Never>()
    let automationTerminalEvents = PassthroughSubject<AutomationTerminalNotificationEvent, Never>()

    let baseURL = CorptieAppEnvironment.backendBaseURL
    lazy var settingsController = BackendSettingsController(
        baseURL: baseURL,
        backendIsOnline: { [weak self] in self?.isOnline ?? false },
        currentError: { [weak self] in self?.lastError },
        reportError: { [weak self] in self?.lastError = $0 },
        onBackendReconnected: { [weak self] in self?.startEventStream() },
        errorMessage: { Self.errorMessage(from: $0) }
    )
    lazy var archivedSessionController = ArchivedSessionController(
        baseURL: baseURL, urlSession: .shared, selection: sessionSelectionController,
        currentError: { [weak self] in self?.lastError },
        reportError: { [weak self] in self?.lastError = $0 }
    )
    lazy var sessionCreationController = SessionCreationController(
        baseURL: baseURL,
        currentSettings: { [weak self] in self?.settings },
        workspacePath: { [weak self] in self?.defaultWorkspacePath ?? "" },
        providerDisplayName: { [weak self] providerID in
            self?.modelCatalog.agentProviders.first(where: { $0.id == providerID })?.displayName
        },
        onCreatedSession: { [weak self] session, selectImmediately in
            self?.acceptCreatedSession(session, selectImmediately: selectImmediately)
        },
        currentError: { [weak self] in self?.lastError },
        reportError: { [weak self] in self?.lastError = $0 },
        currentStatus: { [weak self] in self?.sendStatusMessage },
        reportStatus: { [weak self] in self?.sendStatusMessage = $0 }
    )
    private lazy var timelineReadAPI = SessionTimelineReadAPI(
        baseURL: baseURL, urlSession: .shared,
        timelineDeltaProcessor: timelineDeltaProcessor,
        errorMessage: { Self.errorMessage(from: $0) }
    )
    lazy var messageController = SessionMessageController(
        baseURL: baseURL, commands: sessionCommandController,
        timelineLocalOverlay: timelineLocalOverlay,
        currentSession: { [weak self] in self?.selectedSession },
        currentDetail: { [weak self] in self?.selectedDetail },
        activeSessions: { [weak self] in self?.sessions ?? [] },
        cachedDetail: { [weak self] in self?.cachedDetail(for: $0) },
        storeDetail: { [weak self] detail, sessionID in
            self?.storeCachedDetail(detail, for: sessionID, timelineRevision: SessionTimelineRepository.shared.timelineRevision(for: sessionID))
        },
        publishReplacement: { [weak self] in self?.publishSessionReplacement($0) },
        selectSession: { [weak self] in self?.select(session: $0) },
        loadWorkspaceRecoveryStatus: { [weak self] session in
            if let self { await self.loadWorkspaceRecoveryStatus(for: session) }
        },
        currentError: { [weak self] in self?.lastError },
        reportError: { [weak self] in self?.lastError = $0 }
    )
    lazy var collaborationConfirmationController = CollaborationConfirmationController(
        baseURL: baseURL, commands: sessionCommandController,
        activeSessions: { [weak self] in self?.sessions ?? [] },
        cachedDetail: { [weak self] in self?.cachedDetail(for: $0) },
        storeDetail: { [weak self] detail, sessionID, timelineRevision in
            self?.storeLocalCollaborationDetail(detail, for: sessionID, timelineRevision: timelineRevision)
        },
        loadMessages: { [weak self] session in
            if let self { await self.loadSessionMessages(session) }
        },
        reportError: { [weak self] in self?.lastError = $0 }
    )
    lazy var sessionChoiceController = SessionChoiceController(
        baseURL: baseURL, commands: sessionCommandController,
        selectedSession: { [weak self] in self?.selectedSession },
        activeSessions: { [weak self] in self?.sessions ?? [] },
        cachedDetail: { [weak self] in self?.cachedDetail(for: $0) },
        fetchDetail: { [weak self] session in
            if let self { _ = await self.fetchDetail(for: session, reportsErrors: false) }
        },
        sendText: { [weak self] text, session, reloadDetail in
            self?.sendText(text, images: [], to: session, reloadDetail: reloadDetail,
                           isChoiceSelection: true, onSuccess: {})
        },
        markChoiceHandled: { [weak self] choiceID, optionID in
            self?.markChoiceHandled(choiceId: choiceID, selectedOptionId: optionID)
        },
        reportError: { [weak self] in self?.lastError = $0 },
        errorMessage: { Self.errorMessage(from: $0) }
    )
    private lazy var sessionLifecycleController = SessionLifecycleController(
        baseURL: baseURL, commands: sessionCommandController,
        restartActivity: sessionRestartActivityController,
        acceptRoute: { [weak self] in self?.acceptCommittedSessionRoute($0) },
        errorMessage: { Self.errorMessage(from: $0) },
        currentError: { [weak self] in self?.lastError },
        reportError: { [weak self] in self?.lastError = $0 }
    )
    private lazy var sessionOrganizationController = SessionOrganizationController(
        baseURL: baseURL, sessionIndexStore: sessionIndexStore,
        activeSessions: { [weak self] in self?.sessions ?? [] },
        currentSession: { [weak self] in self?.selectedSession },
        closeDetail: { [weak self] in self?.closeDetail() },
        archivedSessionKind: { [weak self] in self?.archivedSessionsKind },
        refreshArchivedSessions: { [weak self] kind in
            if let self { await self.refreshArchivedSessions(sessionKind: kind) }
        },
        currentError: { [weak self] in self?.lastError },
        reportError: { [weak self] in self?.lastError = $0 },
        errorMessage: { Self.errorMessage(from: $0) }
    )
    private lazy var sessionConfigurationController = SessionConfigurationController(
        transport: CorptieAppEnvironment.backendTransport, commands: sessionCommandController,
        appState: appState, modelCatalog: modelCatalog,
        currentSession: { [weak self] in self?.selectedSession },
        currentModel: { [weak self] in self?.selectedCurrentModel },
        currentError: { [weak self] in self?.lastError },
        reportError: { [weak self] in self?.lastError = $0 }
    )
    lazy var timelineHistoryController = SessionTimelineHistoryController(
        baseURL: baseURL, selection: sessionSelectionController,
        sessionForID: { [weak self] id in
            self?.sessions.first(where: { $0.id == id })
                ?? self?.archivedSessions.first(where: { $0.id == id })
        },
        detailForSession: { [weak self] id in self?.cachedDetail(for: id) },
        publishSessionDetail: { [weak self] detail, id, revision in
            // The history controller merges with the live detail after its await.
            // Publish in the same MainActor turn, including during a mouse gesture.
            self?.storeCachedDetail(detail, for: id, timelineRevision: revision)
        },
        requestEarlierHistoryPage: { url in
            try await BackendClient.requestEarlierHistoryPage(at: url)
        }
    )
    lazy var sessionForkAPI = SessionForkAPI(sdk: ClientSessionForkAPI(transport: CorptieAppEnvironment.backendTransport, route: .desktop))
    private lazy var workspaceActionAPI = RepositoryWorkspaceActionAPI(
        baseURL: baseURL, urlSession: .shared,
        errorMessage: { Self.errorMessage(from: $0) }
    )
    private(set) lazy var scheduledTaskController = ScheduledTaskController(
        api: ScheduledTaskAPI(baseURL: baseURL, urlSession: .shared),
        selection: sessionSelectionController,
        supplementary: supplementaryDataController,
        commands: sessionCommandController,
        selectedSession: { [weak self] in self?.selectedSession }
    )
    private lazy var contextReferenceController = SessionContextReferenceController(
        api: SessionContextReferenceAPI(
            baseURL: baseURL, urlSession: .shared,
            validateResponse: { response, data in try Self.requireSuccess(response, data: data) }
        ),
        state: supplementaryDataController,
        selectedSession: { [weak self] in self?.selectedSession },
        reportError: { [weak self] in self?.lastError = $0 }
    )
    var defaultWorkspacePath: String {
        FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("corptie", isDirectory: true).path
    }
    private lazy var eventStream = BackendEventStream(baseURL: baseURL)
    private lazy var eventRouter = BackendEventRouter(ports: .init(
        channelMessage: { [weak self] envelope in
            self?.collaborationFlowEvents.send(envelope.payload.message)
        },
        loadSettings: { [weak self] in
            if let self { await self.loadSettings() }
        },
        syncNewSessionDefaults: { [weak self] in
            if let self { await self.syncNewSessionDefaultsFromPreferences(force: true) }
        },
        loadProviders: { [weak self] in
            if let self { await self.loadProviders() }
        },
        loadAutomations: { [weak self] in
            if let self { await self.loadAutomations() }
        },
        selectedSession: { [weak self] in self?.selectedSession },
        loadScheduledTasks: { [weak self] session in
            if let self { await self.scheduledTaskController.refreshVisibleDetail(for: session) }
        },
        repositoryStatus: { [weak self] data in
            self?.scheduleSelectedRepositoryStatusEventRefresh(data: data)
        },
        terminalAutomation: { [weak self] event in
            self?.automationTerminalEvents.send(event)
        },
        automationRefresh: { [weak self] sessionID in
            self?.scheduleAutomationEventRefresh(eventSessionId: sessionID)
        },
        workspaceSwitched: { [weak self] session in
            guard let self else { return }
            self.acceptCommittedSessionRoute(session)
            if self.restartActivityBySessionId[session.id] != nil {
                self.completeRestartActivity(for: session.id)
            }
        },
        workspaceSwitchFailed: { [weak self] sessionID in
            guard let self, self.restartActivityBySessionId[sessionID] != nil else { return }
            self.failRestartActivity(for: sessionID)
        },
        usageEvent: { [weak self] data in self?.applyLiveUsageEvent(data) },
        inventoryEvent: { [weak self] data in self?.applyWorkspaceInventoryEvent(data) },
        timelineChanged: { [weak self] id in self?.preloadTimelineChanged(id) },
        sessionCleared: { [weak self] replacement in
            guard let self else { return }
            let wasSelected = self.selectedSession?.id == replacement.previousSessionId
            self.publishSessionReplacement(replacement)
            if wasSelected {
                self.select(session: self.sessions.first(where: { $0.id == replacement.session.id })
                    ?? replacement.session)
            }
        }
    ))
    private var performanceFixtureStreamTask: Task<Void, Never>?
    private let timelineLocalOverlay = SessionTimelineLocalOverlay()
    private var sessionEventStreamConnected = false
    private var hasConnectedSessionEventStream = false
    lazy var usageController = SessionUsageController(
        client: SessionUsageClient(baseURL: baseURL),
        state: supplementaryDataController,
        selectedSessionID: { [weak self] in self?.selectedSession?.id }
    )
    lazy var workspaceStatusController = RepositoryWorkspaceStatusController(
        baseURL: baseURL, state: supplementaryDataController,
        selectedSession: { [weak self] in self?.selectedSession },
        repositoryID: { [weak self] in self?.repositoryId(for: $0) },
        suppressBackgroundPolling: { [weak self] in self?.suppressBackgroundPolling ?? true },
        errorMessage: { Self.errorMessage(from: $0) }
    )
    lazy var repositoryWorkspaceCommandController = RepositoryWorkspaceCommandController(
        baseURL: baseURL, workspaceActionAPI: workspaceActionAPI,
        workspaceStatusController: workspaceStatusController,
        supplementary: supplementaryDataController, commands: sessionCommandController,
        currentSession: { [weak self] in self?.selectedSession },
        repositoryID: { [weak self] in self?.repositoryId(for: $0) },
        onCreatedSession: { [weak self] in
            self?.acceptCreatedSession($0, selectImmediately: true)
        },
        closeDetail: { [weak self] in self?.closeDetail() },
        currentError: { [weak self] in self?.lastError },
        reportError: { [weak self] in self?.lastError = $0 },
        errorMessage: { Self.errorMessage(from: $0) }
    )
    lazy var gitHubPushController = GitHubPushController(
        baseURL: baseURL,
        selectedSession: { [weak self] in self?.selectedSession },
        reportError: { [weak self] in self?.lastError = $0 },
        reportStatus: { [weak self] in self?.sendStatusMessage = $0 },
        refreshStatus: { [weak self] session in
            await self?.loadRepositoryWorktreeStatus(for: session)
        },
        errorMessage: { Self.errorMessage(from: $0) }
    )

    var isPushingGitHub: Bool {
        gitHubPushingSessionId != nil
    }

    var isSelectedSessionPushingGitHub: Bool {
        gitHubPushingSessionId == selectedSession?.id
    }
    private var appStateCancellable: AnyCancellable?
    private var reachabilityCancellable: AnyCancellable?
    private var lastProjectedSessions: [TaskSession]?
    private var lastProjectedSessionsCommit: UInt64 = 0
    private var residentActiveSessionIDs: Set<String>?
    private var residentSelectedSessionID: String?
    private(set) var residentCachePruneCount = 0

    init(appState: AppStateStore = .shared) {
        self.appState = appState
        // Only Session commits can change this projection. Subscribing to
        // `$state` used to re-walk and deep-compare the entire active Session
        // array on every entity update — including unrelated Task/Agent frames
        // — which competed with window dragging for the main thread.
        appStateCancellable = appState.$commitToken
            .map(\.sessions)
            .removeDuplicates()
            .receive(on: DispatchQueue.main)
            .sink { [weak self] _ in self?.projectSessionsFromAppState() }
        // `isOnline` is authoritative connection state derived from the sync
        // engine's transport outcome, not from a side effect of state emission.
        // A successful snapshot/change-set sets `isReachable`; a failed request
        // or dropped stream clears it. Reacting here guarantees the console and
        // floating panel refresh whenever the server actually becomes reachable
        // (or drops), regardless of whether session content changed.
        // `AppStateStore` is @MainActor, so `$isReachable` already emits on the
        // main actor; no re-dispatch is needed, and a synchronous sink keeps the
        // console/footer refresh on the same run-loop turn as the transition.
        reachabilityCancellable = appState.$isReachable
            .sink { [weak self] reachable in self?.applyConnectionState(reachable: reachable) }
    }

    func start() {
        eventStream.stop()
        performanceFixtureStreamTask?.cancel()
        let chatFeatures = ChatTimelineFeatureFlags.current
        if chatFeatures.fixtureMode == .standard {
            installPerformanceFixture(replaysStreamingUpdates: chatFeatures.replaysStreamingUpdates)
            return
        }
        Task {
            await recoverPendingDataRootMigrationIfNeeded()
            await loadSettings()
            await syncNewSessionDefaultsFromPreferences()
            await loadProviders()
            // Startup requests race the production launch agent. If the
            // canonical Session stream is already connected, an earlier
            // transport error is stale and must not remain in the UI.
            reconcileConnectedPresentation()
        }
        startEventStream()
        AppStateSyncController.shared.start()
    }

    func stop() {
        eventStream.stop()
        eventRouter.stop()
        AppStateSyncController.shared.stop()
        performanceFixtureStreamTask?.cancel()
        performanceFixtureStreamTask = nil
        usageController.stopRefreshing()
        workspaceStatusController.stopRefreshing()
        scheduledTaskController.cancelEventRefresh()
        pendingVisibleTimelineCheck?.cancel()
        pendingVisibleTimelineCheck = nil
    }

    func reportNavigationError(sessionId: String) {
        lastError = L10nFormat("Session %@ could not be loaded.", sessionId)
    }

    private func startEventStream() {
        eventStream.start(
            connected: { [weak self] in
                guard let self else { return }
                self.markBackendConnectedFromSessionStream()
                if let health: BackendHealthSnapshot = try? await FirstRunSetupAPI.request(.health) {
                    self.updateStoreReadiness(health)
                }
                if self.hasConnectedSessionEventStream {
                    NotificationCenter.default.post(name: .messageMemorySourcesNeedRefresh, object: nil)
                }
                self.hasConnectedSessionEventStream = true
                Self.quickMessageCache.connectionRecovered()
                OperationNotificationManager.shared.recoverJobs()
                if self.appState.isReachable {
                    if let selectedSession = self.selectedSession {
                        async let automationLoad: Void = self.loadAutomations()
                        async let scheduledTaskLoad: Void = self.scheduledTaskController.refreshVisibleDetail(for: selectedSession)
                        _ = await (automationLoad, scheduledTaskLoad)
                    } else {
                        await self.loadAutomations()
                    }
                }
            },
            disconnected: { [weak self] in
                self?.markBackendSessionStreamDisconnected()
            },
            receive: { [weak self] name, data in
                if name == "BackendStoreReady" { self?.storeReady = true }
                if name == "BackendStartupRecoveryFailed" { self?.storeReady = false }
                await self?.handleGlobalEvent(name, data: data)
            }
        )
    }

    private func reconcileConnectedPresentation() {
        guard isOnline, lastError != nil else { return }
        lastError = nil
    }

    /// The UI connection light represents the fixed-cost Backend transport.
    /// Store reachability is additive: it enables data surfaces, but a 503
    /// while SQLite is still initializing must not turn an established SSE
    /// connection back into "server disconnected".
    private func applyConnectionState(reachable: Bool) {
        let online = reachable || sessionEventStreamConnected
        if isOnline != online { isOnline = online }
        if isOnline {
            if lastError != nil { lastError = nil }
        } else {
            if let syncError = appState.syncError, lastError != syncError {
                lastError = syncError
            }
        }
    }

    /// The canonical Session SSE stream (`/events`) established a connection.
    /// Reconcile any stale transport error from startup requests that raced the
    /// production launch agent. Store-backed features remain gated by their own
    /// readiness/state even while the transport is connected.
    func markBackendConnectedFromSessionStream() {
        sessionEventStreamConnected = true
        isOnline = true
        if lastError != nil { lastError = nil }
    }

    func updateStoreReadiness(_ health: BackendHealthSnapshot) {
        let ready = health.storeReady ?? health.stateReadable
        if storeReady != ready { storeReady = ready }
    }

    private func markBackendSessionStreamDisconnected() {
        sessionEventStreamConnected = false
        storeReady = false
        applyConnectionState(reachable: appState.isReachable)
    }

    func dismissRepositoryWorktreeActionError() {
        repositoryWorkspaceCommandController.dismissRepositoryWorktreeActionError()
    }

    func recordRepositoryWorktreeActionError(_ message: String) {
        repositoryWorkspaceCommandController.recordRepositoryWorktreeActionError(message)
    }

    nonisolated static func applyingSessionCollectionPatch(
        _ patch: SessionCollectionPatchEnvelope,
        to current: [TaskSession]
    ) -> [TaskSession]? {
        var byID = Dictionary(uniqueKeysWithValues: current.map { ($0.id, $0) })
        patch.removedIds.forEach { byID[$0] = nil }
        patch.inserted.forEach { byID[$0.session.id] = $0.session }
        patch.updated.forEach { byID[$0.sessionId] = $0.session }
        if let orderedIDs = patch.orderedIds {
            guard Set(orderedIDs) == Set(byID.keys) else { return nil }
            return orderedIDs.compactMap { byID[$0] }
        }
        let currentIDs = current.map(\.id).filter { byID[$0] != nil }
        let newInsertions = patch.inserted.sorted { $0.index < $1.index }
        var ids = currentIDs
        for insertion in newInsertions where !ids.contains(insertion.session.id) {
            ids.insert(insertion.session.id, at: min(max(0, insertion.index), ids.count))
        }
        guard Set(ids) == Set(byID.keys) else { return nil }
        return ids.compactMap { byID[$0] }
    }

    private func handleGlobalEvent(_ eventName: String, data: String) async {
        // Task deletion and deletion from another device bypass this Mac's
        // DELETE request. Only the explicit server event retires local drafts.
        if eventName == "SessionDeleted",
           let event = try? JSONDecoder().decode(SessionTransitionEventEnvelope.self, from: Data(data.utf8)),
           let id = event.payload.sessionId, !id.isEmpty {
            await sessionOrganizationController.removeLocalSession(id)
            return
        }
        if eventName == "SessionQuickMessagesChanged", let bytes = data.data(using: .utf8),
           let change = try? ClientQuickMessageInvalidation.decodeEnvelope(bytes) {
            if change.commonChanged == true { Self.quickMessageCache.commonChanged(host: baseURL.absoluteString) }
            Self.quickMessageCache.invalidate(host: baseURL.absoluteString,
                workerSessionID: change.workerSessionId, sessionID: change.sessionId)
            return
        }
        await eventRouter.handle(eventName, data: data)
    }

    private func scheduleAutomationEventRefresh(eventSessionId: String?) {
        scheduledTaskController.scheduleEventRefresh(eventSessionId: eventSessionId)
    }

    private func applyWorkspaceInventoryEvent(_ data: String) {
        guard let payload = data.data(using: .utf8),
              let event = try? JSONDecoder().decode(WorkspaceInventoryEventEnvelope.self, from: payload),
              !event.payload.newlyDiscoveredWorkspaces.isEmpty else {
            return
        }
        sendStatusMessage = L10n(
            "A new Git worktree was detected. Ask the Role to list workspaces or switch to it."
        )
    }
    private func applyLiveUsageEvent(_ data: String) {
        usageController.applyLiveEvent(data)
    }


    private func preloadTimelineChanged(_ id: String) {
        guard let session = appState.session(id), selectedSession?.id != session.id,
              settings?.developmentPreview == false else { return }
        Task { await DesktopSessionSync.client().preloadChangedSession(session.id) }
    }

    private func projectSessionsFromAppState() {
        // O(1) guard: the subscription already filters to Session commits, so
        // the old full-array Equatable comparison here was pure O(n) overhead
        // on every State frame, even when no Session had changed.
        let commit = appState.commitToken.sessions
        guard commit != lastProjectedSessionsCommit else { return }
        lastProjectedSessionsCommit = commit
        let nextSessions = sessions
        let previousSessions = lastProjectedSessions
        let selectedID = sessionSelectionController.selectedSessionID
        let previousSelected = selectedID.flatMap { id in
            previousSessions?.first(where: { $0.id == id })
        }
        let nextSelected = selectedID.flatMap { id in
            nextSessions.first(where: { $0.id == id })
        }
        stopRequests.reconcile(nextSessions)
        lastProjectedSessions = nextSessions
        if previousSelected != nextSelected {
            // The selection identity remains controller-owned. Invalidate only
            // the selected surface when its authoritative row changes.
            if let selectedID {
                sessionSelectionController.notifySelectedSessionChanged(selectedID)
            }
        }
        let activeSessionIDs = Set(nextSessions.map(\.id))
        var residentSessionIDs = activeSessionIDs
        if let selectedSession { residentSessionIDs.insert(selectedSession.id) }
        retainResidentSessionCaches(activeSessionIDs: activeSessionIDs)
        for id in Set((previousSessions ?? []).map(\.id)).subtracting(residentSessionIDs) {
            SessionTimelineRepository.shared.remove(id)
            collaborationConfirmationController.removePendingConfirmation(for: id)
        }

        let previous = sessionIndexStore.sessions
        let patch = SessionCollectionDiffer.patch(from: previous, to: nextSessions, revision: UInt64(max(0, appState.revision)))
        sessionIndexStore.apply(patch, authoritativeSessions: nextSessions)
        sessionsDidChange.send(nextSessions)
    }

    func retainResidentSessionCaches(activeSessionIDs: Set<String>? = nil) {
        let selectedID = sessionSelectionController.selectedSessionID
        // Full maintenance belongs to collection changes, not row clicks.
        if residentActiveSessionIDs == nil || (activeSessionIDs != nil && activeSessionIDs != residentActiveSessionIDs) {
            let activeIDs = activeSessionIDs ?? Set(sessions.map(\.id))
            residentActiveSessionIDs = activeIDs
            var retainedIDs = activeIDs
            if let selectedID { retainedIDs.insert(selectedID) }
            SessionTimelineRepository.shared.pin(retainedIDs)
            SessionTimelineRepository.shared.prune(to: retainedIDs)
            SessionPresentationCache.shared.pin(retainedIDs)
            SessionPresentationCache.shared.prune(to: retainedIDs)
            residentCachePruneCount += 1
        } else if residentSelectedSessionID != selectedID {
            // Pin the destination before releasing the previous archived item,
            // so capacity trimming cannot evict the newly selected warm cache.
            if let selectedID, residentActiveSessionIDs?.contains(selectedID) != true {
                SessionTimelineRepository.shared.setPinned(true, for: selectedID)
                SessionPresentationCache.shared.setPinned(true, for: selectedID)
            }
            if let previousID = residentSelectedSessionID,
               residentActiveSessionIDs?.contains(previousID) != true {
                SessionTimelineRepository.shared.setPinned(false, for: previousID)
                SessionPresentationCache.shared.setPinned(false, for: previousID)
            }
        }
        residentSelectedSessionID = selectedID
    }



    func loadContextReferences(for session: TaskSession? = nil) async {
        await contextReferenceController.loadContextReferences(for: session)
    }

    @discardableResult
    func addContextReference(
        to session: TaskSession, type: SessionContextReferenceType,
        targetId: String? = nil, locator: String? = nil, displayName: String? = nil
    ) async -> Bool {
        await contextReferenceController.addContextReference(
            to: session, type: type, targetId: targetId, locator: locator, displayName: displayName
        )
    }

    func setContextReferenceEnabled(_ reference: SessionContextReference, enabled: Bool) async {
        await contextReferenceController.setContextReferenceEnabled(reference, enabled: enabled)
    }

    func refreshContextReference(_ reference: SessionContextReference) async {
        await contextReferenceController.refreshContextReference(reference)
    }

    func replaceContextReferenceFile(_ reference: SessionContextReference, path: String) async {
        await contextReferenceController.replaceContextReferenceFile(reference, path: path)
    }

    func deleteContextReference(_ reference: SessionContextReference) async {
        await contextReferenceController.deleteContextReference(reference)
    }

    static func requireSuccess(_ response: URLResponse, data: Data, operation: String = #function) throws {
        guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        guard (200..<300).contains(http.statusCode) else {
            let payload = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
            ClientFailureDiagnostics.log(ClientServiceFailure(statusCode: http.statusCode, code: payload?["code"] as? String ?? "HTTP_ERROR", message: nil), operation: operation)
            throw BackendError.message(payload?["error"] as? String ?? "Context reference request failed (HTTP \(http.statusCode)).")
        }
    }

    func closeDetail() {
        usageController.stopRefreshing()
        workspaceStatusController.stopRefreshing()
        sessionSelectionController.clear()
        retainResidentSessionCaches()
        supplementaryDataController.select(nil)
        selectedHistoricalDetail = nil
        viewingHistoricalThreadId = nil
        selectedSessionUsage = nil
        selectedContextReferences = []
        selectedRepositoryWorktreeStatus = nil
        repositoryWorktreeLoadError = nil
        workspaceStatusController.invalidateRequests()
        workspaceRecoveryStatus = nil
        gitHubPushController.clearPreparation()
        repositoryWorkspaceCommandController.clearWorktreeCommitReview()
        isLoadingDetail = false
    }


    private func repositoryId(for session: TaskSession) -> String? {
        let repositoryId = session.external?.workspace?.repositoryId?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return repositoryId?.isEmpty == false ? repositoryId : nil
    }

    func refreshSelectedUsage() async {
        await usageController.refreshSelectedUsage()
    }

    func cachedDetail(for sessionId: String) -> SessionTimelineSnapshot? {
        SessionTimelineRepository.shared.detail(for: sessionId)
    }

    func pendingCollaborationConfirmation(for sessionID: String) -> PendingCollaborationConfirmation? {
        collaborationConfirmationController.pendingConfirmation(for: sessionID)
    }

    private func storeLocalCollaborationDetail(_ detail: SessionTimelineSnapshot, for sessionID: String, timelineRevision: Int?) {
        SessionTimelineRepository.shared.publish(detail, for: sessionID, timelineRevision: timelineRevision)
        collaborationConfirmationController.updatePendingConfirmation(from: detail, for: sessionID)
    }

    func storeCachedDetail(
        _ detail: SessionTimelineSnapshot,
        for sessionId: String,
        timelineRevision: Int
    ) {
        if timelineRevision < SessionTimelineRepository.shared.timelineRevision(for: sessionId) { return }
        sessionCommandController.reconcileSendFailure(sessionID: sessionId, items: detail.items)
        let detail = timelineLocalOverlay.applyingFailures(to: collaborationConfirmationController.reconcile(detail, for: sessionId), sessionID: sessionId)
        SessionTimelineRepository.shared.publish(
            detail,
            for: sessionId,
            timelineRevision: timelineRevision
        )
        collaborationConfirmationController.updatePendingConfirmation(from: detail, for: sessionId)
        if isLoadingDetail, viewingHistoricalThreadId == nil,
           selectedSession?.id == sessionId {
            isLoadingDetail = false
        }
    }

    private func removeCachedDetail(for sessionId: String) {
        SessionTimelineRepository.shared.remove(sessionId)
        collaborationConfirmationController.removePendingConfirmation(for: sessionId)
    }

    nonisolated static func pendingCollaborationConfirmation(
        in detail: SessionTimelineSnapshot
    ) -> PendingCollaborationConfirmation? {
        CollaborationConfirmationController.pendingCollaborationConfirmation(in: detail)
    }

    private var pendingVisibleTimelineCheck: Task<Void, Never>?

    func reconcileVisibleConversation(_ session: TaskSession) {
        guard viewingHistoricalThreadId == nil, selectedSession?.id == session.id else { return }
        let generation = sessionSelectionController.generation
        pendingVisibleTimelineCheck?.cancel()
        pendingVisibleTimelineCheck = Task { @MainActor [weak self] in
            guard !Task.isCancelled, let self, self.viewingHistoricalThreadId == nil,
                  self.sessionSelectionController.generation == generation,
                  let selected = self.selectedSession, selected.id == session.id else { return }
            self.pendingVisibleTimelineCheck = nil
            NotificationCenter.default.post(name: .sessionTimelineBecameVisible, object: selected.id)
        }
    }

    private func acceptCommittedSessionRoute(_ committed: TaskSession) {
        let session = appState.acceptSessionWorkspaceTransition(committed) ?? committed
        SessionTimelineRepository.shared.rebindProviderIdentity(for: session)
    }

    func withdrawnMessage(sessionID: String, messageID: String) async throws -> WithdrawnUserMessage {
        try await timelineReadAPI.withdrawnMessage(sessionID: sessionID, messageID: messageID)
    }

    func fetchStoredDetail(
        for session: TaskSession
    ) async -> Result<(detail: SessionTimelineSnapshot, timelineRevision: Int), Error> {
        await timelineReadAPI.fetchStoredDetail(for: session)
    }

    var stopRequests: SessionStopRequests { sessionLifecycleController.stopRequests }

    func interrupt(session: TaskSession, surface: SessionInterruptSurface) {
        sessionLifecycleController.interrupt(session: session, surface: surface)
    }

    func togglePtyConnection(for session: TaskSession) {
        sessionLifecycleController.togglePtyConnection(for: session)
    }

    func reconnect(session: TaskSession) {
        sessionLifecycleController.reconnect(session: session)
    }

    func restart(session: TaskSession) {
        sessionLifecycleController.restart(session: session)
    }

    @discardableResult
    func switchComposerProvider(session: TaskSession, to providerId: String, selectingModel: Bool = false) async -> ComposerProviderSwitchResult {
        guard ClientWorkspaceScope.isScoped(session.id) else {
            return await sessionLifecycleController.switchComposerProvider(session: session, to: providerId)
        }
        do {
            let route = try DesktopSessionSync.workspace(session.id, directory: appState.deviceProjects)
            guard let current = appState.session(session.id), let resolved = current.workspaceSessionID,
                  let version = current.external?.routingVersion, session.external?.routingVersion == version,
                  current.workspaceSessionID == session.workspaceSessionID, current.external?.providerSwitchInFlight != true,
                  current.canSwitchProviderNow, providerId != current.external?.provider,
                  current.workspaceConfiguration?.providers.contains(where: { $0.id == providerId && $0.available }) == true
            else { throw ClientConnectionError.invalidResponse }
            let status = try await ClientSessionAPI(transport: route.transport).switchWorkspaceProvider(
                owner: route.owner, sessionID: resolved, version: version, to: providerId)
            guard try appState.deviceProjects.route(for: session.id) === route.transport else { throw ClientConnectionError.invalidCredential }
            if status == .waitingForTurn {
                if var waiting = appState.session(session.id), waiting.external?.routingVersion == version {
                    waiting.external?.providerSwitchInFlight = true
                    appState.deviceProjects.accept(waiting)
                }
                return .queued
            }
            let updated = try await loadWorkspaceConfiguration(session: current, route: route)
            guard updated.external?.provider == providerId, (updated.external?.routingVersion ?? 0) > version else {
                throw ClientConnectionError.invalidResponse
            }
            if !selectingModel { refreshWorkspaceUsageIfSelected(session.id) }
            return .committed
        } catch {
            lastError = ProjectAccessIssue(error)?.message ?? error.localizedDescription
            return .failed
        }
    }

    func switchProvider(session: TaskSession, to providerId: String) async -> Bool {
        await switchComposerProvider(session: session, to: providerId) != .failed
    }

    private func completeRestartActivity(for sessionId: String) {
        sessionLifecycleController.completeRestartActivity(for: sessionId)
    }

    private func failRestartActivity(for sessionId: String) {
        sessionLifecycleController.failRestartActivity(for: sessionId)
    }

    func setArchived(_ archived: Bool, session: TaskSession) {
        sessionOrganizationController.setArchived(archived, session: session)
    }

    func setPinned(_ pinned: Bool, session: TaskSession) {
        sessionOrganizationController.setPinned(pinned, session: session)
    }

    func moveSession(draggedSessionId: String, before targetSessionId: String?) {
        sessionOrganizationController.moveSession(
            draggedSessionId: draggedSessionId, before: targetSessionId
        )
    }

    func beginSessionReorder() { sessionOrganizationController.beginSessionReorder() }
    func persistSessionOrder() { sessionOrganizationController.persistSessionOrder() }

    func rename(session: TaskSession, title: String, onSuccess: @escaping () -> Void = {}) {
        sessionOrganizationController.rename(session: session, title: title, onSuccess: onSuccess)
    }

    func delete(session: TaskSession) {
        sessionOrganizationController.delete(session: session)
    }

    func interruptSelectedSession() {
        guard let selectedSession else {
            return
        }
        interrupt(session: selectedSession, surface: .sessionDetailToolbar)
    }

    func switchSelectedCodexModel(to model: CodexModel) {
        sessionConfigurationController.switchSelectedCodexModel(to: model)
    }

    func switchSelectedCodexReasoning(to reasoningLevel: String) {
        sessionConfigurationController.switchSelectedCodexReasoning(to: reasoningLevel)
    }

    func configureDetailModel(session: TaskSession, id: String) async throws {
        if ClientWorkspaceScope.isScoped(session.id) {
            _ = try await configureComposer(session: session, setting: .model(id))
            return
        }
        try await sessionConfigurationController.configureModel(session: session, id: id)
    }
    func configureDetailReasoning(session: TaskSession, level: String) async throws {
        if ClientWorkspaceScope.isScoped(session.id) {
            _ = try await configureComposer(session: session, setting: .reasoning(level))
            return
        }
        try await sessionConfigurationController.configureReasoning(session: session, level: level)
    }

    func configureComposer(session: TaskSession, setting: ClientHostSessionSetting) async throws -> TaskSession {
        guard ClientWorkspaceScope.isScoped(session.id) else {
            return try await sessionConfigurationController.configureComposer(session: session, setting: setting)
        }
        let route = try DesktopSessionSync.workspace(session.id, directory: appState.deviceProjects)
        guard let external = session.external, let resolved = session.workspaceSessionID else { throw ClientConnectionError.invalidResponse }
        let api = ClientSessionAPI(transport: route.transport)
        func currentSession() throws -> TaskSession {
            guard let current = appState.session(session.id), current.workspaceSessionID == resolved,
                  current.external?.provider == external.provider, current.external?.routingVersion == external.routingVersion,
                  try appState.deviceProjects.route(for: session.id) === route.transport else {
                throw ClientConnectionError.invalidResponse
            }
            return current
        }
        let before = try currentSession()
        if case let .permissions(sandbox, policy) = setting {
            guard before.actions?.updatePermissions?.available == true, let version = external.routingVersion else {
                throw ClientServiceFailure(statusCode: 409, code: before.actions?.updatePermissions?.reason ?? "CAPABILITY_UNSUPPORTED")
            }
            try await api.setWorkspacePermissions(owner: route.owner, sessionID: resolved, version: version,
                sandbox: sandbox, approvalPolicy: policy)
            var current = try currentSession()
            current.external?.sandbox = sandbox
            current.external?.approvalPolicy = policy
            appState.deviceProjects.accept(current)
            return current
        }
        let result = try await api.workspaceComposer(owner: route.owner, sessionID: resolved, provider: external.provider,
            version: external.routingVersion, setting: setting)
        var current = try currentSession()
        current.external?.currentModel = result.currentModel
        current.external?.currentReasoningLevel = result.currentReasoningLevel
        current.external?.currentServiceTier = result.currentServiceTier
        appState.deviceProjects.accept(current)
        if external.currentModel != result.currentModel { refreshWorkspaceUsageIfSelected(session.id) }
        return current
    }

    func refreshWorkspaceUsageIfSelected(_ id: String) {
        guard selectedSession?.id == id else { return }
        usageController.invalidateConfiguration()
        Task { [weak self] in await self?.usageController.loadUsage(for: id) }
    }

    func setWorkspaceSuperMode(_ enabled: Bool, session: TaskSession) async throws {
        let route = try DesktopSessionSync.workspace(session.id, directory: appState.deviceProjects)
        guard let mode = session.workspaceMode, route.owner == mode.ownerID, !session.isCoordinationShadow,
              mode == appState.session(session.id)?.workspaceMode, mode.enabled != enabled else {
            throw ClientConnectionError.invalidResponse
        }
        let changed = try await ClientSessionAPI(transport: route.transport).setSuperMode(enabled, for: mode)
        guard var current = appState.session(session.id), current.workspaceMode == mode,
              try appState.deviceProjects.route(for: session.id) === route.transport else {
            throw ClientConnectionError.invalidResponse
        }
        current.workspaceMode = changed
        current.superAgentEnabled = changed.enabled
        appState.deviceProjects.accept(current)
    }

    func updateSessionPermissions(
        session: TaskSession, sandbox: String, approvalPolicy: String
    ) async -> Bool {
        if ClientWorkspaceScope.isScoped(session.id) {
            do {
                _ = try await configureComposer(session: session, setting: .permissions(sandbox: sandbox, approvalPolicy: approvalPolicy))
                return true
            } catch { lastError = error.localizedDescription; return false }
        }
        return await sessionConfigurationController.updateSessionPermissions(
            session: session, sandbox: sandbox, approvalPolicy: approvalPolicy
        )
    }

    func reconnectSelectedSession() {
        guard let selectedSession else {
            return
        }
        reconnect(session: selectedSession)
    }



    private func decodeDetail(_ data: Data, for session: TaskSession, threadId: String) async throws -> SessionTimelineSnapshot {
        try await BackendResponseDecoder.detail(
            from: data,
            threadId: threadId,
            authoritativeCwd: session.external?.cwd,
            workspacePath: session.external?.workspace?.path
        )
    }

    private func markChoiceHandled(choiceId: String, selectedOptionId: String) {
        guard let updated = timelineLocalOverlay.markChoiceHandled(
            choiceId: choiceId, selectedOptionId: selectedOptionId, in: selectedDetail
        ) else { return }
        if viewingHistoricalThreadId != nil {
            selectedHistoricalDetail = updated
        } else if let sessionID = selectedSession?.id {
            storeCachedDetail(updated, for: sessionID, timelineRevision: SessionTimelineRepository.shared.timelineRevision(for: sessionID))
        }
    }

    func applyingHandledChoices(to detail: SessionTimelineSnapshot) -> SessionTimelineSnapshot {
        timelineLocalOverlay.applyingHandledChoices(to: detail)
    }

    private func installPerformanceFixture(replaysStreamingUpdates: Bool) {
        let fixture = ChatPerformanceTrace.measure("fixture.generate") {
            ChatPerformanceFixture.make()
        }
        appState.installPerformanceFixtureSession(fixture.session)
        archivedSessionController.reset()
        sessionSelectionController.select(fixture.session.id)
        supplementaryDataController.select(fixture.session.id)
        storeCachedDetail(fixture.detail, for: fixture.session.id, timelineRevision: 0)
        isLoadingDetail = false
        isOnline = true
        lastError = nil
        ChatPerformanceRecorder.shared.logSnapshot(reason: "fixture-installed")
        guard replaysStreamingUpdates else { return }

        performanceFixtureStreamTask = Task { [weak self] in
            guard let self else { return }
            var detail = fixture.detail
            var lastPublishedAt = ContinuousClock.now
            let fixtureFlags = ChatTimelineFeatureFlags.current
            let finalStep = fixtureFlags.fixtureStreamSteps
            for step in 1...finalStep {
                if Task.isCancelled { return }
                try? await Task.sleep(for: .milliseconds(fixtureFlags.fixtureStreamIntervalMilliseconds))
                if Task.isCancelled { return }
                detail = ChatPerformanceFixture.appendingStreamStep(step, to: detail, finalStep: finalStep)
                ChatPerformanceRecorder.shared.increment(.fixtureStreamingUpdates)
                let flags = ChatTimelineFeatureFlags.current
                let batchInterval = Duration.milliseconds(flags.uiBatchIntervalMilliseconds)
                if ContinuousClock.now - lastPublishedAt >= batchInterval
                    || step == finalStep {
                    storeCachedDetail(detail, for: fixture.session.id, timelineRevision: step)
                    lastPublishedAt = .now
                }
                if step.isMultiple(of: 20) {
                    ChatPerformanceRecorder.shared.logSnapshot(reason: "fixture-stream-step-\(step)")
                }
            }
        }
    }

    func detailByMergingPendingMessages(_ detail: SessionTimelineSnapshot, sessionID: String) -> SessionTimelineSnapshot {
        return timelineLocalOverlay.reconcile(detail, for: sessionID)
    }

    static func errorMessage(from data: Data) -> String? {
        if let decoded = try? JSONDecoder().decode(BackendErrorResponse.self, from: data) {
            return decoded.error
        }
        return String(data: data, encoding: .utf8)
    }

    /// Parses the backend error envelope including its machine code. The plain
    /// errorMessage helper intentionally stays message-only for existing callers.
    static func errorCodeAndMessage(from data: Data) -> (code: String?, message: String?) {
        struct Envelope: Decodable { let error: String?; let code: String? }
        if let decoded = try? JSONDecoder().decode(Envelope.self, from: data) {
            return (decoded.code, decoded.error ?? String(data: data, encoding: .utf8))
        }
        return (nil, String(data: data, encoding: .utf8))
    }
}

enum SuggestedOptionRouting {
    static func pendingChoiceId(for optionId: String, items: [CodexThreadItem]) -> String? {
        items.reversed().first { item in
            item.type == "choice"
                && item.status != "selected"
                && (item.options ?? []).contains(where: { $0.id == optionId })
        }?.id
    }
}

enum BackendError: LocalizedError {
    case message(String)
    case coded(code: String, message: String)

    var code: String? {
        switch self {
        case .message: nil
        case .coded(let code, _): code
        }
    }

    var errorDescription: String? {
        switch self {
        case .message(let message): message
        case .coded(_, let message): message
        }
    }
}
