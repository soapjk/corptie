import CorptieClientCore
import Foundation

private struct SessionTimelineRevisionIndex: Decodable {
    let sessions: [Entry]
    struct Entry: Decodable {
        let sessionId: String
        let timelineRevision: Int
    }
}

/// Owns revision wakes, route-scoped sync tasks, and the single active Timeline transport.
@MainActor
final class SessionTimelineSyncController {
    private var routeTimelineSyncTasks: [String: Task<Void, Never>] = [:]
    private var knownTimelineRevisionBySessionID: [String: Int] = [:]
    /// Sessions with an in-flight background display projection. Parallel
    /// streams otherwise stack one detached full projection per delta, and the
    /// revision check below discards every superseded result after it has
    /// already paid for the work.
    private let baseURL: URL
    private let appState: AppStateStore
    private let timelineDeltaProcessor: SessionTimelineDeltaProcessor
    private let timelineReadAPI: SessionTimelineReadAPI
    private let activeSessions: () -> [TaskSession]
    private let currentSession: (String) -> TaskSession?
    private let currentSelectedSession: () -> TaskSession?
    private let mergePending: (SessionTimelineSnapshot) -> SessionTimelineSnapshot
    private let storeDetail: (SessionTimelineSnapshot, String, Int) -> Void
    private let reportSelectedLoadError: (String) -> Void
    private let clearSelectedLoadError: () -> Void

    private var sessions: [TaskSession] { activeSessions() }
    private var selectedSession: TaskSession? { currentSelectedSession() }
    private lazy var activeTimelineSyncEngine = ActiveTimelineSyncEngine(
        foregroundSessionID: { [weak self] in self?.selectedSession?.id },
        localRevision: {
            SessionTimelineRepository.shared.detail(for: $0) == nil
                ? -1
                : SessionTimelineRepository.shared.timelineRevision(for: $0)
        },
        synchronize: { [weak self] session, revision, probe in
            await self?.readTimelinePage(for: session, localRevision: revision, foregroundProbe: probe)
        }
    )

    init(baseURL: URL, appState: AppStateStore,
         timelineDeltaProcessor: SessionTimelineDeltaProcessor,
         timelineReadAPI: SessionTimelineReadAPI,
         activeSessions: @escaping () -> [TaskSession],
         currentSession: @escaping (String) -> TaskSession?,
         currentSelectedSession: @escaping () -> TaskSession?,
         mergePending: @escaping (SessionTimelineSnapshot) -> SessionTimelineSnapshot,
         storeDetail: @escaping (SessionTimelineSnapshot, String, Int) -> Void,
         reportSelectedLoadError: @escaping (String) -> Void,
         clearSelectedLoadError: @escaping () -> Void) {
        self.baseURL = baseURL
        self.appState = appState
        self.timelineDeltaProcessor = timelineDeltaProcessor
        self.timelineReadAPI = timelineReadAPI
        self.activeSessions = activeSessions
        self.currentSession = currentSession
        self.currentSelectedSession = currentSelectedSession
        self.mergePending = mergePending
        self.storeDetail = storeDetail
        self.reportSelectedLoadError = reportSelectedLoadError
        self.clearSelectedLoadError = clearSelectedLoadError
    }

    func probeVisibleSession(_ session: TaskSession) {
        activeTimelineSyncEngine.schedule(session, desiredRevision: session.timelineRevision ?? 0, foregroundProbe: true)
    }

    func foregroundDidChange() async {
        await activeTimelineSyncEngine.foregroundDidChange()
    }

