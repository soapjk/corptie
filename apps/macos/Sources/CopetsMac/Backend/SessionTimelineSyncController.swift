import CorptieClientCore
import Foundation
import OSLog

private let pageLog = Logger(subsystem: "com.corptie.client", category: "SessionSync")

@MainActor
enum DesktopSessionSync {
    private static var transport: BackendTransport?
    private static var credential: String?
    private static var root: String?

    static func authenticatedTransport(expectedRoot: String? = nil) async throws -> BackendTransport {
        guard let dataRoot = BackendClient.shared.settings?.dataRoot,
              (expectedRoot == nil || expectedRoot == dataRoot), CorptieAppEnvironment.backendEndpoint.isLoopback else { throw ClientConnectionError.invalidCredential }
        let token = try await LocalDeviceAdminClient.adminToken(dataRoot: dataRoot)
        guard BackendClient.shared.settings?.dataRoot == dataRoot else { throw CancellationError() }
        if root == dataRoot, credential == token, let transport { return transport }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpAdditionalHeaders = ["X-Corptie-Local-Client": "desktop"]
        let next = try BackendTransport(endpoint: CorptieAppEnvironment.backendEndpoint, bearerToken: token,
                                        configuration: configuration)
        transport = next
        credential = token
        root = dataRoot
        return next
    }

    static func messageTransport() async throws -> BackendTransport {
        if let transport, let root, BackendClient.shared.settings?.dataRoot == root { return transport }
        return try await authenticatedTransport()
    }

    /// Resolve scoped presentation IDs at the final boundary. A missing
    /// workspace grant must never turn a remote write into a loopback write.
    static func workspace(_ id: String, directory: DesktopProjectDirectory? = nil) throws -> (transport: BackendTransport, owner: String) {
        let transport = try (directory ?? AppStateStore.shared.deviceProjects).route(for: id)
        guard let scope = transport.workspaceScope else { throw ClientConnectionError.invalidCredential }
        return (transport, try ClientSessionOwnershipContract.requireLogicalID(scope.resourceID(id)))
    }

    static func route(_ id: String, directory: DesktopProjectDirectory? = nil) async throws
        -> (transport: BackendTransport, owner: String) {
        if ClientWorkspaceScope.isScoped(id) { return try workspace(id, directory: directory) }
        return (try await authenticatedTransport(), id)
    }

    static func detailAPI(for source: String?) throws -> ClientDetailAPI {
        if let source, ClientWorkspaceScope.isScoped(source) {
            return ClientDetailAPI(transport: try workspace(source).transport, route: .pairedDevice)
        }
        return ClientDetailAPI(transport: CorptieAppEnvironment.backendTransport, route: .desktop)
    }

    static func hierarchy(for source: String, directory: DesktopProjectDirectory? = nil) throws -> ClientWorkerSessionHierarchyAPI {
        if ClientWorkspaceScope.isScoped(source) {
            let route = try workspace(source, directory: directory)
            return ClientWorkerSessionHierarchyAPI(transport: route.transport, surface: .pairedDevice)
        }
        return ClientWorkerSessionHierarchyAPI(transport: try BackendTransport(endpoint: CorptieAppEnvironment.backendEndpoint), surface: .local)
    }

    static func startup(for worker: String, via source: String? = nil, directory: DesktopProjectDirectory? = nil) throws -> ClientSessionStartupAPI {
        let origin = source ?? worker
        if ClientWorkspaceScope.isScoped(origin) {
            let route = try workspace(origin, directory: directory)
            guard let scope = route.transport.workspaceScope else { throw ClientConnectionError.invalidCredential }
            return ClientSessionStartupAPI(transport: route.transport, route: .paired, logicalSessionID: try scope.resourceID(worker))
        }
        guard !ClientWorkspaceScope.isScoped(worker) else { throw ClientConnectionError.invalidCredential }
        return ClientSessionStartupAPI(transport: try BackendTransport(endpoint: CorptieAppEnvironment.backendEndpoint),
            route: .desktop, logicalSessionID: worker)
    }

