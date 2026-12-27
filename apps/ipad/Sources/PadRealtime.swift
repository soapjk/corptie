import Foundation
import CorptieClientCore
import CorptieClientSecurity
import OSLog

// A server can repeatedly send a valid inventory and then close the stream.
// Clear the warning on a valid inventory, but don't give a flapping stream
// an unlimited sequence of immediate retries.
struct PadRealtimeRetry {
    private var lastFailure: ContinuousClock.Instant?
    private var backoffStep = 0

    mutating func delay(failures: Int, now: ContinuousClock.Instant = .now,
                        jitter: Double = .random(in: 0.85...1.15)) -> Duration {
        if failures == 1, let lastFailure, lastFailure.duration(to: now) >= .seconds(10) {
            backoffStep = 0
        }
        lastFailure = now
        defer { backoffStep = min(backoffStep + 1, 5) }
        if backoffStep == 0 && failures == 1 { return .zero }
        return PadConnection.recoveryDelay(failures: backoffStep, jitter: jitter)
    }
}

extension PadWorkspace {
    var selectedSessionIsRunning: Bool {
        if let syncExecutionStatus { return syncExecutionStatus == "running" }
        guard let selection else { return false }
        let session = sessionsByID[selection] ?? sessions.first { isSelectedTimeline($0.id) }
        if let state = SessionExecutionState(executionStatus: session?.executionStatus) {
            return state == .running
        }
        // A Task fallback is valid only for its explicitly bound current Session.
        return tasks.contains { task in
            task.logicalSessionId.map { isSelectedTimeline($0) } == true
                && SessionExecutionState(executionStatus: task.executionStatus) == .running
        }
    }

    func applyTerminalHint(_ session: ClientSession) {
        guard let turn = session.terminalTurn(aheadOf: syncPageRevision, activeTurnID: syncActiveTurnID) else { return }
        syncTurn = turn
        syncExecutionStatus = turn.status
        syncActivity = "正在补齐消息"
    }

    func selectedCapabilityKey(_ connection: PadConnection) -> String {
        // Actions such as stopping the current turn change while running.
        "\(selection ?? "")|\(timelineGeneration)|\(connection.serverID)|\(connection.address)|\(connection.deviceID ?? "")|\(connection.canWriteWorkspace)|\(connection.recoveryRevision)|\(capabilityRefreshRevision)|\(selectedSessionIsRunning)"
    }

    func refreshSelectedCapabilities(_ connection: PadConnection) async {
        guard let selected = selection, connection.canWriteWorkspace else { return }
        let key = selectedCapabilityKey(connection)
        guard verifiedCapabilityKey != key, capabilityRequestKey != key else { return }
        let token = UUID()
        capabilityRequestKey = key; capabilityRequestToken = token
        defer {
            if capabilityRequestToken == token {
                capabilityRequestKey = nil; capabilityRequestToken = nil
            }
        }
        do {
            let api = ClientSessionAPI(transport: try await connection.transport())
            let result = try await api.capabilities(sessionId: selected)
            guard !Task.isCancelled, capabilityRequestToken == token,
                  selectedCapabilityKey(connection) == key else { return }
            capabilities = result
            verifiedCapabilityKey = key
            saveResidentState(for: selected)
        } catch is CancellationError { }
        catch {
            ClientFailureDiagnostics.log(error, operation: "PadRealtime.capabilities")

        }
    }

