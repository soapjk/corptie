import AppKit
import Combine
import CorptieClientCore
import CorptieConversation
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

/// Compatibility shell for workspace cards.
/// The console and floating windows instantiate SessionConversationSurface directly and
/// never subscribe their render tree to these global legacy publishers.
struct SessionConversationContent: View {
    @EnvironmentObject private var panelLayoutState: PanelLayoutState
    let sessionId: String
    let presentationCache: SessionPresentationCache
    let composerDraftRepository: ComposerDraftRepository
    let backendClient: BackendClient
    let initialTimelinePosition: AppKitChatTimelinePosition?
    let onTimelinePositionChange: (AppKitChatTimelinePosition) -> Void
    let showsHeader: Bool
    let allowsModelSwitch: Bool
    let topChromeClearance: CGFloat
    let presentation: SessionConversationPresentation
    private let updates: AnyPublisher<Void, Never>
    @State private var revision: UInt64 = 0

    init(sessionId: String, presentationCache: SessionPresentationCache,
         composerDraftRepository: ComposerDraftRepository, backendClient: BackendClient = .shared,
         initialTimelinePosition: AppKitChatTimelinePosition? = nil,
         onTimelinePositionChange: @escaping (AppKitChatTimelinePosition) -> Void = { _ in },
         showsHeader: Bool = true, allowsModelSwitch: Bool = true, topChromeClearance: CGFloat = 0,
         presentation: SessionConversationPresentation = .standard) {
        self.sessionId = sessionId; self.presentationCache = presentationCache
        self.composerDraftRepository = composerDraftRepository; self.backendClient = backendClient
        self.initialTimelinePosition = initialTimelinePosition; self.onTimelinePositionChange = onTimelinePositionChange
        self.showsHeader = showsHeader; self.allowsModelSwitch = allowsModelSwitch
        self.topChromeClearance = topChromeClearance; self.presentation = presentation
        let publishers: [AnyPublisher<Void, Never>] = [
            backendClient.objectWillChange.eraseToAnyPublisher(),
            backendClient.timelineHistoryController.objectWillChange.eraseToAnyPublisher(),
            LegacyComposerInvalidation.commandUpdates(backendClient.sessionCommandController, sessionID: sessionId)
                .map { _ in () }.eraseToAnyPublisher(),
            backendClient.archivedSessionController.objectWillChange.eraseToAnyPublisher(),
            backendClient.sessionSelectionController.objectWillChange.eraseToAnyPublisher(),
            presentationCache.objectWillChange.eraseToAnyPublisher(),
            presentationCache.state(for: sessionId).objectWillChange.eraseToAnyPublisher(),
            SessionTimelineRepository.shared.state(for: sessionId).objectWillChange.eraseToAnyPublisher(),
            UnifiedSearchNavigation.shared.objectWillChange.eraseToAnyPublisher()
        ]
        updates = Publishers.MergeMany(publishers).eraseToAnyPublisher()
    }
    var body: some View {
        SessionConversationSurface(sessionId: sessionId, presentationCache: presentationCache,
            composerDraftRepository: composerDraftRepository, backendClient: backendClient,
            initialTimelinePosition: initialTimelinePosition, onTimelinePositionChange: onTimelinePositionChange,
            showsHeader: showsHeader, allowsModelSwitch: allowsModelSwitch, topChromeClearance: topChromeClearance,
            presentation: presentation, legacyRevision: revision, legacyCanRenderMessages: panelLayoutState.canRenderDetailMessages)
        .onReceive(updates) { _ in revision &+= 1 }
        .onReceive(panelLayoutState.objectWillChange) { _ in revision &+= 1 }
    }
}

struct SessionConversationSurface: View {
    @Environment(\.locale) private var locale
    private let backendClient: BackendClient
    private let quickMessageCache: ClientQuickMessageCache
    private let timelineHistory: SessionTimelineHistoryController
    private let archivedSessionState: ArchivedSessionController
    private let legacyCanRenderMessages: Bool
    @MainActor
    static var initialVisibleMessageLimit: Int {
        ChatTimelineFeatureFlags.current.initialDisplayWeight
    }
    @State private var visibleMessageLimit: Int
    @State private var cachedErrors = ConversationErrorProjection()
    @State private var cachedSourceItemCount = 0
    @State private var cachedSourcePenultimateItemId: String?
    @State private var cachedSourceTailItem: CodexThreadItem?
    @State private var cachedDisplayEntries: [ChatDisplayEntry] = []
    @State private var visibleTimelineCheck: UInt64 = 0
    @State private var streamingTailRevision: UInt64?
    @State private var streamingTailBaseRevision: UInt64?
    @State private var cachedRowsRevision: UInt64 = 0
    @State private var messageMemoryMarkers = MessageMemoryMarkerStore()
    @AppStorage private var dismissedLatestDeliveryID: String
    @State private var dismissedDeliveryNoticeIDs: Set<String> = []
    @State private var updatingDisclosureRow = false
    private var cachedDisclosureRowIndices: [String: Int] { cachedChecklistDock.disclosureRowIndices }
    @State private var checklistEventPlan: ConversationExecutionPlan?
    @State private var activeDelegations: [ClientCoordinationProgress] = []
    @State private var cachedChecklistDock = ConversationChecklistDockProjection(rows: [])
    @State private var cachedAppKitRows: [AppKitChatTimelineRow] = [] {
        didSet {
            let previous = cachedRowsRevision
            cachedRowsRevision &+= 1
            if !updatingDisclosureRow {
                cachedChecklistDock.update(rows: cachedAppKitRows, previousRows: oldValue)
            }
            // SwiftUI can coalesce multiple consecutive tail revisions. A
            // structural or disclosure update breaks the whole interval.
            if !updatingDisclosureRow, cachedChecklistDock.changedOnlyStreamingTail {
                if streamingTailRevision != previous || cachedRowsRevision == 0 { streamingTailBaseRevision = previous }
                streamingTailRevision = cachedRowsRevision
            } else {
                streamingTailRevision = nil
                streamingTailBaseRevision = nil
            }
        }
    }
    @State private var cachedTotalDisplayEntryCount = 0
    @State private var cachedVisibleMessageLimit = 0
    @State private var cachedItemsSignature = ""
    @State private var cachedDetailSourceSignature = ""
    @State private var cachedSessionId = ""
    let presentationCache: SessionPresentationCache
    private let presentationState: SessionPresentationState
    @State private var expandedProcessTurnIds: Set<String> = []
    @State private var viewportState = ConversationViewportState()
    @State private var appKitScrollToBottomRevision = 0
    @State private var quickMessagePresentation = ComposerQuickMessagePresentation()
    private var checklistOwner: String {
        let owner = selectedSession?.logicalSessionId ?? selectedSession?.external?.logicalSessionId ?? sessionId
        return ClientWorkspaceScope.parse(owner)?.resource ?? owner
    }
    private var currentChecklist: ConversationExecutionPlan? {
        let cached = cachedSessionId == sessionId ? cachedChecklistDock.latestChecklist.flatMap {
            $0.matchesChecklistOwner(logicalSessionID: checklistOwner, workerSessionID: selectedSession?.workerSessionId) ? $0 : nil
        } : nil
        if let event = checklistEventPlan, event.matchesChecklistOwner(logicalSessionID: checklistOwner, workerSessionID: selectedSession?.workerSessionId),
           event.revision >= (cached?.revision ?? 0) { return event }
        return cached
    }
    private var deliveries: [ChecklistDelivery] {
        cachedSessionId == sessionId ? cachedChecklistDock.deliveries : []
    }
    private var deliveryControl: AnyView? {
        guard !deliveries.isEmpty else { return nil }
        return AnyView(ChecklistDeliveryButton(records: deliveries, plans: cachedChecklistDock.deliveryPlans,
            sessionID: sessionId).id(sessionId))
    }
    private var hasPinnedChecklist: Bool {
        !showsWelcome && ((currentChecklist != nil && currentChecklist?.closed != true)
            || deliveries.last.map { $0.id != dismissedLatestDeliveryID } == true)
    }
    @State private var displayProjectionTask: Task<Void, Never>?
    @State private var projectionWorker = SessionTimelineProjectionWorker()
    @State private var displayProjectionGeneration = 0
    @State private var pendingProjectionSourceSignature: String?
    @State private var timelineRestorationIntent: TimelineRestorationIntent
    @State private var historyAnchorRestoreTask: Task<Void, Never>?
    @State private var earlierHistoryLoadState: EarlierHistoryLoadState
    @State private var pendingHistoryPageSessionID: String?
    @State private var lastUnderfillCursor: String?
    @State private var historyRequestEpoch = 0
    private let timelineState: SessionTimelineState
    @State private var displaysLoadingDetail: Bool
    @State private var displayedWorkspaceRecoveryStatus: WorkspaceRecoveryStatus?
    private let searchNavigation = UnifiedSearchNavigation.shared
    @State private var appliedSearchToken: UUID?
    @State private var loadingSearchToken: UUID?
    @State private var searchRowID: String?
    @State private var searchRowRevision = 0
    @State private var navigationRowID: String?
    @State private var navigationRevision = 0
    @State private var navigationEpoch = 0
    @State private var pendingNavigationMessageID: String?
    @State private var navigationTask: Task<Void, Never>?
    @State private var navigationError: String?

    @State private var scrollTargetTurnID: String?
    @State private var scrollTargetTurnRevision = 0
    @State private var pendingFork: SessionForkSelection?
    @State private var messageFile: RemoteMessageFile?
    @State private var withdrawingMessageIDs: Set<String> = []
    @State private var hasSubmittedMessage = false
    let sessionId: String
    let renderInputs: SessionPageRenderInputs?
    let legacyRevision: UInt64
    let composerDraftRepository: ComposerDraftRepository
    let initialTimelinePosition: AppKitChatTimelinePosition?
    let onTimelinePositionChange: (AppKitChatTimelinePosition) -> Void
    let editorBottomInset: CGFloat
    let showsHeader: Bool
    let allowsModelSwitch: Bool
    let topChromeClearance: CGFloat
    let presentation: SessionConversationPresentation

