import Foundation

extension BackendClient {
    func select(session: TaskSession, focusComposer: Bool = false) {
        guard sessionSelectionController.selectedSessionID != session.id else {
            reconcileVisibleConversation(session)
            if focusComposer { ComposerDraftRepository.requestUserFocus(for: session.id) }
            return
        }
        SessionSwitchTrace.shared.ensureSelection(sessionID: session.id)
        let trace = SessionSwitchTrace.shared.start(.backendSelection, sessionID: session.id)
        defer { SessionSwitchTrace.shared.finish(trace) }
        PerfStopwatch.event("会话切换.select", value: 1)
        deferredDetailPublishTask?.cancel()
        deferredDetailPublishTask = nil
        viewingHistoricalThreadId = nil
        selectedHistoricalDetail = nil
        let generation = sessionSelectionController.select(session.id)
        SessionSwitchTrace.shared.mark(.selectionCommitted, sessionID: session.id)
        if focusComposer {
            ComposerDraftRepository.requestUserFocus(for: session.id)
        }
        selectedTimelineLoadError = nil
        supplementaryDataController.select(session.id)
        retainResidentSessionCaches()
        selectedScheduledTasks = []
        scheduledTaskError = nil
        let cachedDetail = cachedDetail(for: session.id)
        if cachedDetail != nil { scheduleStartupPreview(for: session.id) }
        SessionSwitchTrace.shared.mark(cachedDetail == nil ? .detailCacheMiss : .detailCacheHit, sessionID: session.id)
        // Publish a cache hit in the same event turn as the row selection. If
        // this waits for the selection Task below, SwiftUI briefly enters the
        // empty/loading branch even though the messages are already resident.
        isLoadingDetail = cachedDetail == nil
        usageController.publishCachedUsage(for: session.id)
        usageController.stopRefreshing()
        selectedProjectWorktreeStatus = nil
        selectedProjectIntegrationStatus = nil
        projectWorktreeLoadError = nil
        workspaceStatusController.invalidateRequests()
        workspaceRecoveryStatus = nil
        workspaceStatusController.stopRefreshing()
        reconcileVisibleConversation(session)
        Task { [weak self] in
            await self?.prioritizeVisibleTimeline()
            await Task.yield()
            guard let self,
                  self.sessionSelectionController.generation == generation,
                  self.selectedSession?.id == session.id else {
                return
            }
            SessionSwitchTrace.shared.mark(.supplementaryStarted, sessionID: session.id)
            // State Sync already carries the Backend's binding-scoped
            // readiness cache. Re-probing a Session whose exact active
            // projection is ready makes the composer flash a client-created
            // "verifying" state on every row click. Dispatch still performs
            // the authoritative Provider probe before sending, while a
            // genuinely not-ready selection keeps this recovery probe.
            if Self.selectionRequiresProviderBindingVerification(
                sessionIsReady: self.selectedSession?.isReady == true
            ) {
                Task { [weak self] in
                    await self?.verifyProviderBinding(for: session, expectedSelectionGeneration: generation)
                }
            }
            Task { [weak self] in
                await self?.loadScheduledTasks(for: session, expectedSelectionGeneration: generation)
            }
            // Every supplementary request starts after local selection and
            // Timeline binding have committed. None can enter the click path.
            self.usageController.startRefreshing(for: session.id)
            self.startProjectStatusFallbackRefresh(for: session, refreshImmediately: true)
            if [.assistantChat, .workChat, .worker].contains(session.resolvedSessionKind) {
                // References are supplementary metadata. Do not put them in
                // front of the message snapshot on the critical click path.
                Task { [weak self] in await self?.loadContextReferences(for: session) }
            }
        }
    }

    nonisolated static func selectionRequiresProviderBindingVerification(
        sessionIsReady: Bool
    ) -> Bool {
        !sessionIsReady
    }

    func verifyProviderBinding(
        for session: TaskSession,
        expectedSelectionGeneration: UInt64
    ) async {
        guard bindingVerificationSessionIDs.insert(session.id).inserted else { return }
        defer { bindingVerificationSessionIDs.remove(session.id) }
        do {
            var request = URLRequest(
                url: baseURL.appending(path: "sessions/\(session.id)/preparation")
            )
            request.httpMethod = "POST"
            let (data, response) = try await URLSession.shared.data(for: request)
            try Self.requireSuccess(response, data: data)
            await AppStateSyncController.shared.refreshSnapshot()
        } catch {
            // The Backend records the authoritative unavailable reason before
            // returning. Refresh that projection instead of inventing a
            // client-only Provider status from the transport error.
            await AppStateSyncController.shared.refreshSnapshot()
        }
        guard sessionSelectionController.generation == expectedSelectionGeneration else { return }
    }

    func reloadSelectedSessionMessages() async {
        guard let session = selectedSession else { return }
        selectedTimelineLoadError = nil
        isLoadingDetail = cachedDetail(for: session.id) == nil
        let localRevision = SessionTimelineRepository.shared.detail(for: session.id) == nil
            ? 0
            : SessionTimelineRepository.shared.timelineRevision(for: session.id)
        _ = await synchronizeStoredTimeline(for: session, localRevision: localRevision, forceSnapshot: true)
    }

    func loadSessionMessages(_ session: TaskSession) async {
        let localRevision = SessionTimelineRepository.shared.detail(for: session.id) == nil
            ? 0
            : SessionTimelineRepository.shared.timelineRevision(for: session.id)
        _ = await synchronizeStoredTimeline(for: session, localRevision: localRevision)
    }
}
