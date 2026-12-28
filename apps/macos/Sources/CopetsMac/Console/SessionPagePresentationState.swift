import AppKit
import Combine
import Observation
import CorptieClientCore
import CorptieConversation

@MainActor protocol SessionPagePresenting: AnyObject {
    var settledSessionID: String? { get }
    @discardableResult
    func presentOpeningPage(sessionID: String, title: String,
                            activate: @escaping @MainActor () -> Void) -> Bool
    func cancelPendingPresentation()
}

extension SessionPagePresenting { var settledSessionID: String? { nil } }

/// Window-local presentation scheduling, not a second business selection authority.
/// Presentation scheduling must not replace available content with a loading screen.
@MainActor final class SessionPagePresentationState {
    weak var presenter: (any SessionPagePresenting)?
    private(set) var generation: UInt64 = 0
    var settledSessionID: String? { presenter?.settledSessionID }
    private var requestedSessionID: String?

    @discardableResult
    func request(sessionID: String, title: String, activate: @escaping @MainActor () -> Void) -> Bool {
        generation &+= 1
        requestedSessionID = sessionID
        let request = generation
        guard let presenter else { return false }
        return presenter.presentOpeningPage(sessionID: sessionID, title: title) { [weak self] in
            guard let self, self.generation == request else { return }
            activate()
        }
    }

    func cancel() {
        generation &+= 1
        requestedSessionID = nil
        presenter?.cancelPendingPresentation()
    }

    func businessSelectionWillChange(to sessionID: String?) {
        if let requestedSessionID, requestedSessionID != sessionID { cancel() }
    }
}

/// A detached page keeps its own fixed Session even when the console changes selection.
enum SessionPageWindow { case main, detached }

/// Typed inputs for one retained page. This is presentation state, not a
/// BackendClient proxy or an alternative owner of commands and business data.
/// The native page controller resumes it when the target page is selected.
@MainActor @Observable
final class SessionPageRenderInputs {
    let scope: ClientDetailBusinessScope
    let window: SessionPageWindow
    let activity = ConversationDetailPresentationActivity()
    private(set) var session: TaskSession
    private(set) var syncActivity: String?
    private(set) var timelineSnapshot: SessionTimelineSnapshot?
    private(set) var detailPresentationRevision: UInt64 = 0
    private(set) var detailTailContentRevision = "none"
    private(set) var displayCache: DetailDisplayCache?
    private(set) var online = false
    private(set) var loading = false
    private(set) var loadError: String?
    private(set) var lastError: String?
    private(set) var historyState: EarlierHistoryLoadState = .idle
    private(set) var historicalThreadID: String?
    private(set) var workspaceRecovery: WorkspaceRecoveryStatus?
    private(set) var repositoryStatus: RepositoryWorktreeStatusResponse?
    private(set) var usage: SessionUsageResponse?
    private(set) var usageLoadState: UsageLoadState = .loading
    private(set) var restart: SessionRestartActivity?
    private(set) var providers: [AgentProviderDescriptor] = []
    private(set) var models: [CodexModel] = []
    private(set) var defaultModel: String?
    private(set) var defaultReasoning: String?
    private(set) var loadingModels = false
    private(set) var switchingModel = false
    private(set) var switchingReasoning = false
    private(set) var sendingMessage = false
    private(set) var sendFailure: String?
    private(set) var restarting = false
    private(set) var verifyingBinding = false
    private(set) var tasks: [CorptieWorkerSession] = []
    private(set) var projects: [Project] = []
    private(set) var projectName: String?
    private(set) var roles: [Role] = []
    private(set) var mentionSessions: [TaskSession] = []
    private(set) var mentionCatalogRevision: UInt64 = 0
    private(set) var searchTarget: UnifiedSearchNavigation.Target?
    private(set) var searchMatches: [UnifiedSearchHit] = []
    private(set) var searchError: String?
    private(set) var retired = false