    static func owner(of session: TaskSession) throws -> String {
        if ClientWorkspaceScope.isScoped(session.id) { return try workspace(session.id).owner }
        return try ClientSessionOwnershipContract.requireLogicalID(session.logicalSessionId ?? session.external?.logicalSessionId)
    }

    static func transport(for id: String) async throws -> BackendTransport {
        if ClientWorkspaceScope.isScoped(id) { return try workspace(id).transport }
        return try await messageTransport()
    }

    static func interactionEndpoint(for id: String) async throws -> InteractionEndpoint {
        if ClientWorkspaceScope.isScoped(id) {
            let route = try workspace(id)
            return InteractionEndpoint(client:route.transport.sessionSync, sessionID:route.owner, scope:id)
        }
        guard let root = BackendClient.shared.settings?.dataRoot else { throw ClientConnectionError.invalidCredential }
        return InteractionEndpoint(client:await client(), sessionID:id, scope:CorptieAppEnvironment.backendBaseURL.absoluteString+"|"+root)
    }

    static func client(for id: String) async throws -> SessionSyncClient {
        if ClientWorkspaceScope.isScoped(id) { return try workspace(id).transport.sessionSync }
        return await client()
    }

    private static let binding = SessionSyncBinding()

    static func beginStop(_ session: TaskSession, surface: SessionInterruptSurface) -> SessionStopGate.Request? {
        guard let turn = session.executionTurn else { return nil }
        let source = SessionInterruptSource.userAction(surface: surface)
        if ClientWorkspaceScope.isScoped(session.id) {
            guard let route = try? workspace(session.id) else { return nil }
            return route.transport.sessionSync.stopGate.begin(sessionID: route.owner,
                turnID: turn.turnId, bindingID: turn.bindingId, commandID: source.interactionId)
        }
        return binding.stopGate.begin(sessionID: session.id,
            logicalID: session.logicalSessionId ?? session.external?.logicalSessionId,
            turnID: turn.turnId, bindingID: turn.bindingId, commandID: source.interactionId)
    }

    static func stopPending(in id: String) -> Bool {
        guard ClientWorkspaceScope.isScoped(id) else { return binding.stopGate.holds(id) }
        guard let route = try? workspace(id) else { return true }
        return route.transport.sessionSync.stopGate.holds(route.owner)
    }

    static func client() async -> SessionSyncClient {
        if BackendClient.shared.settings == nil { await BackendClient.shared.loadSettings() }
        guard let dataRoot = BackendClient.shared.settings?.dataRoot else {
            return SessionSyncClient(connect: { throw ClientConnectionError.invalidCredential },
                                     history: { _, _ in throw ClientConnectionError.invalidCredential })
        }
        let scope = CorptieAppEnvironment.backendBaseURL.absoluteString + "|" + dataRoot
        let client = await binding.client(scope: scope, transport: { try await authenticatedTransport(expectedRoot: dataRoot) })
        guard BackendClient.shared.settings?.dataRoot == dataRoot else { return await Self.client() }
        return client
    }
}

