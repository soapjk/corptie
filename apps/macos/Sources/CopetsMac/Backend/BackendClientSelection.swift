import CorptieClientCore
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
        SessionSwitchTrace.shared.mark(cachedDetail == nil ? .detailCacheMiss : .detailCacheHit, sessionID: session.id)
        // Publish a cache hit in the same event turn as the row selection. If
        // this waits for the selection Task below, SwiftUI briefly enters the
        // empty/loading branch even though the messages are already resident.
        isLoadingDetail = !session.awaitingStartupBinding && cachedDetail == nil
        usageController.publishCachedUsage(for: session.id)
        usageController.stopRefreshing()
        selectedRepositoryWorktreeStatus = nil
        selectedRepositoryIntegrationStatus = nil
        repositoryWorktreeLoadError = nil
        workspaceStatusController.invalidateRequests()
        workspaceRecoveryStatus = nil
        workspaceStatusController.stopRefreshing()
        reconcileVisibleConversation(session)
        // A reserved Worker has no Provider thread yet. Only an explicit
        // startup retry can create the binding, never a sidebar selection.
        guard !session.awaitingStartupBinding else { return }
        if ClientWorkspaceScope.isScoped(session.id) {
            Task { [weak self] in
                await Task.yield()
                guard let self, self.sessionSelectionController.generation == generation else { return }
                await self.usageController.loadUsage(for: session.id)
            }
            return
        }
        Task { [weak self] in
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
            // Every supplementary request starts after local selection and
            // Timeline binding have committed. None can enter the click path.
            self.usageController.startRefreshing(for: session.id)
            self.startRepositoryStatusFallbackRefresh(for: session, refreshImmediately: true)
            if [.assistantChat, .projectChat, .worker].contains(session.resolvedSessionKind) {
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
        if ClientWorkspaceScope.isScoped(session.id) {
            await refreshWorkspaceCapabilities(for: session)
            return
        }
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
            ClientFailureDiagnostics.log(error, operation: "session.verifyBinding", sessionID: session.id)
            // The Backend records the authoritative unavailable reason before
            // returning. Refresh that projection instead of inventing a
            // client-only Provider status from the transport error.
            await AppStateSyncController.shared.refreshSnapshot()
        }
        guard sessionSelectionController.generation == expectedSelectionGeneration else { return }
    }

    func refreshWorkspaceCapabilities(for session: TaskSession) async {
        let verifying = !session.isReady
        if verifying, !bindingVerificationSessionIDs.insert(session.id).inserted { return }
        defer { if verifying { bindingVerificationSessionIDs.remove(session.id) } }
        do {
            let route = try DesktopSessionSync.workspace(session.id, directory: appState.deviceProjects)
            _ = try await loadWorkspaceConfiguration(session: session, route: route)
        } catch {
            guard !Task.isCancelled, selectedSession?.id == session.id else { return }
            reportConversationFailure(error.localizedDescription, sessionID: session.id)
        }
    }

    func loadWorkspaceConfiguration(session: TaskSession, route: (transport: BackendTransport, owner: String)) async throws -> TaskSession {
        let value = try await ClientSessionAPI(transport: route.transport).capabilities(sessionId: route.owner, includeWorkspace: true)
        try Task.checkCancellation()
        guard (value.logicalSessionId ?? value.sessionId) == route.owner,
              var current = appState.session(session.id),
              (value.workspace?.routingVersion ?? 0) >= (current.external?.routingVersion ?? current.routingVersion ?? 0) else {
            throw ClientConnectionError.invalidResponse
        }
        if route.transport.workspaceScope != nil {
            guard try appState.deviceProjects.route(for: current.id) === route.transport else {
                throw ClientConnectionError.invalidCredential
            }
            current.applyWorkspaceCapabilities(value)
            appState.deviceProjects.accept(current)
        } else {
            guard value.sessionId == current.id, value.workspace != nil,
                  try DesktopSessionSync.owner(of: current) == route.owner else { throw ClientConnectionError.invalidResponse }
            current.applyWorkspaceCapabilities(value)
            appState.acceptSessionWorkspaceTransition(current)
            SessionTimelineRepository.shared.rebindProviderIdentity(for: current)
        }
        return current
    }

    func reloadSessionMessages(for session: TaskSession) async {
        SessionTimelineRepository.shared.state(for: session.id).setLoadError(nil)
        if selectedSession?.id == session.id {
            selectedTimelineLoadError = nil
            isLoadingDetail = cachedDetail(for: session.id) == nil
        }
        await loadSessionMessages(session)
    }

    func loadSessionMessages(_ session: TaskSession) async {
        if ClientWorkspaceScope.isScoped(session.id) {
            await refreshWorkspaceCapabilities(for: session)
            try? await DesktopSessionSync.client(for: session.id).resume()
            return
        }
        if settings?.developmentPreview == true {
            await observeSessionPage(session, firstPageOnly: true)
            return
        }
        await DesktopSessionSync.client().resume()
    }
}