    init(
        sessionId: String,
        presentationCache: SessionPresentationCache,
        composerDraftRepository: ComposerDraftRepository,
        backendClient: BackendClient = .shared,
        initialTimelinePosition: AppKitChatTimelinePosition? = nil,
        onTimelinePositionChange: @escaping (AppKitChatTimelinePosition) -> Void = { _ in },
        showsHeader: Bool = true,
        editorBottomInset: CGFloat = 0,
        allowsModelSwitch: Bool = true,
        topChromeClearance: CGFloat = 0,
        presentation: SessionConversationPresentation = .standard,
        renderInputs: SessionPageRenderInputs? = nil,
        legacyRevision: UInt64 = 0, legacyCanRenderMessages: Bool = true,
        quickMessageCache: ClientQuickMessageCache = BackendClient.quickMessageCache
    ) {
        _dismissedLatestDeliveryID = AppStorage(wrappedValue: "", "checklist.deliveries.dismissedLatest." + sessionId,
            store: CorptieAppEnvironment.userDefaults)
        self.sessionId = sessionId
        self.presentationCache = presentationCache
        self.composerDraftRepository = composerDraftRepository
        self.backendClient = backendClient
        self.quickMessageCache = quickMessageCache
        self.timelineHistory = backendClient.timelineHistoryController
        self.archivedSessionState = backendClient.archivedSessionController
        self.renderInputs = renderInputs; self.legacyRevision = legacyRevision
        self.legacyCanRenderMessages = legacyCanRenderMessages
        self.initialTimelinePosition = initialTimelinePosition
        self.onTimelinePositionChange = onTimelinePositionChange
        self.editorBottomInset = editorBottomInset
        self.showsHeader = showsHeader
        self.allowsModelSwitch = allowsModelSwitch
        self.topChromeClearance = topChromeClearance
        self.presentation = presentation
        let presentationState = presentationCache.state(for: sessionId)
        self.presentationState = presentationState
        _expandedProcessTurnIds = State(initialValue: presentationState.automationDisclosures)
        let timelineState = SessionTimelineRepository.shared.state(for: sessionId)
        self.timelineState = timelineState
        let initialCache = renderInputs == nil ? presentationState.cache : renderInputs?.displayCache
        let initialPosition = initialTimelinePosition.flatMap { position in
            !position.followsLatest && initialCache?.hidesErrorRow(position.rowID) == true ? nil : position
        }
        _visibleMessageLimit = State(
            initialValue: initialCache?.visibleMessageLimit
                ?? ChatTimelineFeatureFlags.current.initialDisplayWeight
        )
        _cachedErrors = State(initialValue: initialCache?.errors ?? .init())
        _cachedSourceItemCount = State(initialValue: initialCache?.displayItems.count ?? 0)
        _cachedSourcePenultimateItemId = State(initialValue: initialCache?.displayItems.dropLast().last?.id)
        _cachedSourceTailItem = State(initialValue: initialCache?.displayItems.last)
        _cachedDisplayEntries = State(initialValue: initialCache?.displayEntries ?? [])
        _cachedTotalDisplayEntryCount = State(initialValue: initialCache?.totalDisplayEntryCount ?? 0)
        _cachedVisibleMessageLimit = State(initialValue: initialCache?.visibleMessageLimit ?? 0)
        _cachedItemsSignature = State(initialValue: initialCache?.signature ?? "")
        _cachedDetailSourceSignature = State(initialValue: initialCache?.sourceSignature ?? "")
        _cachedSessionId = State(initialValue: initialCache?.sessionId ?? "")
        _timelineRestorationIntent = State(
            initialValue: TimelineRestorationIntent(initialPosition: initialPosition)
        )
        _earlierHistoryLoadState = State(
            initialValue: backendClient.earlierHistoryLoadState(for: sessionId)
        )
        _displaysLoadingDetail = State(
            initialValue: renderInputs?.loading ?? (backendClient.selectedSession?.id == sessionId && backendClient.isLoadingDetail)
        )
        _displayedWorkspaceRecoveryStatus = State(
            initialValue: renderInputs == nil
                ? (backendClient.selectedSession?.id == sessionId ? backendClient.workspaceRecoveryStatus : nil)
                : renderInputs?.workspaceRecovery
        )
        PerfStopwatch.event("会话切换.DetailView.init", value: 1)
    }

    private var cachedDisplayProjection: DetailDisplayCache? {
        if let renderInputs { return renderInputs.displayCache }
        return presentationState.cache
    }

    private var restorationTimelinePosition: AppKitChatTimelinePosition? {
        initialTimelinePosition
    }

    private var requestedRestorationAnchorRowID: String? {
        timelineRestorationIntent.requestedAnchorRowID
    }

    private var displayedTimelineSnapshot: SessionTimelineSnapshot? {
        if let renderInputs { return renderInputs.timelineSnapshot }
        return timelineState.presentationDetail
    }

    private func detailForTimelineAction() -> SessionTimelineSnapshot? {
        if let renderInputs { return renderInputs.detailForTimelineAction() }
        return timelineState.presentationDetail
    }

    private var selectedSession: TaskSession? {
        if let renderInputs { return renderInputs.session }
        return (backendClient.appState.session(sessionId)
            ?? backendClient.archivedSessions.first(where: { $0.id == sessionId })).map(SessionTimelineRepository.shared.state(for: sessionId).presenting)
    }

    private var displayedOnline: Bool { renderInputs?.online ?? backendClient.isOnline }
    private var displayedLoadError: String? {
        if let renderInputs { return renderInputs.loadError }
        return backendClient.selectedTimelineLoadError
    }
    private var displayedLastError: String? {
        if let renderInputs { return renderInputs.lastError }
        return backendClient.lastError
    }
    private var pageWorkspaceRecovery: WorkspaceRecoveryStatus? {
        if let renderInputs { return renderInputs.workspaceRecovery }
        return displayedWorkspaceRecoveryStatus
    }
    private var displayedSearchTarget: UnifiedSearchNavigation.Target? {
        if let renderInputs { return renderInputs.searchTarget }
        return searchNavigation.target
    }
    private var acceptsPresentationUpdates: Bool { renderInputs?.acceptsPresentationUpdates ?? true }
    private var allowsPageActions: Bool {
        guard let renderInputs else { return true }
        return renderInputs.actionSession(generation: renderInputs.activity.generation) != nil
    }

    private var contentPhase: SessionDetailContentPhase {
        sessionDetailContentPhase(
            hasLiveDetail: displayedTimelineSnapshot != nil,
            cachedSessionID: hasPreparedDisplayCacheForCurrentSession ? cachedSessionId : nil,
            selectedSessionID: sessionId,
            isLoading: renderInputs?.loading ?? displaysLoadingDetail,
            hasError: displayedLoadError != nil || displayedLastError != nil
        )
    }

    private var showsWelcome: Bool {
        guard presentation == .standard else { return false }
        return ConversationWelcomePolicy.showsWelcome(
            detail: displayedTimelineSnapshot, sessionID: sessionId,
            isAssistant: selectedSession?.resolvedSessionKind == .assistantChat,
            isLoading: renderInputs?.loading ?? displaysLoadingDetail,
            hasLoadError: displayedLoadError != nil,
            hasSubmittedMessage: hasSubmittedMessage
        )
    }

    @ViewBuilder
    private var backendConnectionBanner: some View {
        if !displayedOnline {
            BackendDisconnectedSessionView(
                wasExecuting: selectedSession?.executionTaskStatus == .running
            )
        }
    }

    @ViewBuilder
    private var sessionComposer: some View {
        if !displayedOnline {
            ReadOnlyComposer(reason: backendDisconnectedSessionMessage(
                wasExecuting: selectedSession?.executionTaskStatus == .running
            ), isRecovering: false)
        } else if let recovery = pageWorkspaceRecovery,
                  recovery.blocksSessionInput {
            WorkspaceMissingComposer(status: recovery, sessionID: sessionId)
        } else {
            // Keep the editor identity stable across transient Provider and
            // Binding readiness changes. MessageComposer gates submission from
            // the authoritative Session projection; readiness must not destroy
            // the text view, its focus, or the user's draft.
            if let renderInputs {
                SessionMessageComposerSurface(sessionId: sessionId, draftRepository: composerDraftRepository,
                    modelCatalog: renderInputs.catalog, backendClient: backendClient,
                    allowsModelSwitch: allowsModelSwitch,
                    onSubmissionStarted: { if acceptsPresentationUpdates { hasSubmittedMessage = true } },
                    onJumpToLatest: composerJumpToLatestAction, hasUnreadMessagesBelow: viewportState.hasNewMessagesBelow,
                    quickMessagePresentation: quickMessagePresentation, renderInputs: renderInputs)
                .id(sessionId)
            } else {
            MessageComposer(
                sessionId: sessionId,
                draftRepository: composerDraftRepository,
                modelCatalog: backendClient.modelCatalog,
                allowsModelSwitch: allowsModelSwitch,
                onSubmissionStarted: { hasSubmittedMessage = true },
                onJumpToLatest: composerJumpToLatestAction, hasUnreadMessagesBelow: viewportState.hasNewMessagesBelow,
                quickMessagePresentation: quickMessagePresentation
            )
            .id(sessionId)
            }
        }
    }

    @ViewBuilder
    private var sessionReadinessNotice: some View {
        if displayedOnline,
           pageWorkspaceRecovery?.blocksSessionInput != true,
           let session = selectedSession,
           session.readiness == .notReady,
           let reason = session.notReadyReason {
            if let page = renderInputs {
                SessionNotReadyComposerSurface(backendClient: backendClient, session: session,
                    reason: reason, renderInputs: page)
            } else { SessionNotReadyComposerNotice(session: session, reason: reason) }
        }
    }

    private var pageSubscriptionKey: String? {
        guard renderInputs?.activity.isActive != false, let session = selectedSession,
              !session.awaitingStartupBinding else { return nil }
        return session.id + "|" + SessionTimelineBindingReconciler.routeIdentity(of: session)
    }

    private var messageWarmupKey: String? {
        guard !ClientWorkspaceScope.isScoped(sessionId), let session = selectedSession, session.isReady, session.archived != true,
              session.actions?.send.available != false, displayedOnline, renderInputs?.retired != true,
              renderInputs?.historicalThreadID == nil,
              backendClient.selectedSession?.id != session.id || backendClient.viewingHistoricalThreadId == nil,
              backendClient.settings?.developmentPreview == false else { return nil }
        return pageSubscriptionKey
    }

    private var accountPreparationKey: String? {
        selectedSession?.notReadyReason?.code == "CODEX_ACCOUNT_RESUME_REQUIRED" ? sessionId : nil
    }

    private var conversationRoot: some View {
        Group {
            if renderInputs?.retired == true {
                Text(L10n("This conversation no longer exists."))
                    .foregroundStyle(.secondary).frame(maxWidth: .infinity, maxHeight: .infinity)
            } else { conversationLayout.environment(\.isLiquidGlass, false).environment(\.solidConversationChrome, true) }
        }
        .task(id: pageSubscriptionKey) {
            guard pageSubscriptionKey != nil, let session = selectedSession else { return }
            await backendClient.observeSessionPage(session)
        }
        .task(id: messageWarmupKey) {
            guard messageWarmupKey != nil, let session = selectedSession, !Task.isCancelled else { return }
            if let transport = try? await DesktopSessionSync.authenticatedTransport() {
                try? await ClientSessionAPI(transport: transport).warmLocalSession(session.id)
            }
        }
        .task(id: accountPreparationKey) { await prepareCurrentExecutionAccount() }
    }

    private func prepareCurrentExecutionAccount() async {
        guard accountPreparationKey != nil, acceptsPresentationUpdates, displayedOnline,
              let session = selectedSession, session.id == sessionId else { return }
        await backendClient.verifyProviderBinding(for: session,
            expectedSelectionGeneration: backendClient.sessionSelectionController.generation)
    }