    func resetRouteTasks() {
        routeTimelineSyncTasks.values.forEach { $0.cancel() }
        routeTimelineSyncTasks.removeAll()
    }
    func stop() {
        resetRouteTasks()
        activeTimelineSyncEngine.stop()
        knownTimelineRevisionBySessionID.removeAll()
    }
    func retainActiveSessions(_ ids: Set<String>) {
        activeTimelineSyncEngine.retainActiveSessions(ids)
    }
    func pruneKnownRevisions(keeping ids: Set<String>) -> [String] {
        let removed = knownTimelineRevisionBySessionID.keys.filter { !ids.contains($0) }
        for id in removed { knownTimelineRevisionBySessionID[id] = nil }
        return removed
    }
    func noteSessionRevision(_ session: TaskSession) {
        let revision = session.timelineRevision ?? 0
        knownTimelineRevisionBySessionID[session.id] = max(
            knownTimelineRevisionBySessionID[session.id] ?? 0, revision
        )
    }

    func reconcileTimelineRevisionIndex() async {
        do {
            let (data, response) = try await URLSession.shared.data(
                from: baseURL.appending(path: "session-timelines/revisions")
            )
            guard let http = response as? HTTPURLResponse,
                  http.statusCode == 200 else { return }
            let index = try JSONDecoder().decode(SessionTimelineRevisionIndex.self, from: data)
            for entry in index.sessions {
                applyTimelineRevisionAdvance(
                    sessionId: entry.sessionId,
                    revision: entry.timelineRevision
                )
            }
        } catch {
            ClientFailureDiagnostics.log(error, operation: "SessionTimelineSyncController.reconcileTimelineRevisionIndex")
            // The state stream remains independently authoritative for Session
            // lifecycle. A future timeline event or reconnect retries this
            // lightweight index without marking the whole backend offline.
        }
    }

    func applyTimelineRevisionAdvance(sessionId: String, revision: Int) {
        guard revision > 0 else { return }
        ChatPerformanceTrace.timelineStage("wake-received", sessionID: sessionId, revision: revision)
        let previous = knownTimelineRevisionBySessionID[sessionId] ?? 0
        knownTimelineRevisionBySessionID[sessionId] = max(previous, revision)
        // State patches and Timeline wake events race. Always let the sync
        // engine compare this desired revision with resident authority instead
        // of dropping a wake because another channel observed it first.
        guard let session = sessions.first(where: { $0.id == sessionId }) else { return }
        scheduleBackgroundTimelineSync(for: session, desiredRevision: revision)
    }

    func scheduleBackgroundTimelineSync(
        for session: TaskSession,
        desiredRevision: Int
    ) {
        guard session.id == selectedSession?.id || SessionTimelineRepository.shared.hasResidentDetail(for: session.id) else { return }
        activeTimelineSyncEngine.schedule(session, desiredRevision: desiredRevision)
    }

    func synchronizeStoredTimeline(
        for session: TaskSession,
        localRevision: Int,
        forceSnapshot: Bool = false
    ) async -> Bool {
        await readTimelinePage(for: session, localRevision: localRevision, forceSnapshot: forceSnapshot) != nil
    }