    private struct Binding: Equatable {
        let provider: String?; let thread: String?; let logical: String?; let routing: Int?; let cwd: String?; let workspace: String?
        init(_ session: TaskSession) {
            // On paired hosts the logical Session is stable while capabilities
            // (including Provider) arrive after the first hierarchy page.
            let scoped = ClientWorkspaceScope.isScoped(session.id)
            provider = scoped ? nil : session.external?.provider; thread = session.external?.threadId
            logical = scoped ? session.id : session.external?.logicalSessionId; routing = scoped ? nil : session.external?.routingVersion
            cwd = session.external?.cwd; workspace = session.external?.workspace?.path
        }
    }
    @ObservationIgnored private let businessHandle: ClientDetailBusinessHandle
    @ObservationIgnored private let binding: Binding
    @ObservationIgnored let catalog: ProviderCatalogStore
    @ObservationIgnored private let backend: BackendClient
    @ObservationIgnored private let detachedUsageState: SessionSupplementaryDataController?
    private(set) var detachedUsageController: SessionUsageController?
    @ObservationIgnored private let sourceState: AppStateStore
    @ObservationIgnored private let timeline: SessionTimelineState
    @ObservationIgnored private let projection: SessionPresentationState
    @ObservationIgnored private let entities: EntityAPIClient
    @ObservationIgnored private let search: UnifiedSearchNavigation
    @ObservationIgnored private var subscriptions: [AnyCancellable] = []
    @ObservationIgnored private var subscriptionGeneration: UInt64 = 0
    @ObservationIgnored private var pending: Changes = .all
    @ObservationIgnored private var liveResizing = false
    @ObservationIgnored private var transcriptFlush: DispatchWorkItem?
    @ObservationIgnored private var active = false
    @ObservationIgnored private var scheduled = false
    @ObservationIgnored private(set) var refreshCount = 0
    @ObservationIgnored private var cacheKey: CacheKey?
    @ObservationIgnored var onRouteChange: (() -> Void)?
    @ObservationIgnored var suspendNativePresentation: (() -> Void)?
    @ObservationIgnored var resumeNativePresentation: (() -> Void)?
    @ObservationIgnored private var retainedEditor: ComposerEditorController?
    @ObservationIgnored private var needsQuickMessageRefresh = false
    private(set) var quickMessageRevision = 0

    private struct Changes: OptionSet {
        let rawValue: UInt16
        static let metadata = Self(rawValue: 1 << 0)
        static let timeline = Self(rawValue: 1 << 1)
        static let projection = Self(rawValue: 1 << 2)
        static let backend = Self(rawValue: 1 << 3)
        static let supplementary = Self(rawValue: 1 << 4)
        static let commands = Self(rawValue: 1 << 5)
        static let catalog = Self(rawValue: 1 << 6)
        static let entities = Self(rawValue: 1 << 7)
        static let search = Self(rawValue: 1 << 8)
        static let restart = Self(rawValue: 1 << 9)
        static let history = Self(rawValue: 1 << 10)
        static let transcript: Self = [.timeline, .projection]
        static let all: Self = [.metadata, .timeline, .projection, .backend, .supplementary,
            .commands, .catalog, .entities, .search, .restart, .history]
    }
    private struct CacheKey: Equatable {
        let sessionID: String
        let signature: String
        let sourceSignature: String
        let limit: Int
        let count: Int
        let anchor: String?
        init(_ value: DetailDisplayCache) {
            sessionID = value.sessionId; signature = value.signature; sourceSignature = value.sourceSignature
            limit = value.visibleMessageLimit; count = value.totalDisplayEntryCount; anchor = value.restorationAnchorRowID
        }
    }

    init(session: TaskSession, scope: ClientDetailBusinessScope, backend: BackendClient,
         timeline: SessionTimelineState, projection: SessionPresentationState,
         entities: EntityAPIClient = .shared, search: UnifiedSearchNavigation = .shared,
         sourceState: AppStateStore? = nil, window: SessionPageWindow = .main) {
        self.window = window
        self.detachedUsageState = window == .detached ? SessionSupplementaryDataController() : nil
        self.session = session; self.scope = scope; self.backend = backend; self.binding = Binding(session)
        if let target = backend.appState.deviceProjects.target(session.projectId) {
            let selected = ProviderCatalogStore(baseURL: backend.baseURL, publishError: { _ in })
            selected.bind(target, session: session)
            self.catalog = selected
        } else { self.catalog = backend.modelCatalog }
        self.businessHandle = backend.detailBusinessRepository.entry(for: scope)
        self.sourceState = sourceState ?? backend.appState
        self.timeline = timeline; self.projection = projection; self.entities = entities; self.search = search
        // A frozen page suspends its regular subscriptions. The handle's
        // one-way revocation must still retire its retained content.
        withObservationTracking {
            _ = businessHandle.retired
        } onChange: { [weak self] in
            Task { @MainActor [weak self] in self?.retire() }
        }
    }