    private var conversationWithLifecycle: some View {
        conversationRoot
        .onAppear {
            guard acceptsPresentationUpdates else { return }
            restoreCachedProjectionDisplayCacheIfNeeded()
            if let detail = displayedTimelineSnapshot { updateCachedDisplayEntries(for: detail) }
            restoreMissingHistoryAnchorIfNeeded()
        }
        .onReceive(NotificationCenter.default.publisher(for: .sessionTimelineBecameVisible).whilePresented(acceptsPresentationUpdates)) { event in
            guard event.object as? String == sessionId else { return }
            reconcileVisibleTimeline()
        }
        .onChange(of: selectedSession?.executionTurn) { _, _ in
            guard acceptsPresentationUpdates, cachedSessionId == sessionId else { return }
            cachedAppKitRows = makeCachedAppKitRows(previousEntries: cachedDisplayEntries,
                previousRows: cachedAppKitRows, nextEntries: cachedDisplayEntries)
        }
        .onChange(of: replyIdentity) { _, _ in
            guard acceptsPresentationUpdates, cachedSessionId == sessionId else { return }
            cachedAppKitRows = preparedAppKitRows(cachedDisplayEntries, cache: cachedDisplayProjection)
            cachedRowsRevision &+= 1
        }
        .onChange(of: cachedDisplayProjection?.signature) { _, _ in
            restoreCachedProjectionDisplayCacheIfNeeded()
            restoreMissingHistoryAnchorIfNeeded()
        }
        .onChange(of: sessionId) { previous, _ in
            ConversationVoicePlayback.stop(in: previous)
            hasSubmittedMessage = false
            navigationEpoch &+= 1
            navigationTask?.cancel(); navigationTask = nil
            pendingNavigationMessageID = nil; navigationRowID = nil
            navigationRevision &+= 1
            displayProjectionTask?.cancel()
            displayProjectionTask = nil
            displayProjectionGeneration &+= 1
            pendingProjectionSourceSignature = nil
            historyAnchorRestoreTask?.cancel()
            historyAnchorRestoreTask = nil
            earlierHistoryLoadState = backendClient.earlierHistoryLoadState(for: sessionId)
            lastUnderfillCursor = nil
            historyRequestEpoch &+= 1
            timelineRestorationIntent.reset(initialPosition: restorationTimelinePosition)
            viewportState.reset()
            visibleMessageLimit = ChatTimelineFeatureFlags.current.initialDisplayWeight
            expandedProcessTurnIds = presentationState.automationDisclosures
            restoreDisplayCacheForCurrentSession()
        }
        .onChange(of: restorationTimelinePosition) { _, position in
            guard let position, !position.followsLatest else { return }
            guard timelineRestorationIntent.offerRestoration(position) else {
                // The native viewport is already authoritative. Re-publish it
                // after hydration so a stale disk anchor cannot win again on
                // the next render or Session switch.
                if let observed = timelineRestorationIntent.lastObservedPosition {
                    onTimelinePositionChange(observed)
                }
                return
            }
            restoreMissingHistoryAnchorIfNeeded()
        }
        .onChange(of: renderInputs?.activity.isActive ?? true) { _, active in
            if active {
                if let detail = displayedTimelineSnapshot { updateCachedDisplayEntries(for: detail) }
                restoreMissingHistoryAnchorIfNeeded()
            } else {
                ConversationVoicePlayback.stop(in: sessionId)
                displayProjectionTask?.cancel(); displayProjectionTask = nil
                pendingProjectionSourceSignature = nil
                historyAnchorRestoreTask?.cancel(); historyAnchorRestoreTask = nil
                displayProjectionGeneration &+= 1
            }
        }
        .onDisappear {
            navigationEpoch &+= 1
            navigationTask?.cancel(); navigationTask = nil
            pendingNavigationMessageID = nil
            displayProjectionTask?.cancel()
            displayProjectionTask = nil
            pendingProjectionSourceSignature = nil
            displayProjectionGeneration &+= 1
            historyAnchorRestoreTask?.cancel()
            historyAnchorRestoreTask = nil
        }
        .onChange(of: appKitDetailRevision) { _, _ in
            if let detail = displayedTimelineSnapshot {
                updateCachedDisplayEntries(for: detail)
            }
            restoreMissingHistoryAnchorIfNeeded()
            if displayedSearchTarget != nil { Task { await applySearchTargetIfNeeded() } }
        }
    }

    var body: some View {
        let _ = legacyRevision
        let _ = SessionSwitchTrace.shared.mark(.conversationBody, sessionID: sessionId)
        conversationWithLifecycle
        .onReceive(backendClient.sessionSelectionController.$selectedSessionID.whilePresented(renderInputs == nil && acceptsPresentationUpdates)) { selectedSessionID in
            if renderInputs == nil, selectedSessionID == sessionId { restoreMissingHistoryAnchorIfNeeded() }
        }
        .onReceive(backendClient.$isLoadingDetail.whilePresented(renderInputs == nil && acceptsPresentationUpdates)) { isLoading in
            guard renderInputs == nil, backendClient.selectedSession?.id == sessionId else { return }
            displaysLoadingDetail = isLoading
        }
        .onReceive(timelineHistory.$earlierHistoryLoadStateBySessionID.whilePresented(renderInputs == nil && acceptsPresentationUpdates), perform: receiveHistoryState)
        .onChange(of: renderInputs?.historyState) { _, next in
            guard acceptsPresentationUpdates, let next else { return }
            applyHistoryState(next)
        }
        .onReceive(backendClient.supplementaryDataController.$workspaceRecoveryStatus.whilePresented(renderInputs == nil && acceptsPresentationUpdates)) { status in
            guard renderInputs == nil, backendClient.selectedSession?.id == sessionId else { return }
            displayedWorkspaceRecoveryStatus = status
        }
        .onAppear { reconcileMessageMemoryMarkers() }
        .onDisappear { messageMemoryMarkers.deactivate() }
        .onChange(of: cachedRowsRevision) { _, _ in reconcileMessageMemoryMarkers() }
        .onChange(of: sessionId) { _, _ in reconcileMessageMemoryMarkers() }
        .onChange(of: acceptsPresentationUpdates) { _, _ in reconcileMessageMemoryMarkers() }
        .onChange(of: displayedOnline) { _, _ in reconcileMessageMemoryMarkers() }
        .onReceive(NotificationCenter.default.publisher(for: .messageMemorySourcesChanged).whilePresented(acceptsPresentationUpdates)) { notification in
            guard let change = notification.object as? MessageMemorySourcesChanged else { return }
            messageMemoryMarkers.invalidate(sessionID: change.sessionId, itemIDs: change.itemIds)
        }
        .onReceive(NotificationCenter.default.publisher(for: .messageMemorySourcesNeedRefresh).whilePresented(acceptsPresentationUpdates)) { _ in
            messageMemoryMarkers.invalidate()
        }
        .task(id: displayedSearchTarget?.token) { await applySearchTargetIfNeeded() }
        .onReceive(NotificationCenter.default.publisher(for: .executionChecklistChanged).whilePresented(acceptsPresentationUpdates), perform: receiveChecklistChange)
        .onReceive(NotificationCenter.default.publisher(for: .scrollSessionTimelineToTurn).whilePresented(acceptsPresentationUpdates)) { notification in
            guard allowsPageActions, notification.userInfo?["sessionId"] as? String == sessionId,
                  let turnID = notification.userInfo?["turnId"] as? String else { return }
            scrollTargetTurnID = turnID
            scrollTargetTurnRevision &+= 1
        }
    }

    private func reconcileMessageMemoryMarkers() {
        let rows = cachedSessionId == sessionId ? cachedAppKitRows : []
        messageMemoryMarkers.reconcile(sessionID: sessionId, itemIDs: Set(rows.flatMap(\.memorySourceItemIDs)),
            active: acceptsPresentationUpdates && ChatTimelineFeatureFlags.current.fixtureMode == .disabled,
            online: displayedOnline)
    }

    private func receiveChecklistChange(_ event: Notification) {
        guard acceptsPresentationUpdates, let target = event.object as? String,
              target == (selectedSession?.logicalSessionId ?? selectedSession?.external?.logicalSessionId ?? sessionId)
                  || target == selectedSession?.workerSessionId,
              let next = event.userInfo?["checklist"] as? ConversationExecutionPlan,
              next.matchesChecklistOwner(logicalSessionID: checklistOwner, workerSessionID: selectedSession?.workerSessionId) else { return }
        if next.planId != checklistEventPlan?.planId || next.revision > (checklistEventPlan?.revision ?? -1)
            || (next.revision >= (checklistEventPlan?.revision ?? -1) && next.continuation != checklistEventPlan?.continuation) {
            checklistEventPlan = next
        }
    }

    private func receiveHistoryState(_ states: [String: EarlierHistoryLoadState]) {
        guard renderInputs == nil else { return }
        applyHistoryState(states[sessionId] ?? .idle)
    }
    private func applyHistoryState(_ nextState: EarlierHistoryLoadState) {
        let previousState = earlierHistoryLoadState
        earlierHistoryLoadState = nextState
        let finishedWithoutStructuralAdvance = previousState == .loading && nextState == .idle
        if case .failed = nextState, nextState != previousState {
            historyRequestEpoch &+= 1
        } else if finishedWithoutStructuralAdvance {
            historyRequestEpoch &+= 1
        }
    }

    private var conversationLayout: some View {
        SessionConversationPage {
            conversationTopChrome.overlay(alignment: .bottom) {
                if showsHeader { Divider().allowsHitTesting(false).accessibilityHidden(true) }
            }
        } timeline: { actionsHeight in
            messageViewportBody(bottomClearance: actionsHeight)
        } jump: {
            if viewportState.showsJumpToLatest && (!usesComposerJumpToLatest || !showsWelcome) {
                ConversationJumpToLatestButton(label: L10n("Jump to latest message"),
                    unread: viewportState.hasNewMessagesBelow, action: jumpToLatest)
                    .padding(.bottom, floatingJumpGap)
            }
        } actions: {
            floatingDock
        } editor: {
            inputDock
        }
    }

    private var showsShadowHistoryInline: Bool {
        guard selectedSession?.isCoordinationShadow == true, selectedSession?.archived != true,
              let detail = displayedTimelineSnapshot, detail.hasMoreHistory != true,
              displayedSearchTarget == nil else { return false }
        return detail.items.allSatisfy(CorptieClientCore.ConversationReplyProgressProjection.isCoordinationFailure)
    }

    private func shadowHistory(compact: Bool) -> some View {
        ShadowCoordinationHistory(compact: compact, diagnostics: compact ? [] : displayedTimelineSnapshot?.items ?? [],
            online: displayedOnline, active: acceptsPresentationUpdates, current: selectedSession?.executionTurn) { [sessionId] in
            if ClientWorkspaceScope.isScoped(sessionId) {
                let route = try DesktopSessionSync.workspace(sessionId)
                return try await ClientDetailAPI(transport: route.transport, route: .pairedDevice).coordinationHistory(sessionID: route.owner)
            }
            let transport = try BackendTransport(endpoint: BackendEndpoint(CorptieAppEnvironment.backendBaseURL))
            return try await ClientDetailAPI(transport: transport, route: .desktop).coordinationHistory(sessionID: sessionId)
        }.id(sessionId)
    }