    func interruptPage(_ connection: PadConnection, sessionID: String, turnID: String) {
        guard selection == sessionID, syncActiveTurnID == turnID, stopControlEnabled(connection) else { return }
        let session = detailSession(sessionID)
        let observed = session?.executionTurn
        let binding = observed?.turnId == turnID ? observed?.bindingId : nil
        let scope = connection.automationNotificationScope
        guard let request = connection.sessionStopGate.begin(sessionID: sessionID,
            logicalID: session?.logicalSessionId, turnID: turnID, bindingID: binding) else { return }
        stoppingSessions.insert(sessionID)
        Task {
            var paused = false
            do {
                let receipt = try await connection.sessionSyncClient().stop(request)
                paused = receipt.messageQueue?.paused == true
            } catch {
                paused = (error as? SessionStopFailure)?.messageQueue?.paused == true
                ClientFailureDiagnostics.log(error, operation: "PadRealtime." + #function)
                if selection == sessionID, scope == connection.automationNotificationScope {
                    status = error.localizedDescription
                }
            }
            await finishStopDelivery(connection, sessionID: sessionID, scope: scope, paused: paused)
        }
    }

    func stopControlEnabled(_ connection: PadConnection) -> Bool {
        // A capability snapshot can predate the active turn. The host authorizes
        // the interrupt for this exact turn when it receives the command.
        connection.canWriteWorkspace && syncActiveTurnID != nil && selectedSessionIsRunning
            && syncStoppingTurnID == nil && !stopSubmissionInFlight
    }

    private static let realtimeLog = Logger(subsystem: "com.corptie.connection", category: "MobileRealtime")
    static func realtimeFailureSuggestsStalledChannel(_ error: any Error) -> Bool {
        PadConnection.isRouteUnavailable(error) || (error as? CloudRelayTransportError) == .disconnected
    }
    /// Capabilities can arrive before the timeline snapshot. They describe
    /// permission, not whether the selected conversation has any message data.
    var selectedTimelineReady: Bool {
        syncPageRevision != nil || lastTimelineRevision != nil || !messages.isEmpty
    }

    func emptyTimelinePresentation(connected: Bool) -> (title: String, symbol: String) {
        if let error = syncStatus.pageLoadError { return (error, "exclamationmark.triangle") }
        if !connected && !isLoadingDetail {
            return (selectedTimelineReady ? "当前没有缓存消息，连接后可查看" : "此会话未缓存，连接后可查看", "wifi.slash")
        }
        if syncStatus == .live, syncPageRevision != nil {
            return (messages.isEmpty && before == nil ? "暂无消息" : "暂无可显示的消息", "text.bubble")
        }
        return (syncStatus == .reconnecting ? "正在重新连接…" : "正在同步消息…", "arrow.triangle.2.circlepath")
    }

    func waitForRealtimeTimelineOrFallback(
        _ connection: PadConnection,
        after revision: Int? = nil,
        graceAttempts: Int = 30
    ) async {
        // The subscription owns recovery. Give a saved scroll anchor a chance
        // to resolve without fetching another copy of the current page.
        for _ in 0..<graceAttempts {
            if Task.isCancelled { return }
            if let revision {
                if (lastTimelineRevision ?? 0) > revision { return }
            } else if syncPageRevision != nil || !messages.isEmpty { return }
            do { try await Task.sleep(for: .milliseconds(100)) } catch { return }
        }
    }

    /// Invalidate the displayed stream on an explicit retry or network loss.
    func prepareForegroundRealtime() {
        realtimeGeneration = UUID()
        realtimeConnected = false
        realtimeReconnectFailed = false
        realtimePausedAt = nil
    }

    /// Owned by the scene. Cancellation closes the stream and pending refreshes.
    func runRealtime(_ connection: PadConnection, ownsGlobalNotifications: Bool = true) async {
        prepareTimelineScope(connection)
        guard !Task.isCancelled else { return }
        synchronizeTimelineAuthorityScope(connection)
        await restoreInventory(connection)
        guard !Task.isCancelled else { return }
        let generation = UUID()
        let connectionRevision = connection.recoveryRevision
        let deletions = connection.deviceCommands().deletions
        refreshWorker?.cancel(); refreshWorker = nil
        realtimeGeneration = generation
        let notificationScope = connection.operationScope
        let automationMonitor = Task { @MainActor in
            await ProjectAutomationMonitor.run(projects: {
                guard self.realtimeGeneration == generation, connection.connected, self.realtimeConnected,
                      connection.operationScope == notificationScope else { return [] }
                return self.projects.compactMap { project in
                    guard project.sessionAutomation?.enabled == true else { return nil }
                    return (project.id, project.name)
                }
            }, open: { _ in try await self.cleanupClient(connection) }, protect: { items in
                guard self.realtimeGeneration == generation, connection.operationScope == notificationScope else { throw CancellationError() }
                return try self.protectedCleanupTasks(items, connection: connection)
            }, localize: { PadL10n($0) }, notify: { event, _ in
                connection.operationNotifications.complete(event, expectedScope: notificationScope)
            })
        }
        defer { automationMonitor.cancel() }
        connection.lastRealtimePulseAt = nil
        realtimeConnected = false
        realtimeReconnectFailed = false
        realtimePausedAt = nil
        defer {
            if realtimeGeneration == generation {
                connection.lastRealtimePulseAt = nil
                refreshWorker?.cancel()
                refreshWorker = nil
                liveStatus = "实时更新已暂停"
                realtimeConnected = false
                realtimePausedAt = Date()
            }
        }
        var failures = 0
        var retry = PadRealtimeRetry()
        var receivedV2Ready = false
        var consecutiveTransportFailures = 0
        while !Task.isCancelled && connection.connected && connection.networkAvailable
            && connection.recoveryBlockedMessage == nil && realtimeGeneration == generation
            && connection.recoveryRevision == connectionRevision {
            var suspectedStalledChannel = false
            do {
                liveStatus = "正在连接实时更新"
                realtimeConnected = false
                let transport = try await connection.transport()
                let api = ClientEvents(transport: transport)
                Self.realtimeLog.info("Subscribe attempt: generation=\(generation, privacy: .public) recoveryRevision=\(connectionRevision) failures=\(failures)")
                // Selection prioritizes bootstrap only. The stream still pushes
                // updates globally; cached timelines resume their own cursors.
                var automationCursor: String?
                #if canImport(UIKit)
                if ownsGlobalNotifications {
                    PadNotificationManager.shared.configureAutomationScope(connection.automationNotificationScope)
                    automationCursor = PadNotificationManager.shared.automationCursor
                }
                #endif
                // A handshake or heartbeat alone cannot confirm the inventory for this attempt.
                var bootstrap: Task<Void, Never>?
                defer { bootstrap?.cancel() }
                func confirmInventory() {
                    connection.lastRealtimePulseAt = .now
                    guard !realtimeConnected else { return }
                    bootstrap?.cancel()
                    bootstrap = nil
                    connection.streamInterrupted = false
                    failures = 0
                    consecutiveTransportFailures = 0
                    realtimeConnected = true
                    realtimeReconnectFailed = false
                    realtimePausedAt = nil
                    liveStatus = "实时连接正常"
                    Self.realtimeLog.info("Realtime inventory synchronized: generation=\(generation, privacy: .public)")
                    quickMessageCache.connectionRecovered()
                    if ownsGlobalNotifications || connection.additionalHost {
                        connection.operationNotifications.recover(connection: connection)
                    }
                    capabilityRefreshRevision &+= 1
                }
                for try await update in api.subscribeRealtime(
                    sessionId: nil,
                    stateRevision: needsInventoryReset ? 0 : realtimeStateRevision,
                    backgroundTimelineLimit: 0,
                    timelineCoalescing: true,
                    automationCursor: automationCursor
                ) {
                    try Task.checkCancellation()
                    guard realtimeGeneration == generation, connection.recoveryRevision == connectionRevision else { return }
                    switch update {
                    case .automationNotifications(let batch):
                        guard ownsGlobalNotifications else { continue }
                        #if canImport(UIKit)
                        PadNotificationManager.shared.consumeAutomationNotifications(batch)
                        #endif
                    case .userDecisionNotice(let notice):
                        guard ownsGlobalNotifications else { continue }
                        #if canImport(UIKit)
                        if notice.resolved == true { PadNotificationManager.shared.clearOperation(notice.id) }
                        #endif
                        if let event = notice.notification { PadOperationNotifications.shared.complete(event) }
                    case .operationNotice(let notice):
                        guard ownsGlobalNotifications else { continue }
                        if let event = notice.notification { PadOperationNotifications.shared.complete(event) }
                    case .operation(let job):
                        // Secondary connections only update their own tracked jobs.
                        guard ownsGlobalNotifications || (connection.additionalHost && job.automaticFollow != true) else { continue }
                        connection.operationNotifications.observe(job)
                    case .ready:
                        #if canImport(UIKit)
                        if ownsGlobalNotifications, case .ready(let ready) = update {
                            PadNotificationManager.shared.setAutomationFeedAvailable(ready.automationNotifications == true)
                        }
                        #endif
                        receivedV2Ready = true
                        if !realtimeConnected, bootstrap == nil {
                            liveStatus = "实时连接已建立，正在同步数据"
                            bootstrap = scheduleInitialStateRecovery(connection)
                        }
                    case .inventory(let delta):
                        try await receiveInventory(delta, connection: connection)
                        guard !Task.isCancelled, realtimeGeneration == generation,
                              connection.recoveryRevision == connectionRevision else { return }
                        confirmInventory()
                        if let selected = selection, let row = sessionsByID[selected],
                           let target = row.syncRevision, let handle = syncHandle {
                            await handle.catchUp(to: target)
                            applyTerminalHint(row)
                        }
                    case .state(let snapshot):
                        let selected = selection
                        let previousStatus = selected.flatMap { sessionsByID[$0]?.executionStatus }
                        let previousRevision = realtimeStateRevision
                        guard applyRealtimeState(snapshot) else { continue }
                        confirmInventory()
                        if snapshot.revision > previousRevision, let selected, selected == selection,
                           let current = sessionsByID[selected]?.executionStatus,
                           current != previousStatus,
                           SessionExecutionState(executionStatus: current) != SessionExecutionState(executionStatus: syncExecutionStatus) {
                            await syncHandle?.catchUp()
                        }
                    case .controlPage(let first):
                        let page = try await ClientControlAPI(transport: transport).completeRolePage(first)
                        guard !Task.isCancelled, realtimeGeneration == generation,
                              connection.recoveryRevision == connectionRevision else { return }
                        controlPages[page.kind] = page
                        controlResourceRevision = page.resourceRevision
                        controlRevision += 1
                    case .control(let snapshot):
                        controlResourceRevision = snapshot.resourceRevision
                        directControlSnapshot = snapshot
                        controlRevision += 1
                    case .timelineChanged, .timelineSnapshot, .timelineDelta:
                        // The open page owns its subscription. Background sessions need only their summary.
                        break
                    case .receipt(let receipt):
                        // SwiftUI may coalesce several pushes into one redraw.
                        if deletions.matches(connection) { deletions.acceptPushed(receipt) }
                        for creation in creations {
                            creation.acceptPushed(receipt, on: connection, in: self)
                        }
                        pushedReceipt = receipt
                        pushedReceiptRevision += 1
                        if pending?.requestID == receipt.requestId { settle(receipt) }
                    case .quickMessagesChanged(let change):
                        if change.commonChanged == true { quickMessageCache.commonChanged(host: connection.serverID) }
                        quickMessageCache.invalidate(host: connection.serverID,
                            workerSessionID: change.workerSessionId, sessionID: change.sessionId)
                    case .heartbeat:
                        if realtimeConnected { connection.lastRealtimePulseAt = .now }
                    }
                }
                guard !Task.isCancelled, realtimeGeneration == generation,
                      connection.recoveryRevision == connectionRevision else { return }
                Self.realtimeLog.info("Realtime stream ended: generation=\(generation, privacy: .public) reason=end-of-stream")
            } catch {
                guard !Task.isCancelled, realtimeGeneration == generation,
                      connection.recoveryRevision == connectionRevision else { return }
                let pulseAge = connection.lastRealtimePulseAt?.duration(to: .now).components.seconds ?? -1
                Self.realtimeLog.error("Realtime failed: generation=\(generation, privacy: .public) reason=\(ConnectionDiagnostic.failure(error), privacy: .public) pulseAgeSeconds=\(pulseAge) networkAvailable=\(connection.networkAvailable)")
                ClientFailureDiagnostics.log(error, operation: "PadRealtime.stream")
                suspectedStalledChannel = Self.realtimeFailureSuggestsStalledChannel(error)
                realtimeConnected = false
                realtimePausedAt = Date()
                if connection.stopRecoveryIfUnauthorized(error) {
                    clearInventory()
                    realtimeReconnectFailed = true
                    return
                }
                if suspectedStalledChannel {
                    connection.streamInterrupted = true
                    if await connection.tryAlternateRoute() { return }
                }
                if !receivedV2Ready && Self.needsLegacyRealtime(error) {
                    // The initial stream is preferred, but a transport-level
                    // failure must never leave a newly opened client empty.
                    // This is one finite bootstrap read, not polling.
                    await inventory(connection)
                    guard !Task.isCancelled, connection.recoveryRevision == connectionRevision else { return }
                    await runLegacyRealtime(connection, generation: generation, initialFailures: 1)
                    return
                }
            }
            guard !Task.isCancelled, realtimeGeneration == generation,
                  connection.recoveryRevision == connectionRevision else { return }
            connection.streamInterrupted = true
            failures = min(failures + 1, 5)
            consecutiveTransportFailures = suspectedStalledChannel ? min(consecutiveTransportFailures + 1, 2) : 0
            let rebuilt = await connection.invalidateFailedRealtimeTransport(force: consecutiveTransportFailures >= 2)
            guard !Task.isCancelled, realtimeGeneration == generation,
                  connection.recoveryRevision == connectionRevision else { return }
            Self.realtimeLog.info("Recovery scheduled: generation=\(generation, privacy: .public) failures=\(failures) rebuildChannel=\(rebuilt)")
            // The first interruption is recovery, not a user-facing failure.
            if failures >= 2 { realtimeReconnectFailed = true }
            liveStatus = "连接中断，正在自动重连"
            realtimeConnected = false
            realtimePausedAt = Date()
            let delay = retry.delay(failures: failures)
            if delay > .zero {
                do { try await Task.sleep(for: delay) } catch { return }
            }
        }
    }

    private func runLegacyRealtime(_ connection: PadConnection, generation: UUID, initialFailures: Int) async {
        let connectionRevision = connection.recoveryRevision
        var failures = initialFailures
        var retry = PadRealtimeRetry()
        var consecutiveTransportFailures = 0
        while !Task.isCancelled && connection.connected && connection.networkAvailable
            && connection.recoveryBlockedMessage == nil && realtimeGeneration == generation
            && connection.recoveryRevision == connectionRevision {
            var suspectedStalledChannel = false
            do {
                liveStatus = "正在连接兼容模式实时更新"
                realtimeConnected = false
                let api = ClientEvents(transport: try await connection.transport())
                for try await update in api.subscribe() {
                    try Task.checkCancellation()
                    guard realtimeGeneration == generation, connection.recoveryRevision == connectionRevision else { return }
                    failures = 0
                    consecutiveTransportFailures = 0
                    connection.streamInterrupted = false
                    liveStatus = "兼容模式实时连接正常"
                    realtimeConnected = true
                    realtimeReconnectFailed = false
                    connection.lastRealtimePulseAt = .now
                    realtimePausedAt = nil
                    if update.control == true { controlRevision += 1 }
                    inventoryDirty = inventoryDirty || update.inventory
                    scheduleRefresh(connection)
                }
            } catch {
                guard !Task.isCancelled, realtimeGeneration == generation,
                      connection.recoveryRevision == connectionRevision else { return }
                if connection.stopRecoveryIfUnauthorized(error) {
                    clearInventory()
                    realtimeReconnectFailed = true
                    return
                }
                ClientFailureDiagnostics.log(error, operation: "PadRealtime.legacyStream")
                suspectedStalledChannel = Self.realtimeFailureSuggestsStalledChannel(error)
                if suspectedStalledChannel {
                    connection.streamInterrupted = true
                    if await connection.tryAlternateRoute() { return }
                }
            }
            guard !Task.isCancelled, realtimeGeneration == generation,
                  connection.recoveryRevision == connectionRevision else { return }
            connection.streamInterrupted = true
            failures = min(failures + 1, 5)
            consecutiveTransportFailures = suspectedStalledChannel ? min(consecutiveTransportFailures + 1, 2) : 0
            _ = await connection.invalidateFailedRealtimeTransport(force: consecutiveTransportFailures >= 2)
            guard !Task.isCancelled, realtimeGeneration == generation,
                  connection.recoveryRevision == connectionRevision else { return }
            if failures >= 2 { realtimeReconnectFailed = true }
            liveStatus = "兼容模式连接中断，正在自动重连"
            realtimeConnected = false
            realtimePausedAt = Date()
            let delay = retry.delay(failures: failures)
            if delay > .zero {
                do { try await Task.sleep(for: delay) } catch { return }
            }
        }
    }

    private static func needsLegacyRealtime(_ error: Error) -> Bool {
        // Offline/relay failures are not evidence that the server lacks v2.
        if let error = error as? ClientConnectionError {
            return error == .invalidResponse || error == .httpStatus(404)
        }
        return false
    }

    func scheduleRefresh(_ connection: PadConnection) {
        guard refreshWorker == nil, inventoryDirty else { return }
        let generation = realtimeGeneration
        refreshWorker = Task { @MainActor in
            defer { if realtimeGeneration == generation { refreshWorker = nil } }
            while !Task.isCancelled && connection.connected && inventoryDirty {
                do {
                    try await Task.sleep(for: .milliseconds(500))
                    if connection.busy { continue }
                    inventoryDirty = false
                    try await refreshInventory(connection)
                } catch {
                    if Task.isCancelled { return }
                    inventoryDirty = true
                    ClientFailureDiagnostics.log(error, operation: "PadRealtime.refresh")
                    liveStatus = "同步暂未完成，正在自动重试"
                    do { try await Task.sleep(for: .seconds(3)) } catch { return }
                }
            }
        }
    }

    /// HTTP reads never advance the stream checkpoint. Publish only after all
    /// pages arrive, and never replace a newer push or another host's state.
    func refreshInventory(_ connection: PadConnection) async throws {
        let scope = connection.automationNotificationScope
        inventoryGeneration += 1
        let generation = inventoryGeneration
        let api = ClientInventory(transport: try await connection.transport())
        let rows = try await api.completeInventory()
        try Task.checkCancellation()
        guard generation == inventoryGeneration, scope == connection.automationNotificationScope,
              connection.connected else { return }
        inventoryComplete = true
        guard projects != rows.projects || tasks != rows.tasks || sessions != rows.sessions else { return }
        projects = rows.projects
        tasks = rows.tasks
        sessions = rows.sessions
        rebuildGroups()
    }
}