@MainActor
extension BackendClient {
    /// The task belongs to the page, including detached windows. Each handle
    /// closes independently and the transport multiplexes concurrent windows.
    func observeSessionPage(_ session: TaskSession, client: SessionSyncClient? = nil, firstPageOnly: Bool = false) async {
        guard ChatTimelineFeatureFlags.current.fixtureMode != .standard else { return }
        let observation = UUID().uuidString
        let sessionID = session.id
        let state = SessionTimelineRepository.shared.state(for: sessionID)
        pageLog.notice("pageOpen session=\(sessionID, privacy: .public) observation=\(observation, privacy: .public)")
        let firstPageDeadline = Task {
            try await Task.sleep(for: .seconds(10))
            pageLog.warning("pageWaiting session=\(sessionID, privacy: .public) observation=\(observation, privacy: .public)")
        }
        defer { firstPageDeadline.cancel() }
        if client == nil && !ClientWorkspaceScope.isScoped(sessionID) {
            if settings == nil { await loadSettings() }
            if settings?.developmentPreview == true {
                // The read-only preview serves stored messages without a live sync connection.
                let result = await fetchStoredDetail(for: session)
                guard !Task.isCancelled else { return }
                switch result {
                case let .success(snapshot):
                    state.setLoadError(nil)
                    storeCachedDetail(snapshot.detail, for: session.id, timelineRevision: snapshot.timelineRevision)
                    if selectedSession?.id == session.id { selectedTimelineLoadError = nil }
                case let .failure(error):
                    state.setLoadError(error.localizedDescription)
                    if selectedSession?.id == session.id {
                        selectedTimelineLoadError = error.localizedDescription
                        isLoadingDetail = false
                    }
                }
                return
            }
        }
        let source: SessionSyncClient
        let wireID: String
        do {
            if ClientWorkspaceScope.isScoped(sessionID) {
                let route = try DesktopSessionSync.workspace(sessionID)
                source = route.transport.sessionSync
                wireID = route.owner
            } else {
                if let client { source = client } else { source = await DesktopSessionSync.client() }
                wireID = sessionID
            }
        } catch {
            guard !Task.isCancelled else { return }
            state.setLoadError(error.localizedDescription)
            if selectedSession?.id == sessionID { selectedTimelineLoadError = error.localizedDescription; isLoadingDetail = false }
            return
        }
        let handle = await source.openSession(wireID)
        let capabilities = Task {
            if ClientWorkspaceScope.isScoped(sessionID), session.capabilities == nil || !session.isReady {
                await refreshWorkspaceCapabilities(for: session)
            }
        }
        defer { capabilities.cancel() }
        let restore = Task {
            if client == nil { await messageController.restoreFailedMessages(for: session) }
        }
        defer { restore.cancel() }
        let observerID = UUID()
        state.historyHandles[observerID] = handle
        defer { state.historyHandles[observerID] = nil }
        for await update in handle.updates {
            guard !Task.isCancelled, update.sessionID == wireID else { break }
            if update.status == .removed || update.status == .authenticationRequired {
                pageLog.error("pageAccessEnded session=\(sessionID, privacy: .public) observation=\(observation, privacy: .public) authRequired=\(update.status == .authenticationRequired) selected=\(self.selectedSession?.id == sessionID) loading=\(self.isLoadingDetail)")
                state.clearSyncPage()
                if selectedSession?.id == session.id {
                    selectedTimelineLoadError = state.syncActivity
                    isLoadingDetail = false
                }
                break
            }
            if state.receiveQueue(update) { continue }
            if let change = update.textChange(after: state.syncRevision), update.stoppingTurnID == nil,
               state.syncActivity == nil, update.before == state.syncBefore,
               let current = appState.session(session.id), SessionTimelineBindingReconciler.sameRoute(session, current),
               state.applyTextChange(index: change.index, message: change.message, revision: change.revision) {
                if firstPageOnly { break }
                continue
            }
            do {
                let (page, items) = try await Task.detached(priority: .userInitiated) {
                    let page = try SessionSyncPagePresentation(update)
                    return (page, page.messages.map(CodexThreadItem.init(syncMessage:)))
                }.value
                guard !Task.isCancelled, let current = appState.session(session.id)
                    ?? archivedSessions.first(where: { $0.id == session.id }),
                      SessionTimelineBindingReconciler.sameRoute(session, current) else {
                    if !Task.isCancelled {
                        pageLog.notice("pageRouteChanged session=\(sessionID, privacy: .public) observation=\(observation, privacy: .public)")
                    }
                    break
                }
                guard state.acceptSyncPage(page, revision: update.revision) else { continue }
                if ClientWorkspaceScope.isScoped(sessionID), update.revision != nil {
                    let presented = state.presenting(current)
                    if presented.executionStatus != current.executionStatus || presented.executionTurn != current.executionTurn {
                        appState.deviceProjects.accept(presented)
                        let ended = (current.executionTaskStatus == .running || current.executionTaskStatus == .blocked)
                            && presented.executionTaskStatus != .running && presented.executionTaskStatus != .blocked
                        if ended {
                            let needsConfiguration = current.external?.providerSwitchInFlight == true
                                || current.actions?.switchServiceTier?.reason == "SESSION_BUSY"
                            Task { [weak self] in
                                if needsConfiguration { await self?.refreshWorkspaceCapabilities(for: presented) }
                                self?.refreshWorkspaceUsageIfSelected(sessionID)
                            }
                        }
                    }
                }
                if let error = update.status.pageLoadError {
                    state.setLoadError(error)
                    if selectedSession?.id == session.id {
                        selectedTimelineLoadError = error
                        isLoadingDetail = false
                    }
                } else if update.status == .live {
                    state.setLoadError(nil)
                }
                guard let revision = update.revision else {
                    if firstPageOnly {
                        switch update.status {
                        case .failed, .protocolUnsupported: break
                        default: continue
                        }
                        break
                    }
                    continue
                }
                var detail = SessionTimelineSnapshot(id: current.external?.threadId ?? current.id,
                    title: current.title, source: current.external?.source, cwd: current.external?.workspace?.path ?? current.external?.cwd,
                    createdAt: state.detail?.createdAt ?? current.updatedAt, updatedAt: current.updatedAt,
                    turnCount: update.turns.count, items: items, lastAgentMessageSequence: current.lastAgentMessageSequence,
                    hasMoreHistory: update.before != nil)
                state.syncBefore = update.before
                let ids = Set(items.map(\.id))
                let deleted = state.syncedItemIDs.subtracting(ids)
                state.syncedItemIDs = ids
                state.discardRetainedContext(for: Array(deleted))
                detail = SessionTimelineSnapshotHistoryMerge.preservingLoadedHistory(snapshot: detail, resident: state.detail)
                if !deleted.isEmpty { detail.items.removeAll { deleted.contains($0.id) } }
                storeCachedDetail(detailByMergingPendingMessages(detail, sessionID: session.id), for: session.id,
                    timelineRevision: state.timelineRevision)
                if selectedSession?.id == session.id, update.status == .live { selectedTimelineLoadError = nil }
                if !firstPageDeadline.isCancelled {
                    firstPageDeadline.cancel()
                    pageLog.notice("pageApplied session=\(sessionID, privacy: .public) observation=\(observation, privacy: .public) revision=\(revision, privacy: .public) items=\(items.count)")
                }
                if let value = Int(revision) {
                    ChatPerformanceTrace.timelineStage("page-applied", sessionID: session.id, revision: value)
                }
                if firstPageOnly { break }
            } catch {
                ClientFailureDiagnostics.log(error, operation: "sessionSync.present", sessionID: sessionID)
                if !Task.isCancelled { state.setLoadError(error.localizedDescription) }
                if !Task.isCancelled, selectedSession?.id == session.id {
                    selectedTimelineLoadError = error.localizedDescription
                    isLoadingDetail = false
                }
            }
        }
        await handle.close()
    }
}