    private func messageViewportBody(bottomClearance: CGFloat) -> some View {
            Group {
                switch contentPhase {
                case .live:
                    if let detail = displayedTimelineSnapshot {
                        Group {
                            if showsShadowHistoryInline {
                                shadowHistory(compact: false)
                                    .modifier(WorkbenchReadingLane())
                                    .padding(.bottom, bottomClearance)
                            } else if showsWelcome {
                                ConversationWelcomeView(
                                    isAssistant: selectedSession?.resolvedSessionKind == .assistantChat,
                                    isFirstRunAssistant: ConversationWelcomePolicy.isFirstRunIntroduction(
                                        detail.items.first, sessionID: sessionId
                                    )
                                )
                                .modifier(WorkbenchReadingLane())
                                .padding(.vertical, WorkbenchStyle.readingInset)
                                .frame(maxWidth: .infinity, maxHeight: .infinity)
                                .padding(.bottom, bottomClearance)
                            } else if shouldRenderDetailMessages {
                                appKitDetailMessages(bottomClearance: bottomClearance)
                            } else {
                                DetailMessagesPlaceholder()
                            }
                        }
                        .onAppear {
                            updateCachedDisplayEntries(for: detail)
                        }
                    }
                case .cached:
                    // Preserve cached messages during SSE reconnects.
                    if shouldRenderDetailMessages {
                        appKitDetailMessages(bottomClearance: bottomClearance)
                    } else {
                        DetailMessagesPlaceholder()
                    }
                case .loading:
                    VStack(spacing: 10) {
                        ProgressView()
                            .controlSize(.small)
                        Text(L10n("Loading Codex thread"))
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(CorptiePalette.secondaryText)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                case .failed:
                    SessionMessageLoadFailureView(
                        error: displayedLoadError
                            ?? displayedLastError
                            ?? L10n("No detail is available for this task."),
                        retry: {
                            guard acceptsPresentationUpdates, let session = selectedSession else { return }
                            Task { await backendClient.reloadSessionMessages(for: session) }
                        }
                    )
                case .empty:
                    VStack(spacing: 10) {
                        ProgressView()
                            .controlSize(.small)
                        DetailMessagesPlaceholder()
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .frame(minWidth: 0, maxWidth: .infinity, minHeight: 0, maxHeight: .infinity)
            .background(WorkbenchStyle.canvas)
//             .overlay(alignment: .leading) {
//                 if !showsWelcome, displayedTimelineSnapshot != nil {
//                     UserMessageNavigationRail(baseURL: backendClient.baseURL, sessionID: sessionId,
//                         active: acceptsPresentationUpdates, residentItems: displayedTimelineSnapshot?.items ?? [], navigate: navigateToUserMessage)
//                         .id(sessionId + ":" + (displayedTimelineSnapshot?.id ?? ""))
//                         .padding(.leading, 2)
//                         .padding(.top, topChromeClearance)
//                         .alert("无法定位消息", isPresented: Binding(get: { navigationError != nil },
//                             set: { if !$0 { navigationError = nil } })) {
//                             Button("好", role: .cancel) { navigationError = nil }
//                         } message: { Text(navigationError ?? "") }
//                 }
//             }
            .alert(L10n("无法定位消息"), isPresented: Binding(get: { navigationError != nil },
                set: { if !$0 { navigationError = nil } })) {
                Button(L10n("好"), role: .cancel) { navigationError = nil }
            } message: { Text(navigationError ?? "") }

    }

    private var floatingDock: some View {
        ConversationToolStrip(sessionID: sessionId, workerSessionID: selectedSession?.workerSessionId,
            scheduledTaskCount: selectedSession?.activeScheduledTaskCount ?? 0,
            errors: cachedSessionId == sessionId ? cachedErrors.records : [],
            connected: displayedOnline && acceptsPresentationUpdates,
            messageQueue: timelineState.messageQueue,
            childProgress: childProgress,
            plan: currentChecklist, hasDeliveries: hasPinnedChecklist && !deliveries.isEmpty,
            delivery: deliveryControl) { panel in
            dockQuickMessages(panel)
        }
        .id(sessionId)
        .modifier(WorkbenchReadingLane())
    }

    private var childProgress: ConversationChildProgress? {
        ConversationChildProgress(activeBatches: activeDelegations, owner: checklistOwner, api: {
            try DesktopSessionSync.detailAPI(for: sessionId)
        }, openArtifact: { AppTabRouter.shared.openResource($0, from: sessionId) },
           openSession: { AppTabRouter.shared.openRelatedSession($0, from: sessionId) })
    }

    private var showsReadinessNotice: Bool {
        displayedOnline
            && pageWorkspaceRecovery?.blocksSessionInput != true
            && selectedSession?.readiness == .notReady
            && selectedSession?.notReadyReason != nil
    }

    private var inputDock: some View {
        ConversationComposerDock {
            sessionReadinessNotice
                .padding(.bottom, showsReadinessNotice ? 6 : 0)
        } composer: {
            sessionComposer
        }
        .inReadingLane(bottomInset: editorBottomInset)
    }

    private var conversationTopChrome: some View {
        VStack(alignment: .leading, spacing: presentation == .workspaceCard ? 6 : 12) {
            if showsHeader { conversationHeader }
            if selectedSession?.isCoordinationShadow == true, selectedSession?.archived != true,
               displayedTimelineSnapshot != nil, !showsShadowHistoryInline {
                shadowHistory(compact: true)
            }
            if let inputs = renderInputs {
                SearchMessageNavigationSurface(sessionID: inputs.scope.sessionID,
                    target: inputs.searchTarget, matches: inputs.searchMatches) { delta in
                    guard inputs.actionSession(generation: inputs.activity.generation) != nil else { return }
                    UnifiedSearchNavigation.shared.step(delta)
                }
            }
            backendConnectionBanner
            if let recovery = pageWorkspaceRecovery, recovery.orphaned {
                OrphanedWorkspaceRecoveryView(status: recovery, sessionID: sessionId)
            }
        }
    }

    private var floatingJumpGap: CGFloat { hasPinnedChecklist ? 8 : 0 }

    private var quickMessageTarget: TaskSession? {
        guard pageWorkspaceRecovery?.blocksSessionInput != true,
              let session = selectedSession, session.archived != true,
              !(renderInputs?.sendingMessage ?? backendClient.isSendingMessage(in: session.id)),
              ComposerSendPolicy.canSend(session: session, sessionId: sessionId,
                  backendClient: backendClient, renderInputs: renderInputs) else { return nil }
        return session
    }

    private func dockQuickMessages(_ panel: ConversationQuickPanel) -> some View {
        MacComposerQuickMessages(panel: panel, host: backendClient.baseURL.absoluteString, sessionID: sessionId,
            workerSessionID: selectedSession?.workerSessionId, online: displayedOnline,
            refreshRevision: renderInputs?.quickMessageRevision ?? quickMessagePresentation.refreshRevision,
            enabled: quickMessageTarget != nil,
            cache: quickMessageCache,
            activity: renderInputs?.activity, load: { try await backendClient.quickMessages(for: sessionId) }) { text in
            guard let session = quickMessageTarget, !backendClient.isSendingMessage(in: session.id) else { return }
            if backendClient.sendMessage(text, to: session, onSuccess: {
                if let renderInputs { renderInputs.didSendMessage() }
                else { quickMessagePresentation.refreshRevision &+= 1 }
            }), acceptsPresentationUpdates { hasSubmittedMessage = true }
        }
    }

    @ViewBuilder private var conversationHeader: some View {
        if let renderInputs {
            SessionConversationHeaderSurface(inputs: renderInputs, backendClient: backendClient)
        } else {
            DetailHeaderView(session: selectedSession, historicalWorkspacePath: displayedTimelineSnapshot?.cwd)
        }
    }

    private var currentSessionDisplayEntries: [ChatDisplayEntry] {
        guard cachedSessionId == sessionId else {
            return cachedDisplayProjection?.displayEntries ?? []
        }
        return cachedDisplayEntries
    }

    private func appKitDetailMessages(bottomClearance: CGFloat) -> some View {
        let displayEntries = currentSessionDisplayEntries
        let sourceRows = cachedSessionId == sessionId && cachedAppKitRows.count == displayEntries.count
            ? cachedChecklistDock.timelineRows
            : ConversationChecklistDockProjection(rows: preparedAppKitRows(displayEntries, cache: cachedDisplayProjection)).timelineRows
        let rows = dismissedDeliveryNoticeIDs.isEmpty ? sourceRows : sourceRows.filter {
            $0.coordinationEvent?.kind != "delivery" || !dismissedDeliveryNoticeIDs.contains($0.id)
        }
        return VStack(alignment: .leading, spacing: 6) {
            AppKitChatTimelineView(
                sessionID: sessionId,
                rows: rows,
                scrollToBottomRevision: appKitScrollToBottomRevision,
                projectionSource: cachedDetailSourceSignature,
                visibleCheck: searchRowID == nil && requestedRestorationAnchorRowID == nil
                    && cachedSessionId == sessionId && cachedDetailSourceSignature == appKitDetailRevision
                    ? visibleTimelineCheck : nil,
                contentRevision: searchRowID == nil && cachedSessionId == sessionId && cachedAppKitRows.count == displayEntries.count ? cachedRowsRevision : nil,
                streamingTailRevision: dismissedDeliveryNoticeIDs.isEmpty ? streamingTailRevision : nil,
                streamingTailBaseRevision: dismissedDeliveryNoticeIDs.isEmpty ? streamingTailBaseRevision : nil,
                memoryMarkerCounts: messageMemoryMarkers.counts(for: sessionId),
                renderInputs: renderInputs,
                baseDirectory: displayedTimelineSnapshot?.cwd,
                canAdvanceProcessClock: displayedOnline && (renderInputs?.activity.isActive ?? true)
                    && selectedSession?.executionTaskStatus == .running,
                followsLatest: followsLatestBinding,
                onToggleExpansion: toggleNativeProcessExpansion,
                onAction: performNativeTimelineAction,
                onNearTop: loadEarlierMessagesIfNeeded,
                hasMoreHistory: selectedSession != nil && (displayedTimelineSnapshot?.hasMoreHistory == true
                    || cachedTotalDisplayEntryCount > cachedVisibleMessageLimit),
                onUnderfilledHistory: loadEarlierMessagesForUnderfilledViewport,
                initialPosition: effectiveInitialTimelinePosition,
                onPositionChange: { position in
                    guard acceptsPresentationUpdates else { onTimelinePositionChange(position); return }
                    let hadRestorationAnchor = requestedRestorationAnchorRowID != nil
                    timelineRestorationIntent.observeViewport(position)
                    if hadRestorationAnchor && requestedRestorationAnchorRowID == nil {
                        refreshAfterRestorationAnchorRelinquished()
                    }
                    onTimelinePositionChange(position)
                },
                searchRowID: searchRowID,
                searchRowRevision: searchRowRevision,
                navigationRowID: navigationRowID,
                navigationRevision: navigationRevision,
                scrollToTurnID: scrollTargetTurnID,
                scrollToTurnRevision: scrollTargetTurnRevision,
                historyRequestEpoch: historyRequestEpoch,
                topClearance: topChromeClearance,
                bottomClearance: bottomClearance,
                reservesVerticalScrollerGutter: true,
                trailingScrollerExtension: 0,
                centersReadingLane: true,
                awaitsFirstSubmission: renderInputs?.window != .detached && SessionViewportController.shared.pendingCreationSessionID == sessionId,
                onFirstSubmissionPositioned: {
                    if SessionViewportController.shared.pendingCreationSessionID == sessionId {
                        SessionViewportController.shared.pendingCreationSessionID = nil
                    }
                }
            )

            .modifier(WorkbenchTimelineViewport())
            .onReceive(NotificationCenter.default.publisher(for: RemoteMessageFile.requested).whilePresented(acceptsPresentationUpdates)) { event in
                guard let file = event.object as? RemoteMessageFile, file.sessionID == sessionId,
                      acceptsPresentationUpdates, messageFile == nil else { return }
                messageFile = file
            }
            .sheet(item: $messageFile) { file in
                SessionFilePreview {
                    let route = try await DesktopSessionSync.route(file.sessionID)
                    return try await ClientSessionAPI(transport: route.transport).messageFile(
                        sessionId: route.owner, itemId: file.itemID, path: file.path)
                }
            }
            .onChange(of: sessionId) { _, _ in messageFile = nil }
            .onChange(of: acceptsPresentationUpdates) { _, active in if !active { messageFile = nil } }
            .sheet(item: $pendingFork) { selection in
                SessionForkSheet(selection: selection, backendClient: backendClient)
            }
            .onChange(of: selectedSession?.actions?.fork?.available) { _, _ in
                guard cachedSessionId == sessionId else { return }
                let entries = Dictionary(
                    cachedDisplayEntries.map { ($0.id, $0) },
                    uniquingKeysWith: { _, latest in latest }
                )
                cachedAppKitRows = cachedAppKitRows.map { old in
                    guard let entry = entries[old.id] else { return old }
                    let itemID = forkItemID(for: entry)
                    let unavailableReason = nativeRowBuilder.forkUnavailableReason(for: entry)
                    guard old.forkItemID != itemID || old.forkUnavailableReason != unavailableReason else { return old }
                    var row = old
                    row.forkItemID = itemID
                    row.forkUnavailableReason = unavailableReason
                    row.contentRevision = appKitContentRevision(entry, expandedTurnIds: expandedProcessTurnIds)
                    return row
                }
            }
            .onAppear {
                timelineState.setProtectsHistoryWindow(!viewportState.followsLatest || requestedRestorationAnchorRowID != nil)
                if let currentDetail = displayedTimelineSnapshot {
                    updateCachedDisplayEntries(for: currentDetail)
                }
            }
            .onChange(of: locale.identifier, initial: true) { _, _ in
                // Rebuild localized event presentation on the rare language change,
                // preserving message identity and the current viewport.
                cachedAppKitRows = preparedAppKitRows(cachedDisplayEntries, cache: cachedDisplayProjection)
                let language = AppLanguageController.shared.languageCode
                guard cachedAppKitRows.contains(where: {
                    $0.nativeStyle == .process && $0.processLanguageCode != language
                }) else { return }
                // Language changes are rare. Invalidate only process labels;
                // do not reproject history or install a per-row observer.
                cachedAppKitRows = cachedAppKitRows.map { old in
                    guard old.nativeStyle == .process, old.processLanguageCode != language else { return old }
                    var row = old
                    row.processLanguageCode = language
                    var revision = Hasher()
                    revision.combine(old.contentRevision)
                    revision.combine(language)
                    row.contentRevision = revision.finalize()
                    return row
                }
            }
            .onReceive(NotificationCenter.default.publisher(for: .sessionTimelineSubmissionAccepted).whilePresented(acceptsPresentationUpdates)) { notification in
                guard notification.object as? String == sessionId else { return }
                if viewportState.followsLatest {
                    timelineState.setProtectsHistoryWindow(false)
                    timelineRestorationIntent.clearAnchor()
                    refreshAfterRestorationAnchorRelinquished()
                }
            }
            .onChange(of: latestTimelineContentRevision) { _, _ in
                _ = viewportState.timelineTailDidChange()
            }
            .onChange(of: viewportState.followsLatest) { _, followsLatest in
                timelineState.setProtectsHistoryWindow(!followsLatest)
                if followsLatest {
                    relinquishRestorationAnchorIfNeeded()
                }
            }
        }
    }

    private var usesComposerJumpToLatest: Bool {
        displayedOnline && pageWorkspaceRecovery?.blocksSessionInput != true
    }

    private var composerJumpToLatestAction: (() -> Void)? {
        usesComposerJumpToLatest && viewportState.showsJumpToLatest ? { jumpToLatest() } : nil
    }

    private func jumpToLatest() {
        lastUnderfillCursor = nil
        timelineState.setProtectsHistoryWindow(false)
        timelineRestorationIntent.clearAnchor()
        viewportState.jumpToLatest()
        if let currentDetail = displayedTimelineSnapshot {
            updateCachedDisplayEntries(for: currentDetail)
        }
        appKitScrollToBottomRevision &+= 1
    }

    private var appKitDetailRevision: String {
        // Layout reevaluations read scalar state, never message contents.
        let revision = renderInputs?.detailPresentationRevision ?? timelineState.presentationRevision
        return "\(sessionId)|\(revision)|\(visibleMessageLimit)|\(requestedRestorationAnchorRowID ?? "latest")"
    }

    private var followsLatestBinding: Binding<Bool> {
        Binding(
            get: { viewportState.followsLatest },
            set: { viewportState.setFollowsLatest($0) }
        )
    }

    private var effectiveInitialTimelinePosition: AppKitChatTimelinePosition? {
        guard let restorationTimelinePosition,
              !restorationTimelinePosition.followsLatest else {
            return nil
        }
        if currentSessionDisplayEntries.contains(where: { $0.id == restorationTimelinePosition.rowID }) {
            return restorationTimelinePosition
        }
        if let process = ConversationReplyProgressProjection.containingRow(
            forRowID: restorationTimelinePosition.rowID, in: currentSessionDisplayEntries) {
            return .init(rowID: process.id, offset: 0, absoluteScrollY: restorationTimelinePosition.absoluteScrollY,
                followsLatest: false)
        }
        return nil
    }

    /// Only tail mutations represent content arriving below the reader. A
    /// history prepend changes the full detail revision but leaves this value
    /// unchanged, so loading older messages does not create a false unread cue.
    private var latestTimelineContentRevision: String {
        renderInputs?.detailTailContentRevision ?? timelineState.tailContentRevision
    }

    private func appKitRow(
        _ entry: ChatDisplayEntry,
        expansionSnapshot: Set<String>? = nil,
        builder: ConversationNativeRowBuilder? = nil
    ) -> AppKitChatTimelineRow {
        let trace = SessionSwitchTrace.shared.start(.rowMapping, sessionID: sessionId)
        defer { SessionSwitchTrace.shared.finish(trace) }
        let expandedTurnIds = expansionSnapshot ?? expandedProcessTurnIds
        var row = (builder ?? nativeRowBuilder).nativeAppKitRow(entry, expandedTurnIds: expandedTurnIds)
        row.isWorkspaceCard = presentation == .workspaceCard
        row.sessionID = sessionId
        return row
    }

    /// All warm restore/body consumers share the same bounded value projection.
    /// This mutates no SwiftUI state and stores no View, coordinator or callback.
    private func preparedAppKitRows(_ entries: [ChatDisplayEntry], cache: DetailDisplayCache?,
                                   expansionSnapshot: Set<String>? = nil) -> [AppKitChatTimelineRow] {
        var builder = nativeRowBuilder
        builder.replyQuestions = Dictionary(entries.compactMap { entry in
            guard case .message(let item) = entry.kind, item.type == "userMessage" else { return nil }
            return (item.id, String((item.presentationText ?? item.text).prefix(180)))
        }, uniquingKeysWith: { _, latest in latest })
        let expanded = expansionSnapshot ?? expandedProcessTurnIds
        let context = PreparedRowsContext(
            signature: cache?.signature ?? cachedItemsSignature,
            sourceSignature: cache?.sourceSignature ?? cachedDetailSourceSignature,
            entryIDs: entries.map(\.id), entryItems: entries.map { entry in
                switch entry.kind {
                case .message: return entry.messageItems
                case .process(_, let items): return items
                }
            }, expandedTurnIDs: expanded,
            localeID: locale.identifier, languageCode: AppLanguageController.shared.languageCode,
            isWorkspaceCard: presentation == .workspaceCard,
            sessionTitle: builder.sessionTitle, workingDirectory: builder.workingDirectory,
            allowsFork: builder.allowsFork, forkUnavailableReason: builder.forkUnavailableReason,
            executionTurn: builder.executionTurn, replyIdentity: builder.replyIdentity,
            processReplyCompleted: entries.map(\.processReplyCompleted),
            processReplyStates: entries.map(\.processReplyState))
        if let rows = presentationCache.preparedRows(for: sessionId, context: context) { return rows }
        let rows = builder.applyingReplyIdentity(to: entries.map {
            appKitRow($0, expansionSnapshot: expanded, builder: builder)
        }, entries: entries)
        // No source means a transitional projection: render it, but never
        // retain it under a source identity belonging to another Session.
        if let cache, cache.sessionId == sessionId, cache.displayEntries.map(\.id) == context.entryIDs {
            presentationCache.storePreparedRows(rows, for: sessionId, context: context, sourceItems: cache.displayItems)
        }
        return rows
    }

    private var nativeRowBuilder: ConversationNativeRowBuilder {
        let imageOwner = selectedSession?.logicalSessionId ?? selectedSession?.external?.logicalSessionId ?? sessionId
        return ConversationNativeRowBuilder(
            sessionTitle: displayedTimelineSnapshot?.title ?? selectedSession?.title,
            workingDirectory: displayedTimelineSnapshot?.cwd,
            allowsFork: selectedSession?.actions?.fork?.available == true,
            forkUnavailableReason: forkUnavailableReason,
            imageURL: { [backendClient] path in
                backendClient.chatImageURL(sessionID: imageOwner, managedPath: path)
            }, executionTurn: selectedSession?.executionTurn, replyIdentity: replyIdentity
        )
    }

    private var replyIdentity: ConversationReplyIdentity? {
        guard let session = selectedSession else { return nil }
        let remote = ClientWorkspaceScope.isScoped(session.id)
        let roles = renderInputs?.roles ?? (remote ? [] : EntityAPIClient.shared.roles)
        let agent = roles.first { $0.roleId == session.roleId }
        let providers = renderInputs?.providers ?? (remote ? [] : backendClient.modelCatalog.agentProviders)
        return ConversationReplyIdentity(roleID: session.workspaceConfiguration?.roleId ?? agent?.roleId ?? session.roleId ?? session.id,
            name: session.workspaceConfiguration?.roleName ?? agent?.name ?? L10n("BOT"), avatarPath: agent?.resolvedAvatarPath,
            providerLabel: sessionProviderIdentityLabel(
                providerIdentity: session.external?.provider,
                legacyAgentLabel: session.agent, providers: providers),
            providerIconAsset: ProviderBrandIcon.assetName(
                for: session.external?.provider ?? session.agent, providers: providers))
    }

    private var forkUnavailableReason: String? {
        guard let action = selectedSession?.actions?.fork, action.available == false else { return nil }
        switch action.reason {
        case "SESSION_KIND_UNSUPPORTED": return L10n("Project Chat does not support conversation branching.")
        case "CAPABILITY_UNSUPPORTED": return L10n("The current Provider does not support native conversation branching.")
        case "SESSION_BUSY": return L10n("Wait for the current turn to finish before creating a branch.")
        default: return nil
        }
    }

    private func nativeAppKitRow(
        _ entry: ChatDisplayEntry,
        expandedTurnIds: Set<String>
    ) -> AppKitChatTimelineRow {
        nativeRowBuilder.nativeAppKitRow(entry, expandedTurnIds: expandedTurnIds)
    }

    private func forkItemID(for entry: ChatDisplayEntry) -> String? {
        nativeRowBuilder.forkItemID(for: entry)
    }

    private func toggleNativeProcessExpansion(_ turnId: String) {
        // AppKit owns the row geometry. A SwiftUI transition would put hosted
        // content and the enclosing row on different layout clocks.
        if turnId.hasPrefix("automation-") || turnId.hasPrefix("scheduled-trigger:"),
           let index = cachedAppKitRows.firstIndex(where: { row in
               row.automationDisclosure?.control.key == turnId ||
                   row.automationDisclosure?.children.contains { $0.expandableTurnId == turnId } == true
           }), cachedDisplayEntries.indices.contains(index), let group = cachedDisplayEntries[index].automationGroup {
            var expanded = expandedProcessTurnIds
            group.toggle(turnId, in: &expanded)
            applyAutomationDisclosure(expanded, at: index)
            return
        }
        setProcessExpansion(!expandedProcessTurnIds.contains(turnId), for: turnId)
        if turnId.hasPrefix("scheduled-trigger:"), let index = cachedDisclosureRowIndices[turnId],
           cachedAppKitRows.indices.contains(index), cachedAppKitRows[index].scheduledTrigger != nil {
            if expandedProcessTurnIds.contains(turnId) { presentationState.automationDisclosures.insert(turnId) }
            else { presentationState.automationDisclosures.remove(turnId) }
        }
    }

    private func applyAutomationDisclosure(_ expanded: Set<String>, at index: Int?) {
        let added = expanded.subtracting(expandedProcessTurnIds)
        presentationState.automationDisclosures.subtract(expandedProcessTurnIds.subtracting(expanded))
        presentationState.automationDisclosures.formUnion(added)
        expandedProcessTurnIds = expanded
        guard let index, cachedAppKitRows.indices.contains(index), cachedDisplayEntries.indices.contains(index),
              cachedDisplayEntries[index].automationGroup != nil else { return }
        let row = appKitRow(cachedDisplayEntries[index], expansionSnapshot: expanded)
        updatingDisclosureRow = true
        cachedAppKitRows[index] = row
        if let position = cachedChecklistDock.timelineIndexByRowID[row.id] {
            cachedChecklistDock.timelineRows[position] = row
        }
        updatingDisclosureRow = false
    }

    private func preserveAutomationDisclosure(in entries: [ChatDisplayEntry]) {
        guard cachedSessionId == sessionId, !presentationState.automationDisclosures.isEmpty else { return }
        let expanded = ConversationAutomationGroup.preservingDisclosure(expandedProcessTurnIds,
            from: cachedDisplayEntries, to: entries)
        if expanded != expandedProcessTurnIds { applyAutomationDisclosure(expanded, at: nil) }
    }

    private func revealAutomation(_ id: String, in group: ConversationAutomationGroup<CodexThreadItem>) -> String? {
        var expanded = expandedProcessTurnIds
        guard let destination = group.reveal(id, in: &expanded) else { return nil }
        let index = cachedDisplayEntries.firstIndex { $0.automationGroup?.key == group.key }
        applyAutomationDisclosure(expanded, at: index)
        return destination
    }

    private func performNativeTimelineAction(_ action: AppKitChatTimelineRow.Action) {
        if case .dismissDeliveryNotice(let rowID) = action.kind {
            if dismissedDeliveryNoticeIDs.insert(rowID).inserted { cachedRowsRevision &+= 1 }
            return
        }
        guard allowsPageActions else { return }
        switch action.kind {
        case .dismissDeliveryNotice:
            break
        case .withdrawMessage(let messageID):
            guard selectedSession != nil, withdrawingMessageIDs.insert(messageID).inserted else { return }
            Task {
                defer { withdrawingMessageIDs.remove(messageID) }
                do {
                    try await backendClient.withdrawMessage(sessionID: sessionId, messageID: messageID)
                } catch { backendClient.reportConversationFailure(error.localizedDescription, sessionID: sessionId) }
            }
        case .editWithdrawnMessage(let messageID):
            guard let target = selectedSession else { return }
            let existing = detailForTimelineAction()?.items.first { $0.id == messageID }?.withdrawnMessage
            Task {
                do {
                    let message: WithdrawnUserMessage
                    if let existing { message = existing }
                    else {
                        // The public timeline only exposes the withdrawal marker.
                        // Read editable content from the owning host only on explicit user action.
                        message = try await backendClient.withdrawnMessage(sessionID: target.id, messageID: messageID)
                    }
                    guard acceptsPresentationUpdates, selectedSession?.id == target.id else { return }
                    let draft = composerDraftRepository.draft(for: target.id)
                    guard draft.restoreWithdrawnMessage(id: messageID, message: message) else {
                        throw BackendError.message("图片总数超过 8 张，请先处理当前草稿的图片，再编辑已撤回消息。")
                    }
                    composerDraftRepository.requestFocus(for: target.id)
                } catch { backendClient.reportConversationFailure(error.localizedDescription, sessionID: sessionId) }
            }
        case .deleteUnreceivedMessage(let messageID):
            let alert = NSAlert()
            alert.messageText = "删除这条消息？"
            alert.informativeText = "仅能删除确认未交给模型的消息。删除后所有设备都会移除，无法恢复。"
            alert.addButton(withTitle: "删除")
            alert.addButton(withTitle: "取消")
            guard alert.runModal() == .alertFirstButtonReturn else { return }
            Task {
                do { try await backendClient.deleteUnreceivedMessage(sessionID: sessionId, messageID: messageID) }
                catch { backendClient.reportConversationFailure(error.localizedDescription, sessionID: sessionId) }
                if let session = selectedSession { await backendClient.reloadSessionMessages(for: session) }
            }
        case .endReceiptWait(let taskID):
            Task {
                do { try await backendClient.endReceiptWait(sessionID: sessionId, taskID: taskID) }
                catch { backendClient.reportConversationFailure(error.localizedDescription, sessionID: sessionId) }
                if let session = selectedSession { await backendClient.reloadSessionMessages(for: session) }
            }
        case .cancelQueuedMessage(let taskID):
            Task {
                do {
                    try await backendClient.cancelQueuedMessage(sessionID: sessionId, taskID: taskID)
                } catch {
                    backendClient.reportConversationFailure(error.localizedDescription, sessionID: sessionId)
                }
                if let session = selectedSession { await backendClient.reloadSessionMessages(for: session) }
            }
        case .openMessageMemories(let itemID):
            AppTabRouter.shared.openMessageMemories(sessionID: sessionId, itemID: itemID)
        case .locateMessage(let messageID):
            navigateToUserMessage(messageID)
        case .toggleMessageExpansion(let id):
            toggleNativeProcessExpansion(id)
        case .forkMessage(let itemID):
            pendingFork = SessionForkSelection(sessionID: sessionId, itemID: itemID)
        case .codexApproval(let option):
            if let selectedSession { backendClient.respondToCodexApproval(option: option, to: selectedSession) }
        case .sendMessage(let message):
            guard let selectedSession else { return }
            _ = backendClient.sendMessage(message, to: selectedSession)
        case .collaborationConfirmation(let id, let approve):
            backendClient.respondToCollaborationConfirmation(confirmationId: id, approve: approve, in: selectedSession)
        case .reviewChanges(let turnID):
            Task { _ = await backendClient.reviewTurnChanges(sessionId: sessionId, turnId: turnID) }
        case .undoChanges(let turnID):
            Task { _ = await backendClient.undoTurnChanges(sessionId: sessionId, turnId: turnID) }
        }
    }

    func appKitContentRevision(
        _ entry: ChatDisplayEntry,
        expandedTurnIds: Set<String>
    ) -> Int {
        nativeRowBuilder.appKitContentRevision(entry, expandedTurnIds: expandedTurnIds)
    }

    private func setProcessExpansion(_ isExpanded: Bool, for turnId: String) {
        let wasExpanded = expandedProcessTurnIds.contains(turnId)
        guard wasExpanded != isExpanded else { return }
        var nextExpandedTurnIds = expandedProcessTurnIds
        if isExpanded {
            nextExpandedTurnIds.insert(turnId)
        } else {
            nextExpandedTurnIds.remove(turnId)
        }
        expandedProcessTurnIds = nextExpandedTurnIds

        if let index = cachedDisclosureRowIndices[turnId], cachedAppKitRows.indices.contains(index),
           cachedAppKitRows[index].executionPlan?.isExecutionChecklist == true ||
            (cachedAppKitRows[index].processCount != nil && !cachedAppKitRows[index].processSteps.isEmpty &&
             cachedAppKitRows[index].images.isEmpty) {
            // The index and both heights were prepared with the data. Expanding
            // a checklist never reprojects the other messages or reads storage.
            var row = cachedAppKitRows[index]
            row.isExpanded = isExpanded
            row.contentRevision &+= 1
            updatingDisclosureRow = true
            cachedAppKitRows[index] = row
            if let timelineIndex = cachedChecklistDock.timelineIndexByRowID[row.id] {
                cachedChecklistDock.timelineRows[timelineIndex] = row
            }
            updatingDisclosureRow = false
            return
        }

        // Rebuild the immutable native row projection with a new content
        // revision so NSTableView remeasures only the expanded process row.
        cachedAppKitRows = preparedAppKitRows(cachedDisplayEntries,
            cache: cachedDisplayProjection, expansionSnapshot: nextExpandedTurnIds)
    }

    // 微信/Discord 式「上滑到顶自动加载」：先展开已加载窗口，窗口耗尽后再补拉。
    private func loadEarlierMessagesIfNeeded() {
        loadEarlierMessages(preservingLatestFollow: false)
    }

    private func loadEarlierMessagesForUnderfilledViewport() {
        loadEarlierMessages(preservingLatestFollow: true)
    }

    private func loadEarlierMessages(preservingLatestFollow: Bool) {
        guard let detail = displayedTimelineSnapshot,
              let session = selectedSession else { return }
        if preservingLatestFollow {
            guard acceptsPresentationUpdates, viewportState.followsLatest,
                  requestedRestorationAnchorRowID == nil, cachedSessionId == session.id,
                  visibleMessageLimit == cachedVisibleMessageLimit else { return }
        }
        let visibleWeight = cachedDisplayEntries.reduce(0) { $0 + $1.transcriptWeight }
        let hiddenCount = max(0, cachedTotalDisplayEntryCount - visibleWeight)
        if hiddenCount > 0 {
            viewportState.prepareForHistoryPrepend(preservingLatestFollow: preservingLatestFollow)
            ChatPerformanceRecorder.shared.increment(.historyPrepends)
            ChatPerformanceTrace.event("timeline.history.prepend", value: min(100, hiddenCount))
            visibleMessageLimit += 100
            updateCachedDisplayEntries(for: detail)
        } else if detail.hasMoreHistory == true {
            // Reserve a presentation page before awaiting the request. A
            // merged detail can publish while a scrollbar mouse-down is
            // still active; the old bounded tail would otherwise keep the
            // prepended rows hidden until a Session switch rebuilt it.
            guard pendingHistoryPageSessionID != session.id else { return }
            if preservingLatestFollow {
                // Local compaction sets hasMoreHistory even after sync has
                // delivered its first page. Only request a real, new cursor.
                let cursor = timelineState.syncRevision == nil
                    ? timelineState.detail.flatMap { SessionHistoryPageMerger.oldestHistoryItem(in: $0.items)?.id }
                    : timelineState.syncBefore
                guard let cursor, cursor != lastUnderfillCursor, earlierHistoryLoadState == .idle else { return }
                lastUnderfillCursor = cursor
            }
            viewportState.prepareForHistoryPrepend(preservingLatestFollow: preservingLatestFollow)
            pendingHistoryPageSessionID = session.id
            let previousVisibleMessageLimit = visibleMessageLimit
            visibleMessageLimit += 100
            Task { @MainActor in
                let selectionGeneration = backendClient.selectionGenerationToken(for: sessionId)
                let result = await backendClient.loadEarlierMessages(
                    for: session,
                    expectedSelectionGeneration: selectionGeneration,
                    protectsHistoryWindow: !preservingLatestFollow
                )
                guard pendingHistoryPageSessionID == session.id else { return }
                pendingHistoryPageSessionID = nil
                if case .failed = result {
                    visibleMessageLimit = previousVisibleMessageLimit
                    if let current = displayedTimelineSnapshot {
                        updateCachedDisplayEntries(for: current)
                    }
                }
            }
        }
    }

    private func navigateToUserMessage(_ messageID: String) {
        pendingNavigationMessageID = messageID
        guard navigationTask == nil else { return }
        navigationEpoch &+= 1
        let epoch = navigationEpoch
        navigationTask = Task { @MainActor in
            defer { if navigationEpoch == epoch { navigationTask = nil } }
            while let requested = pendingNavigationMessageID {
                pendingNavigationMessageID = nil
                guard !Task.isCancelled, navigationEpoch == epoch, acceptsPresentationUpdates,
                      let session = selectedSession, session.id == sessionId, allowsPageActions else { return }
                let generation = renderInputs?.window == .detached ? nil : backendClient.selectionGenerationToken(for: sessionId)
                guard generation != nil || renderInputs?.window == .detached else { return }
                let rowID = "message:" + requested
                let result = await backendClient.loadTimelineWindow(for: session, anchorRowID: rowID,
                    expectedSelectionGeneration: generation, retainedTailLimit: 240,
                    acceptsResult: { navigationEpoch == epoch && pendingNavigationMessageID == nil && acceptsPresentationUpdates && !Task.isCancelled })
                guard !Task.isCancelled, acceptsPresentationUpdates, allowsPageActions,
                      renderInputs?.window == .detached || backendClient.selectedSession?.id == sessionId else { return }
                // Coalesce rapid clicks: an older load must not move the viewport.
                if pendingNavigationMessageID != nil { continue }
                guard result == .found, let detail = detailForTimelineAction() else {
                    navigationError = result == .missing ? "这条消息已不存在。" : "暂时无法定位这条消息，请重试。"
                    continue
                }
                var destination = rowID
                if detail.items.contains(where: { $0.id == requested && $0.isAutomationReceipt }),
                   let group = ConversationAutomationGroup.grouping(makeChatDisplayEntries(from: detail.items))
                    .first(where: { $0.automationGroup?.contains(rowID: rowID) == true })?.automationGroup {
                    destination = revealAutomation(requested, in: group) ?? rowID
                }
                timelineRestorationIntent.reset(initialPosition: .init(rowID: rowID, offset: 0,
                    absoluteScrollY: 0, followsLatest: false))
                updateCachedDisplayEntries(for: detail)
                navigationRowID = destination
                navigationRevision &+= 1
            }
        }
    }

    private func applySearchTargetIfNeeded() async {
        guard acceptsPresentationUpdates, let target = displayedSearchTarget, target.sessionID == sessionId,
              appliedSearchToken != target.token, loadingSearchToken == nil,
              let session = backendClient.selectedSession, session.id == sessionId,
              displayedTimelineSnapshot != nil,
              let generation = backendClient.selectionGenerationToken(for: sessionId) else { return }
        loadingSearchToken = target.token
        defer {
            loadingSearchToken = nil
            if searchNavigation.target?.token != target.token {
                Task { await applySearchTargetIfNeeded() }
            }
        }
        let rowID = "message:" + target.messageID
        let result = await backendClient.loadTimelineWindow(for: session, anchorRowID: rowID,
                                                            expectedSelectionGeneration: generation)
        guard !Task.isCancelled, searchNavigation.target == target,
              backendClient.selectedSession?.id == sessionId else { return }
        appliedSearchToken = target.token
        guard result == .found, let detail = detailForTimelineAction() else {
            searchNavigation.error = L10n(result == .missing ? "This message no longer exists." : "Could not locate this message. Try again.")
            return
        }
        let projected = ConversationReplyProgressProjection.entries(
            ConversationAutomationGroup.grouping(makeChatDisplayEntries(from: detail.items)))
        let group = ConversationReplyProgressProjection.containingRow(forRowID: rowID, in: projected)
        let destinationRowID = group?.id ?? rowID
        let receiptTarget = group?.automationGroup.flatMap { revealAutomation(target.messageID, in: $0) }
        if let group, group.isProcessGroup {
            let turn = ConversationExecutionTurn.resolve(group, current: nativeRowBuilder.executionTurn)
            expandedProcessTurnIds.insert(group.processDisclosureID(resolvedTurn: turn))
        } else if let first = group?.coordinationFailures.first {
            expandedProcessTurnIds.insert(CoordinationSummaryContent.expansionID(for: first.id))
        }
        let position = AppKitChatTimelinePosition(rowID: destinationRowID, offset: 0, absoluteScrollY: 0, followsLatest: false)
        timelineRestorationIntent.reset(initialPosition: position)
        updateCachedDisplayEntries(for: detail)
        searchRowID = receiptTarget ?? destinationRowID
        searchRowRevision &+= 1
    }

    private func restoreMissingHistoryAnchorIfNeeded() {
        guard acceptsPresentationUpdates else { return }
        guard historyAnchorRestoreTask == nil,
              let anchorRowID = requestedRestorationAnchorRowID,
              !cachedDisplayEntries.contains(where: { $0.id == anchorRowID }),
              let detail = displayedTimelineSnapshot else { return }

        if timelineContains(rowID: anchorRowID, in: detail.items) {
            updateCachedDisplayEntries(for: detail)
            return
        }
        guard detail.hasMoreHistory == true,
              let session = selectedSession else {
            // A deleted/invalid anchor degrades directly to latest. Reusing
            // the old absolute Y against a different row set is what caused
            // the visible jump to unrelated historical content.
            timelineRestorationIntent.clearAnchor()
            updateCachedDisplayEntries(for: detail)
            return
        }

        let pageGeneration = renderInputs?.activity.generation
        historyAnchorRestoreTask = Task { @MainActor in
            defer { historyAnchorRestoreTask = nil }
            let selectionGeneration = backendClient.selectionGenerationToken(for: sessionId)
            let result = await backendClient.loadTimelineWindow(
                for: session,
                anchorRowID: anchorRowID,
                expectedSelectionGeneration: selectionGeneration
            )
            guard !Task.isCancelled, acceptsPresentationUpdates,
                  pageGeneration == nil || renderInputs?.actionSession(generation: pageGeneration!) != nil,
                  selectedSession.map({ SessionTimelineBindingReconciler.sameRoute($0, session) }) == true,
                  let current = detailForTimelineAction() else { return }
            if result != .found || !timelineContains(rowID: anchorRowID, in: current.items) {
                timelineRestorationIntent.clearAnchor()
            }
            updateCachedDisplayEntries(for: current)
        }
    }

    private func relinquishRestorationAnchorIfNeeded() {
        guard requestedRestorationAnchorRowID != nil else { return }
        timelineRestorationIntent.clearAnchor()
        refreshAfterRestorationAnchorRelinquished()
    }

    private func refreshAfterRestorationAnchorRelinquished() {
        historyAnchorRestoreTask?.cancel()
        historyAnchorRestoreTask = nil
        if let detail = displayedTimelineSnapshot {
            updateCachedDisplayEntries(for: detail)
        }
    }

    private func timelineContains(rowID: String, in items: [CodexThreadItem]) -> Bool {
        if rowID.hasPrefix("message:") {
            let itemID = String(rowID.dropFirst("message:".count))
            return items.contains { $0.id == itemID }
        }
        if rowID.hasPrefix("process:") {
            let turnID = String(rowID.dropFirst("process:".count))
            return items.contains { $0.turnId == turnID }
        }
        return false
    }

    private func reconcileVisibleTimeline() {
        guard acceptsPresentationUpdates else { return }
        renderInputs?.reconcileVisibleTimeline()
        if let detail = displayedTimelineSnapshot { updateCachedDisplayEntries(for: detail) }
        visibleTimelineCheck &+= 1
    }

    private func updateCachedDisplayEntries(for detail: SessionTimelineSnapshot) {
        guard acceptsPresentationUpdates else { return }
        let sourceSignature = detailSourceSignature(for: detail)
        guard cachedSessionId != sessionId || sourceSignature != cachedDetailSourceSignature else {
            return
        }
        PerfStopwatch.event("会话切换.updateCachedDisplayEntries", value: detail.items.count)
        // A delegation can change far above the streaming tail.
        let active = ClientCoordinationProgress.activeBatches(detail.items.lazy.compactMap(\.coordinationProgress), owner: checklistOwner)
        if active == activeDelegations, let incremental = makeIncrementalTailDisplay(for: detail) {
            displayProjectionTask?.cancel()
            displayProjectionTask = nil
            pendingProjectionSourceSignature = nil
            commitDisplayCache(DetailDisplayCache(
                sessionId: sessionId,
                displayItems: incremental.displayItems,
                errors: incremental.errors,
                displayEntries: incremental.visibleEntries,
                totalDisplayEntryCount: incremental.totalCount,
                visibleMessageLimit: visibleMessageLimit,
                signature: incremental.signature,
                sourceSignature: incremental.sourceSignature,
                isPresentationPrepared: true
            ))
            return
        }

        if activeDelegations != active { activeDelegations = active }
        scheduleFullDisplayProjection(for: detail, sourceSignature: sourceSignature)
    }

    private func scheduleFullDisplayProjection(
        for detail: SessionTimelineSnapshot,
        sourceSignature: String
    ) {
        // A canceled/finished task cannot own a pending version. Allow the same
        // source to restart after the retained page becomes visible again.
        guard displayProjectionTask == nil || pendingProjectionSourceSignature != sourceSignature else { return }
        if displayProjectionTask != nil {
            ChatPerformanceRecorder.shared.increment(.displayProjectionCancellations)
        }
        displayProjectionTask?.cancel()
        displayProjectionGeneration &+= 1
        let requestedSessionID = sessionId
        let requestedLimit = visibleMessageLimit
        let requestedAnchorRowID = requestedRestorationAnchorRowID
        pendingProjectionSourceSignature = sourceSignature
        let request = SessionDisplayProjectionRequest(
            sessionID: requestedSessionID,
            sourceSignature: sourceSignature,
            generation: displayProjectionGeneration
        )
        ChatPerformanceRecorder.shared.increment(.displayProjectionRequests)

        displayProjectionTask = Task { @MainActor in
            let cache = await projectionWorker.project(detail, sessionID: requestedSessionID,
                limit: requestedLimit, anchor: requestedAnchorRowID, sourceSignature: sourceSignature)
            let shouldCommit = request.finish(
                sessionID: sessionId,
                sourceSignature: appKitDetailRevision,
                generation: displayProjectionGeneration,
                isCancelled: Task.isCancelled
            ) {
                pendingProjectionSourceSignature = nil
                displayProjectionTask = nil
            }
            guard shouldCommit else {
                ChatPerformanceRecorder.shared.increment(.displayProjectionCancellations)
                return
            }
            ChatPerformanceRecorder.shared.increment(.displayProjectionCommits)
            commitDisplayCache(cache)
        }
    }

    private func commitDisplayCache(_ sourceDisplay: DetailDisplayCache) {
        guard acceptsPresentationUpdates else { return }
        ChatPerformanceRecorder.shared.increment(.displayRebuilds)
        // Both production projection paths prepare once before submission.
        // Compatibility callers can still normalize an unprepared value here.
        let preparedDisplay = sourceDisplay.projectingReplyProgress()
        preserveAutomationDisclosure(in: preparedDisplay.displayEntries)
        var transaction = Transaction()
        transaction.disablesAnimations = true
        let nextAppKitRows = PerfStopwatch.measure("会话切换.makeCachedAppKitRows") {
            makeCachedAppKitRows(
                previousEntries: cachedDisplayEntries,
                previousRows: cachedAppKitRows,
                nextEntries: preparedDisplay.displayEntries
            )
        }
        withTransaction(transaction) {
            cachedDetailSourceSignature = preparedDisplay.sourceSignature
            cachedItemsSignature = preparedDisplay.signature
            cachedSessionId = sessionId
            updateCachedSourceTail(from: preparedDisplay)
            cachedTotalDisplayEntryCount = preparedDisplay.totalDisplayEntryCount
            cachedVisibleMessageLimit = preparedDisplay.visibleMessageLimit
            cachedDisplayEntries = preparedDisplay.displayEntries
            cachedAppKitRows = nextAppKitRows
            presentationCache.store(preparedDisplay)
        }
    }

    private func makeCachedAppKitRows(
        previousEntries: [ChatDisplayEntry],
        previousRows: [AppKitChatTimelineRow],
        nextEntries: [ChatDisplayEntry]
    ) -> [AppKitChatTimelineRow] {
        var builder = nativeRowBuilder
        builder.replyQuestions = Dictionary(nextEntries.compactMap { entry in
            guard case .message(let item) = entry.kind, item.type == "userMessage" else { return nil }
            return (item.id, String((item.presentationText ?? item.text).prefix(180)))
        }, uniquingKeysWith: { _, latest in latest })
        return builder.applyingReplyIdentity(to: reuseCachedAppKitRows(
            previousEntries: previousEntries, previousRows: previousRows, nextEntries: nextEntries, builder: builder),
            entries: nextEntries)
    }

    private func reuseCachedAppKitRows(
        previousEntries: [ChatDisplayEntry],
        previousRows: [AppKitChatTimelineRow],
        nextEntries: [ChatDisplayEntry],
        builder: ConversationNativeRowBuilder
    ) -> [AppKitChatTimelineRow] {
        guard previousEntries.count == previousRows.count else {
            return nextEntries.map { appKitRow($0, builder: builder) }
        }
        let expanded = expandedProcessTurnIds
        var rows = previousRows
        if rows.count > nextEntries.count {
            rows.removeLast(rows.count - nextEntries.count)
        }
        var matchesPreviousPrefix = true
        for index in nextEntries.indices {
            let entry = nextEntries[index]
            if index == rows.count {
                rows.append(appKitRow(entry, expansionSnapshot: expanded, builder: builder))
            } else if rows[index].sessionID != sessionId || rows[index].id != entry.id
                        || rows[index].contentRevision != builder.appKitContentRevision(entry, expandedTurnIds: expanded)
                        || (!matchesPreviousPrefix && previousEntries[index] != entry) {
                matchesPreviousPrefix = false
                rows[index] = appKitRow(entry, expansionSnapshot: expanded, builder: builder)
            }
        }
        return rows
    }

    private func makeIncrementalTailDisplay(
        for detail: SessionTimelineSnapshot
    ) -> (displayItems: [CodexThreadItem], errors: ConversationErrorProjection, visibleEntries: [ChatDisplayEntry], totalCount: Int, signature: String, sourceSignature: String)? {
        DetailIncrementalProjection(
            cachedSessionId: cachedSessionId,
            cachedSourceItemCount: cachedSourceItemCount,
            cachedSourcePenultimateItemId: cachedSourcePenultimateItemId,
            cachedSourceTailItem: cachedSourceTailItem,
            cachedDisplayEntries: cachedDisplayEntries,
            cachedTotalDisplayEntryCount: cachedTotalDisplayEntryCount,
            cachedVisibleMessageLimit: cachedVisibleMessageLimit,
            cachedItemsSignature: cachedItemsSignature, cachedErrors: cachedErrors
        ).project(for: detail, sessionId: sessionId, visibleMessageLimit: visibleMessageLimit,
                  requestedRestorationAnchorRowID: requestedRestorationAnchorRowID,
                  preparedSourceSignature: appKitDetailRevision)
    }

    private func updateCachedSourceTail(from cache: DetailDisplayCache) {
        if let anchor = requestedRestorationAnchorRowID, cache.hidesErrorRow(anchor) {
            timelineRestorationIntent.clearAnchor()
        }
        if cachedErrors != cache.errors { cachedErrors = cache.errors }
        let items = cache.displayItems
        cachedSourceItemCount = items.count
        cachedSourcePenultimateItemId = items.dropLast().last?.id
        cachedSourceTailItem = items.last
    }

    private var shouldRenderDetailMessages: Bool {
        // A pending restore must not unmount already displayed same-Session content.
        if hasPreparedDisplayCacheForCurrentSession && !cachedDisplayEntries.isEmpty { return true }
        if let anchorRowID = requestedRestorationAnchorRowID,
           !cachedDisplayEntries.contains(where: { $0.id == anchorRowID }) {
            return false
        }
        if hasPreparedDisplayCacheForCurrentSession {
            return true
        }
        if hasPreheatedDisplayCacheForCurrentSession {
            return true
        }
        let canRender = renderInputs?.acceptsPresentationUpdates ?? legacyCanRenderMessages
        if !canRender {
            PerfStopwatch.event("会话切换.shouldRender=false.placeholder", value: 1)
        }
        return canRender
    }

    private var hasPreparedDisplayCacheForCurrentSession: Bool {
        cachedSessionId == sessionId
    }

    private var hasPreheatedDisplayCacheForCurrentSession: Bool {
        cachedDisplayProjection?.sessionId == sessionId && cachedDisplayProjection?.displayEntries.isEmpty == false
    }

    private func restoreCachedProjectionDisplayCacheIfNeeded() {
        guard acceptsPresentationUpdates else { return }
        let trace = SessionSwitchTrace.shared.start(.restoreProjection, sessionID: sessionId)
        defer { SessionSwitchTrace.shared.finish(trace) }
        guard let cachedDisplayProjection,
              cachedDisplayProjection.sessionId == sessionId else {
            return
        }
        if hasPreparedDisplayCacheForCurrentSession {
            if cachedDisplayProjection.refreshesPreparedDisplay(
                currentSourceSignature: appKitDetailRevision,
                displayedSourceSignature: cachedDetailSourceSignature,
                displayedSignature: cachedItemsSignature
            ) {
                displayProjectionTask?.cancel(); displayProjectionTask = nil
                pendingProjectionSourceSignature = nil
                displayProjectionGeneration &+= 1
                commitDisplayCache(cachedDisplayProjection)
                return
            }
            // DetailView is intentionally recreated when switching Sessions.
            // Its immutable display entries survive in presentationCache, but
            // native rows are renderer state. Materialize them once on mount
            // instead of rebuilding them from body on every publication.
            if cachedAppKitRows.count != cachedDisplayEntries.count {
                cachedAppKitRows = PerfStopwatch.measure("会话切换.appKitRow恢复") {
                    preparedAppKitRows(cachedDisplayEntries, cache: cachedDisplayProjection)
                }
            }
            return
        }
        PerfStopwatch.event("会话切换.restoreCachedProjection", value: cachedDisplayProjection.displayEntries.count)
        preserveAutomationDisclosure(in: cachedDisplayProjection.displayEntries)
        cachedSessionId = sessionId
        updateCachedSourceTail(from: cachedDisplayProjection)
        cachedDisplayEntries = cachedDisplayProjection.displayEntries
        cachedAppKitRows = PerfStopwatch.measure("会话切换.appKitRow重建") {
            preparedAppKitRows(cachedDisplayProjection.displayEntries, cache: cachedDisplayProjection)
        }
        cachedTotalDisplayEntryCount = cachedDisplayProjection.totalDisplayEntryCount
        cachedVisibleMessageLimit = cachedDisplayProjection.visibleMessageLimit
        visibleMessageLimit = cachedDisplayProjection.visibleMessageLimit
        cachedItemsSignature = cachedDisplayProjection.signature
        cachedDetailSourceSignature = cachedDisplayProjection.sourceSignature
        presentationCache.store(cachedDisplayProjection)
    }

    private func restoreDisplayCacheForCurrentSession() {
        let trace = SessionSwitchTrace.shared.start(.restoreDisplay, sessionID: sessionId)
        defer { SessionSwitchTrace.shared.finish(trace) }
        if let cache = presentationState.cache {
            SessionSwitchTrace.shared.mark(.displayCacheHit, sessionID: sessionId)
            cachedSessionId = sessionId
            updateCachedSourceTail(from: cache)
            cachedDisplayEntries = cache.displayEntries
            cachedAppKitRows = preparedAppKitRows(cache.displayEntries, cache: cache)
            cachedTotalDisplayEntryCount = cache.totalDisplayEntryCount
            cachedVisibleMessageLimit = cache.visibleMessageLimit
            visibleMessageLimit = cache.visibleMessageLimit
            cachedItemsSignature = cache.signature
            cachedDetailSourceSignature = cache.sourceSignature
            return
        }
        // 切会话时内部字典未命中，直接绑定活跃同步链路维护的 display 缓存，
        // 避免先清空再等 onAppear 填充导致的空态闪动或滚动条跳变。
        if let cachedDisplayProjection,
           cachedDisplayProjection.sessionId == sessionId,
           !cachedDisplayProjection.displayEntries.isEmpty {
            cachedSessionId = sessionId
            updateCachedSourceTail(from: cachedDisplayProjection)
            cachedDisplayEntries = cachedDisplayProjection.displayEntries
            cachedAppKitRows = preparedAppKitRows(cachedDisplayProjection.displayEntries, cache: cachedDisplayProjection)
            cachedTotalDisplayEntryCount = cachedDisplayProjection.totalDisplayEntryCount
            cachedVisibleMessageLimit = cachedDisplayProjection.visibleMessageLimit
            visibleMessageLimit = cachedDisplayProjection.visibleMessageLimit
            cachedItemsSignature = cachedDisplayProjection.signature
            cachedDetailSourceSignature = cachedDisplayProjection.sourceSignature
            presentationCache.store(cachedDisplayProjection)
            return
        }
        SessionSwitchTrace.shared.mark(.displayCacheMiss, sessionID: sessionId)
        cachedSessionId = ""
        cachedErrors = .init()
        cachedSourceItemCount = 0
        cachedSourcePenultimateItemId = nil
        cachedSourceTailItem = nil
        cachedDisplayEntries = []
        cachedAppKitRows = []
        cachedTotalDisplayEntryCount = 0
        cachedVisibleMessageLimit = 0
        cachedItemsSignature = ""
        cachedDetailSourceSignature = ""
    }

    private func detailSourceSignature(for _: SessionTimelineSnapshot) -> String {
        appKitDetailRevision
    }

}