    /// Hidden pages retain their view/editor values, not upstream subscriptions.
    private func subscribe() {
        guard subscriptions.isEmpty else { return }
        observe(sourceState.objectWillChange, .metadata)
        observe(backend.archivedSessionController.objectWillChange, .metadata)
        observe(timeline.objectWillChange, .timeline)
        observe(projection.objectWillChange, .projection)
        observe(backend.objectWillChange, .backend)
        observe(backend.supplementaryDataController.objectWillChange, .supplementary)
        if let detachedUsageState { observe(detachedUsageState.objectWillChange, .supplementary) }
        observe(backend.sessionCommandController.objectWillChange, .commands)
        observe(catalog.objectWillChange, .catalog)
        observe(entities.sessionGroupingDidChange, .entities)
        observe(search.objectWillChange, .search)
        observe(backend.sessionRestartActivityController.objectWillChange, .restart)
        observe(backend.timelineHistoryController.objectWillChange, .history)
        observe(backend.sessionSelectionController.$selectedSessionID.map { _ in () }, [.backend, .supplementary])
    }
    private func stopSubscriptions() {
        detachedUsageController?.stopRefreshing()
        detachedUsageController = nil
        subscriptionGeneration &+= 1
        transcriptFlush?.cancel()
        transcriptFlush = nil
        subscriptions.removeAll()
        scheduled = false
        pending = []
    }
    var subscriptionCount: Int { subscriptions.count }

    private func updateSupplementaryData(ownsSelection: Bool) {
        // Prefer the existing refresh while both windows are on the same Session.
        if ownsSelection || !online || session.awaitingStartupBinding || session.archived == true {
            if let controller = detachedUsageController {
                controller.stopRefreshing()
                detachedUsageController = nil
            }
        } else if let detachedUsageState, detachedUsageController == nil {
            let controller = backend.usageController.scoped(to: scope.sessionID, state: detachedUsageState)
            detachedUsageController = controller
            controller.publishCachedUsage(for: scope.sessionID)
            controller.startRefreshing(for: scope.sessionID)
        }

        if ownsSelection {
            let source = backend.supplementaryDataController
            workspaceRecovery = source.workspaceRecoveryStatus
            repositoryStatus = source.selectedRepositoryWorktreeStatus
            usage = source.selectedSessionUsage
            usageLoadState = source.usageLoadState
        } else if let detachedUsageState {
            usage = detachedUsageState.selectedSessionUsage
            usageLoadState = detachedUsageState.usageLoadState
        }
    }

    func setLiveResizing(_ resizing: Bool) {
        guard liveResizing != resizing else { return }
        liveResizing = resizing
        if !resizing {
            transcriptFlush?.cancel()
            transcriptFlush = nil
            flush()
        }
    }