extension CodexThreadItem {
    init(syncMessage m: ClientMessage) {
        self.init(id: m.id, turnId: m.turnId ?? m.id, turnStatus: m.executionTurn?.status ?? m.turnStatus ?? "",
            type: m.type, title: m.title ?? "", text: m.text,
            options: m.options?.map { .init(id: $0.id, label: $0.label, role: $0.role, index: nil, selected: $0.selected) },
            status: m.status, createdAt: m.createdAt)
        images = m.images.map { .init(messageImage: $0) }
        clientMessageId = m.clientMessageId
        rawMetadataJSON = m.rawMetadataJSON
        audio = m.audio
        syncCoordinationEvent = m.coordinationEvent
        syncReplyAssociation = m.replyAssociation
        messageHandlers = m.messageHandlers
        syncWithdrawn = m.withdrawn
        withdrawalAvailable = m.withdrawalAvailable
        taskId = m.queuedMessageOperationId ?? m.receiptWaitOperationId
        coordinationProgress = m.coordinationProgress
        executionPlan = m.executionPlan
        subagentActivity = m.subagentActivity
        toolExecution = m.toolExecution
        durationMs = m.durationMs
        changeSet = m.changeSet
        interaction = m.interaction
        userInput = m.userInput
        executionTurn = m.executionTurn
        processStartedAt = m.processStartedAt
        processEndedAt = m.processEndedAt
        executionBlock = m.executionBlock
        userMessageStatus = m.userMessageStatus
        deletionAvailable = m.deletionAvailable
        queuePosition = m.queuePosition
        processingError = m.processingError
        sourceType = m.sourceType
        localVisibility = m.localVisibility
        presentationRole = m.presentationRole
        presentationText = m.presentationText
        collaborationDirection = m.collaborationDirection
        collaborationSenderAgentId = m.collaborationSenderAgentId
        collaborationSenderName = m.collaborationSenderName
        collaborationRecipientAgentId = m.collaborationRecipientAgentId
        collaborationRecipientName = m.collaborationRecipientName
        collaborationInitiatorSessionId = m.collaborationInitiatorSessionId
        collaborationInitiatorSessionTitle = m.collaborationInitiatorSessionTitle
        collaborationInitiatorSessionKind = m.collaborationInitiatorSessionKind
        collaborationRecipientSessionId = m.collaborationRecipientSessionId
        collaborationRecipientSessionTitle = m.collaborationRecipientSessionTitle
        collaborationRecipientSessionKind = m.collaborationRecipientSessionKind
        collaborationSourceProjectId = m.collaborationSourceProjectId
        collaborationSourceProjectName = m.collaborationSourceProjectName
        collaborationTargetProjectId = m.collaborationTargetProjectId
        collaborationTargetProjectName = m.collaborationTargetProjectName
        collaborationRelation = m.collaborationRelation
        collaborationRouteStatus = m.collaborationRouteStatus
        collaborationRoutingVersion = m.collaborationRoutingVersion
        collaborationMessageKind = m.collaborationMessageKind
        collaborationProcessingStatus = m.collaborationProcessingStatus
        collaborationConfirmationId = m.collaborationConfirmationId
        collaborationConfirmationStatus = m.collaborationConfirmationStatus
        collaborationAuthorizationKind = m.collaborationAuthorizationKind
        collaborationChannelId = m.collaborationChannelId
        automationId = m.automationId
        automationName = m.automationName
        automationReceipt = m.automationReceipt
        messageOrigin = m.messageOrigin
        automationRunStatus = m.automationRunStatus
        automationRunError = m.automationRunError
        automationTriggerType = m.automationTriggerType
        automationEventType = m.automationEventType
        automationRunId = m.automationRunId
        automationEventOccurredAt = m.automationEventOccurredAt
        automationScheduleType = m.automationScheduleType
        automationRunAt = m.automationRunAt
        automationNextRunAt = m.automationNextRunAt
        automationIntervalSeconds = m.automationIntervalSeconds
        automationConditionCheckIntervalSeconds = m.automationConditionCheckIntervalSeconds
        automationProcessPollIntervalSeconds = m.automationProcessPollIntervalSeconds
        automationExpiresAt = m.automationExpiresAt
        systemEventKind = m.systemEventKind
        systemEventReason = m.systemEventReason
        systemEventSource = m.systemEventSource
        collaborationSourceWorkerSessionId = m.collaborationSourceWorkerSessionId
        collaborationTargetWorkerSessionId = m.collaborationTargetWorkerSessionId
    }
}