    /// Returns the server head, which can be ahead of the last change in this page.
    private func readTimelinePage(
        for session: TaskSession,
        localRevision: Int,
        forceSnapshot: Bool = false,
        foregroundProbe: Bool = false
    ) async -> Int? {
        guard !Task.isCancelled, sessionRouteIsCurrent(session) else { return nil }
        let cursorBehind = foregroundProbe && SessionMessageCursorReconciliation.requiresSnapshot(
            serverSequence: currentSession(session.id)?.lastAgentMessageSequence,
            cachedSequence: SessionTimelineRepository.shared.detail(for: session.id)?.lastAgentMessageSequence
        )
        if !forceSnapshot, !cursorBehind,
           localRevision >= 0,
           SessionTimelineRepository.shared.detail(for: session.id) != nil {
            guard let envelope = await fetchTimelineChanges(for: session, after: localRevision),
                  sessionRouteIsCurrent(session) else { return nil }
            let state = SessionTimelineRepository.shared.state(for: session.id)
            let windowRevision = state.presentationRevision
            let mergeResult = await timelineDeltaProcessor.merge(
                envelope,
                into: state.detail,
                localRevision: localRevision
            )
            switch mergeResult {
            case .applied(let detail, let revision):
                guard !Task.isCancelled, sessionRouteIsCurrent(session) else { return nil }
                // History can be prepended while the detached merge is running.
                // Reconcile the snapshot against the live window below in that case.
                guard state.presentationRevision == windowRevision else { break }
                let reconciledDetail = mergePending(detail)
                SessionTimelineRepository.shared.state(for: session.id).discardRetainedContext(
                    for: (envelope.changes ?? []).filter { $0.operation == "delete" }.map(\.itemId))
                storeDetail(reconciledDetail, session.id, revision)
                ChatPerformanceTrace.timelineStage("published", sessionID: session.id, revision: revision)
                return envelope.currentRevision
            case .duplicate:
                // The delta described no applicable change, but the server may
                // already be ahead. Fall through to the stored snapshot in that
                // case; otherwise the final model reply would never arrive and
                // the scheduler would keep retrying the same empty delta.
                if !SessionTimelineDuplicateRecovery.requiresSnapshot(
                    serverRevision: envelope.currentRevision,
                    localRevision: localRevision
                ) { return envelope.currentRevision }
                break
            case .requiresSnapshot:
                break
            }
        }
        guard !Task.isCancelled, sessionRouteIsCurrent(session) else { return nil }
        let snapshot: (detail: SessionTimelineSnapshot, timelineRevision: Int)
        switch await fetchStoredDetail(for: session) {
        case .success(let loaded):
            snapshot = loaded
        case .failure(let error):
            ClientFailureDiagnostics.log(error, operation: "SessionTimelineSyncController.synchronize")
            if selectedSession?.id == session.id,
               SessionTimelineRepository.shared.detail(for: session.id) == nil {
                reportSelectedLoadError(L10nFormat(
                    "Could not load session messages: %@",
                    error.localizedDescription
                ))
            }
            return nil
        }
        guard !Task.isCancelled, sessionRouteIsCurrent(session) else { return nil }
        // A snapshot is only a tail window. Keep earlier pages the user has
        // already loaded instead of replacing the whole resident Timeline.
        let reconciledDetail = mergePending(
            SessionTimelineSnapshotHistoryMerge.preservingLoadedHistory(
                snapshot: snapshot.detail,
                resident: SessionTimelineRepository.shared.detail(for: session.id)
            )
        )
        storeDetail(reconciledDetail, session.id, snapshot.timelineRevision)
        ChatPerformanceTrace.timelineStage("published", sessionID: session.id, revision: snapshot.timelineRevision)
        if selectedSession?.id == session.id {
            clearSelectedLoadError()
        }
        return snapshot.timelineRevision
    }

    private func sessionRouteIsCurrent(_ requested: TaskSession) -> Bool {
        let current = currentSession(requested.id)
        guard let current else { return false }
        return SessionTimelineBindingReconciler.sameRoute(requested, current)
    }

    func acceptCommittedSessionRoute(_ committed: TaskSession) {
        let session = appState.acceptSessionWorkspaceTransition(committed) ?? committed
        SessionTimelineRepository.shared.rebindProviderIdentity(for: session)
        routeTimelineSyncTasks[session.id]?.cancel()
        let localRevision = SessionTimelineRepository.shared.timelineRevision(for: session.id)
        routeTimelineSyncTasks[session.id] = Task { @MainActor [weak self] in
            guard let self else { return }
            _ = await self.synchronizeStoredTimeline(
                for: session,
                localRevision: localRevision,
                forceSnapshot: true
            )
            guard self.sessionRouteIsCurrent(session) else { return }
            self.routeTimelineSyncTasks[session.id] = nil
        }
    }

    private func fetchTimelineChanges(
        for session: TaskSession, after revision: Int
    ) async -> SessionTimelineChangeEnvelope? {
        await timelineReadAPI.fetchTimelineChanges(for: session, after: revision)
    }

    func fetchStoredDetail(
        for session: TaskSession
    ) async -> Result<(detail: SessionTimelineSnapshot, timelineRevision: Int), Error> {
        await timelineReadAPI.fetchStoredDetail(for: session)
    }
}