    private func scheduleTranscript() {
        guard transcriptFlush == nil else { return }
        let generation = subscriptionGeneration
        let item = DispatchWorkItem { [weak self] in
            guard let self, self.subscriptionGeneration == generation else { return }
            self.transcriptFlush = nil
            guard self.acceptsPresentationUpdates, self.validBinding() else { return }
            self.flush(includingTranscript: true)
        }
        transcriptFlush = item
        // Throttle from the first delta. Restarting on each token would starve
        // the visible tail for the duration of a continuous stream.
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(16), execute: item)
    }

    /// Explicit navigation may have just replaced the history window, before
    /// its queued publisher delivery. Read that authoritative window now.
    func detailForTimelineAction() -> SessionTimelineSnapshot? {
        guard active, !retired, validBinding() else { return nil }
        pending.formUnion(.transcript)
        flush(includingTranscript: true)
        return timelineSnapshot
    }

    var acceptsPresentationUpdates: Bool { active && !retired }
    var acceptsScopeResults: Bool { !retired && validBinding() }
    func hasValidBinding() -> Bool { !retired && validBinding() }
    func editorController(for drafts: ComposerDraftRepository) -> ComposerEditorController {
        if let retainedEditor { return retainedEditor }
        let draft = drafts.draft(for: scope.sessionID); draft.sessionId = scope.sessionID
        let editor = ComposerEditorController(draft: draft)
        editor.permitsFocus = { [weak self] in
            guard let self else { return false }
            return self.actionSession(generation: self.activity.generation) != nil
        }
        editor.permitsDraftUpdates = { [weak self] in self?.acceptsScopeResults ?? false }
        if !active { editor.suspendPresentation() }
        retainedEditor = editor
        return editor
    }
    func finishEditingForSwitch() -> Bool { retainedEditor?.finishEditingForSessionSwitch() ?? true }
    func suspendEditorPresentation() { retainedEditor?.suspendPresentation() }
    func didSendMessage() {
        if active { quickMessageRevision &+= 1 } else { needsQuickMessageRefresh = true }
    }
    func suspendActions() { active = false; stopSubscriptions(); activity.suspendActions(); suspendNativePresentation?() }
    func freeze() {
        guard active || activity.isActive else { return }
        active = false; stopSubscriptions(); suspendNativePresentation?(); retainedEditor?.suspendPresentation(); activity.deactivate()
    }
    func reconcileVisibleTimeline() {
        guard acceptsPresentationUpdates, detailPresentationRevision != timeline.presentationRevision,
              validBinding() else { return }
        pending.formUnion([.timeline, .projection])
        flush()
    }

    func resume() {
        guard !retired else { return }
        guard validBinding() else { retire(); return }
        let trace = SessionSwitchTrace.shared.start(.pageResume, sessionID: scope.sessionID)
        defer { SessionSwitchTrace.shared.finish(trace) }
        guard !active else { flush(); return }
        active = true
        pending = .all
        subscribe()
        flush(includingTranscript: true)
        if needsQuickMessageRefresh { needsQuickMessageRefresh = false; quickMessageRevision &+= 1 }
        activity.activate()
        retainedEditor?.resumePresentation()
        resumeNativePresentation?()
    }
    func retire() {
        guard !retired else { return }
        SessionSwitchTrace.shared.recordCache(sessionID: scope.sessionID, layer: "page-inputs", reason: businessHandle.retired ? "business-retired" : "retired", count: 0)
        active = false; retired = true; activity.deactivate()
        retainedEditor?.suspendPresentation(); suspendNativePresentation?()
        stopSubscriptions(); pending = []
        timelineSnapshot = nil; displayCache = nil; cacheKey = nil
        workspaceRecovery = nil; repositoryStatus = nil; usage = nil
    }
    /// Display values never authorize an operation. Re-read the exact binding.
    func actionSession(generation: UInt64) -> TaskSession? {
        guard !retired, active, activity.allows(generation: generation),
              window == .detached || backend.sessionSelectionController.selectedSessionID == scope.sessionID,
              let current = latestSession(), current.archived != true, validBinding(current) else { return nil }
        return current
    }
    private func latestSession() -> TaskSession? {
        (sourceState.session(scope.sessionID) ?? backend.archivedSessions.first { $0.id == scope.sessionID }).map(timeline.presenting)
    }
    private func validBinding() -> Bool {
        guard let current = latestSession() else { return false }
        return validBinding(current)
    }
    private func validBinding(_ current: TaskSession) -> Bool {
        matchesScope(current) && Binding(current) == binding
    }
    private func matchesScope(_ current: TaskSession) -> Bool {
        !businessHandle.retired && current.hasValidProductClassification
            && current.id == scope.sessionID && current.workerSessionId == scope.workerSessionID && current.projectId == scope.projectID
            && scope.serverID == backend.baseURL.absoluteString && scope.ownerID == backend.detailBusinessOwnerID
    }
    private func observe<P: Publisher>(_ publisher: P, _ change: Changes) where P.Failure == Never {
        let generation = subscriptionGeneration
        publisher.receive(on: DispatchQueue.main).sink { [weak self] _ in
            guard let self, self.active, !self.retired, self.subscriptionGeneration == generation else { return }
            self.pending.formUnion(change)
            // Binding/permission invalidation is an intentional exception to
            // freezing: an invalid cached surface must become unusable at once.
            if !change.intersection([.metadata, .backend]).isEmpty, !self.validBinding() {
                // A Provider change replaces the page, never its action authority.
                // A removed Session or revoked owner must stay retired.
                let sameScope = self.latestSession().map(self.matchesScope) == true
                self.retire()
                if sameScope { self.onRouteChange?() }
                return
            }
            if self.liveResizing, self.timelineSnapshot != nil, change.isSubset(of: .transcript) {
                self.scheduleTranscript()
                return
            }
            guard self.active, !self.scheduled else { return }
            self.scheduled = true
            DispatchQueue.main.async { [weak self] in
                guard let self, self.subscriptionGeneration == generation else { return }
                self.scheduled = false
                if self.active { self.flush() }
            }
        }.store(in: &subscriptions)
    }
    private func flush(includingTranscript: Bool = false) {
        guard active, !pending.isEmpty, !retired else { return }
        // A pending frame publishes transcript changes together. Other state,
        // first content and explicit navigation need not wait for that frame.
        var changes = liveResizing && timelineSnapshot != nil && !includingTranscript
            ? pending.subtracting(.transcript) : pending
        guard !changes.isEmpty else { return }
        pending.subtract(changes)
        let trace = SessionSwitchTrace.shared.start(.pageFlush, sessionID: scope.sessionID)
        defer { SessionSwitchTrace.shared.finish(trace) }
        refreshCount += 1
        if changes.contains(.metadata) && !ClientWorkspaceScope.isScoped(session.id) { mentionSessions = sourceState.sessions }
        if !changes.intersection([.metadata, .timeline]).isEmpty, let value = latestSession(), session != value {
            if session.external?.provider != value.external?.provider || session.workspaceConfiguration != value.workspaceConfiguration
                || session.workspaceSessionID != value.workspaceSessionID {
                if let target = catalog.workspace { catalog.bind(target, session: value) }
                changes.insert(.catalog)
            }
            session = value
        }
        // A shared projection may be published while this page is resuming or
        // from another window. Reconcile the source before exposing that cache
        // so its revision gate never compares against stale page inputs.
        if changes.contains(.timeline), syncActivity != timeline.syncActivity { syncActivity = timeline.syncActivity }
        let timelineChanged = changes.contains(.timeline)
            && (detailPresentationRevision != timeline.presentationRevision || timelineSnapshot != timeline.presentationDetail)
        let projectionSourceAdvanced = changes.contains(.projection)
            && detailPresentationRevision != timeline.presentationRevision
        if timelineChanged || projectionSourceAdvanced {
            timelineSnapshot = timeline.presentationDetail
            detailPresentationRevision = timeline.presentationRevision
            detailTailContentRevision = timeline.tailContentRevision
        }
        if changes.contains(.projection) {
            let next = projection.cache.map(CacheKey.init)
            if cacheKey != next { cacheKey = next; displayCache = projection.cache }
        }
        let ownsSelection = backend.sessionSelectionController.selectedSessionID == scope.sessionID
        if changes.contains(.backend) {
            online = backend.isOnline
            lastError = ownsSelection ? backend.lastError : nil
            historicalThreadID = ownsSelection ? backend.viewingHistoricalThreadId : nil
            verifyingBinding = backend.bindingVerificationSessionIDs.contains(scope.sessionID)
        }
        if !changes.intersection([.backend, .timeline]).isEmpty {
            if ownsSelection {
                loadError = backend.selectedTimelineLoadError
                loading = backend.isLoadingDetail
            } else {
                loadError = timeline.loadError
                loading = timelineSnapshot == nil && loadError == nil && !session.awaitingStartupBinding
            }
        }
        if changes.contains(.supplementary) || (window == .detached && !changes.intersection([.backend, .metadata]).isEmpty) {
            updateSupplementaryData(ownsSelection: ownsSelection)
        }
        if changes.contains(.commands) {
            let source = backend.sessionCommandController
            switchingModel = source.isSwitchingModel; switchingReasoning = source.isSwitchingReasoning
            sendingMessage = source.isSendingMessage(in: scope.sessionID)
            sendFailure = source.sendFailures[scope.sessionID]
            restarting = source.restartingSessionIds.contains(scope.sessionID)
        }
        if changes.contains(.catalog) {
            let source = catalog, provider = session.external?.provider
            providers = source.agentProviders; models = source.models(for: provider)
            defaultModel = source.defaultModel(for: provider); defaultReasoning = source.defaultReasoning(for: provider)
            loadingModels = source.isLoadingCodexModels
        }
        if changes.contains(.entities) {
            if let target = catalog.workspace, let device = target.transport.workspaceScope {
                projects = sourceState.deviceProjects.projects(on: target.host)
                tasks = sourceState.deviceProjects.tasks.values.filter { $0.projectId == session.projectId }
                roles = []
                mentionSessions = sourceState.deviceProjects.sessions.values.filter {
                    ClientWorkspaceScope.parse($0.id)?.scope == device
                }
            } else {
                tasks = entities.tasks; projects = entities.projects; roles = entities.roles
                mentionSessions = sourceState.sessions
            }
        }
        if changes.contains(.entities) || changes.contains(.metadata) {
            mentionCatalogRevision &+= 1
            projectName = session.projectId.flatMap { sourceState.project($0)?.displayName }
        }
        if changes.contains(.search) {
            searchTarget = search.target?.sessionID == scope.sessionID ? search.target : nil
            searchMatches = search.matches.filter { $0.sessionId == scope.sessionID }
            searchError = searchTarget == nil ? nil : search.error
        }
        if changes.contains(.restart) { restart = backend.sessionRestartActivityController.activityBySessionID[scope.sessionID] }
        if changes.contains(.history) { historyState = backend.earlierHistoryLoadState(for: scope.sessionID) }
    }
}

/// Switching to Empty cancels the upstream subscription while keeping view state.
extension Publisher where Failure == Never {
    func whilePresented(_ active: Bool) -> AnyPublisher<Output, Never> {
        active ? eraseToAnyPublisher() : Empty(completeImmediately: false).eraseToAnyPublisher()
    }
}
