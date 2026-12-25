import Foundation
import CorptieClientCore

enum StateStreamLivenessPolicy {
    // Backend emits a heartbeat every 15 seconds. Two missed heartbeats plus a
    // small scheduling margin is enough to declare the transport unavailable;
    // retaining a stale `running` Session longer makes a dead Worker look busy.
    static let inactivityTimeout: TimeInterval = 35

    static func hasExpired(
        lastActivityAt: Date,
        now: Date = Date(),
        timeout: TimeInterval = inactivityTimeout
    ) -> Bool {
        now.timeIntervalSince(lastActivityAt) >= timeout
    }
}

/// Decode on a dedicated serial executor; only typed, Sendable values cross
/// back to the main actor that owns AppStateStore.
actor StateStreamDecoder {
    enum Frame: Sendable {
        case snapshot(StateSnapshotEnvelope)
        case changes(StateChangeSetEnvelope)
        case terminal(LiveSessionTerminal)
        case syncPending
        case ignored
    }
    private let decoder: JSONDecoder = {
        let value = JSONDecoder()
        value.keyDecodingStrategy = .convertFromSnakeCase
        return value
    }()
    func decodeSnapshot(_ data: Data) throws -> StateSnapshotEnvelope {
        try decoder.decode(StateSnapshotEnvelope.self, from: data)
    }
    func decodeFrame(name: String, data: String) throws -> Frame {
        guard let bytes = data.data(using: .utf8), !bytes.isEmpty else { return .ignored }
        switch name {
        case "state-snapshot": return .snapshot(try decodeSnapshot(bytes))
        case "state-change-set": return .changes(try decoder.decode(StateChangeSetEnvelope.self, from: bytes))
        case "session-terminal": return .terminal(try decoder.decode(LiveSessionTerminal.self, from: bytes))
        case "state-sync-pending": return .syncPending
        default: return .ignored
        }
    }
}

@MainActor
final class AppStateSyncController {
    static let shared = AppStateSyncController()

    private let store: AppStateStore
    private let baseURL: URL
    private let transport: BackendTransport
    private let artifactsChanged: () -> Void
    private let decoder = StateStreamDecoder()
    private var streamTask: Task<Void, Never>?
    private var streamWatchdogTask: Task<Void, Never>?
    private var streamConnected = false
    private var streamGeneration: UInt64 = 0
    private var streamLastActivityAt = Date()
    private var snapshotRequestGeneration: UInt64 = 0
    private var backgroundActivity: NSObjectProtocol?
    private var snapshotTask: Task<Void, Never>?
    private var repairTask: Task<Void, Never>?
    private var repairRevision: Int64 = 0
    private var successfulSnapshots: UInt64 = 0
    private var snapshotMinimumRevision: Int64 = 0
    private var processingGeneration: UInt64?

    /// State change-sets arriving inside this window are applied as a single
    /// `@Published state` publication. The backend already coalesces at 20ms,
    /// but several server paths bypass that timer; applying each frame on its
    /// own invalidated every `$state` subscriber during Agent streaming.
    private static let changeSetBatchWindow = Duration.milliseconds(40)
    private var pendingChangeSets: [StateChangeSetEnvelope] = []
    private var pendingChangeSetGeneration: UInt64?
    private var changeSetFlushTask: Task<Void, Never>?

    init(store: AppStateStore = .shared, baseURL: URL = CorptieAppEnvironment.backendBaseURL,
         transport: BackendTransport = CorptieAppEnvironment.backendTransport,
         artifactsChanged: @escaping () -> Void = { ArtifactAPIClient.shared.refreshLoadedCollectionsAfterExternalChange() }) {
        self.store = store; self.baseURL = baseURL; self.transport = transport
        self.artifactsChanged = artifactsChanged
    }

    var isProcessingEvents: Bool { processingGeneration == streamGeneration || snapshotTask != nil }

    func start() {
        guard streamTask == nil else { return }
        beginBackgroundActivityIfNeeded()
        restartStream(refreshSnapshotFirst: true)
    }

    /// Foreground activation is a liveness hint, not a correctness trigger.
    /// Preserve a healthy stream so clicking the window cannot be what makes a
    /// backend Session reach terminal state. Only a missing/stale stream gets a
    /// snapshot-backed recovery.
    func recoverAfterActivation(now: Date = Date()) {
        guard streamTask != nil else {
            start()
            return
        }
        guard !isProcessingEvents, StateStreamLivenessPolicy.hasExpired(
            lastActivityAt: streamLastActivityAt,
            now: now
        ) else { return }
        restartStream(refreshSnapshotFirst: true)
    }

    func recoverAfterWake() {
        beginBackgroundActivityIfNeeded()
        restartStream(refreshSnapshotFirst: true)
    }

    func stop() {
        streamTask?.cancel()
        streamTask = nil
        streamWatchdogTask?.cancel()
        streamWatchdogTask = nil
        streamGeneration &+= 1
        cancelSnapshotRefresh()
        discardPendingChangeSets()
        processingGeneration = nil
        if let backgroundActivity {
            ProcessInfo.processInfo.endActivity(backgroundActivity)
            self.backgroundActivity = nil
        }
    }

    private func cancelSnapshotRefresh() {
        repairTask?.cancel()
        repairTask = nil
        repairRevision = 0
        snapshotRequestGeneration &+= 1
        snapshotTask?.cancel(); snapshotTask = nil
        snapshotMinimumRevision = 0
    }

    func refreshSnapshot(minimumRevision: Int64 = 0) async {
        guard ChatTimelineFeatureFlags.current.fixtureMode == .disabled, !Task.isCancelled else { return }
        snapshotMinimumRevision = max(snapshotMinimumRevision, minimumRevision)
        if let snapshotTask { await snapshotTask.value; return }
        snapshotRequestGeneration &+= 1
        let requestGeneration = snapshotRequestGeneration
        let task = Task { [weak self] in
            guard let self else { return }
            await self.loadSnapshot(requestGeneration: requestGeneration)
        }
        snapshotTask = task
        await task.value
    }

    private func loadSnapshot(requestGeneration: UInt64) async {
        defer {
            if requestGeneration == snapshotRequestGeneration {
                snapshotTask = nil
                snapshotMinimumRevision = 0
            }
        }
        do {
            // At most one follow-up if a newer gap arrives during the first read.
            // A persistently stale backend must not create a tight recovery loop.
            for _ in 0..<2 {
                try Task.checkCancellation()
                let (data, response) = try await transport.data(for:
                    URLRequest(url: baseURL.appending(path: "state/snapshot")))
                try Self.requireSuccess(response)
                let snapshot = try await decoder.decodeSnapshot(data)
                guard !Task.isCancelled, requestGeneration == snapshotRequestGeneration else { return }
                if case .applied = store.apply(snapshot: snapshot) { artifactsChanged() }
                if store.revision >= snapshotMinimumRevision {
                    successfulSnapshots &+= 1
                    return
                }
            }
            store.reportSyncError("State snapshot has not reached the required revision.")
        } catch {
            guard !Task.isCancelled, requestGeneration == snapshotRequestGeneration else { return }
            store.reportSyncError(Self.syncErrorMessage(error))
        }
    }

    func hydrateSession(_ id: String, workerSessionID: String? = nil) async -> TaskSession? {
        if let session = store.session(id) {
            guard workerSessionID == nil || session.workerSessionId == workerSessionID else { return nil }
            return session
        }
        guard !ClientWorkspaceScope.isScoped(id) else { return nil }
        // A newly created conflict worker can precede its inventory event.
        // Resolve an explicit pair without downloading the entire workspace.
        if let workerSessionID {
            guard !ClientWorkspaceScope.isScoped(workerSessionID) else { return nil }
            do {
                let url = SessionsResponse.lookupURL(baseURL: baseURL, id: id, archived: false)
                let (data, response) = try await transport.data(for: URLRequest(url: url))
                try Task.checkCancellation()
                try Self.requireSuccess(response)
                guard let row = try JSONDecoder().decode(SessionsResponse.self, from: data).sessions.first,
                      row.id == id, row.workerSessionId == workerSessionID, row.archived != true,
                      row.resolvedSessionKind == .worker, row.isVisibleInSessionList else { return nil }
                return store.acceptCreatedSession(row)
            } catch {
                if !Task.isCancelled { ClientFailureDiagnostics.log(error, operation: "AppStateSync.hydrateWorker") }
                return nil
            }
        }
        if let session = sessionMatchingPendingSelection(id, in: store.sessions) { return session }
        await refreshSnapshot()
        return sessionMatchingPendingSelection(id, in: store.sessions)
    }

    private func restartStream(refreshSnapshotFirst: Bool) {
        guard ChatTimelineFeatureFlags.current.fixtureMode == .disabled else { return }
        beginBackgroundActivityIfNeeded()
        streamTask?.cancel()
        streamWatchdogTask?.cancel()
        cancelSnapshotRefresh()
        discardPendingChangeSets()
        processingGeneration = nil
        streamGeneration &+= 1
        let generation = streamGeneration
        streamLastActivityAt = Date()
        store.setLiveStateSyncPending(true)

        streamTask = Task { [weak self] in
            guard let self else { return }
            if refreshSnapshotFirst { Task { await self.refreshSnapshot() } }
            guard !Task.isCancelled, generation == streamGeneration else { return }
            streamLastActivityAt = Date()
            while !Task.isCancelled, generation == streamGeneration {
                await consumeStream(generation: generation)
                guard !Task.isCancelled, generation == streamGeneration else { return }
                // Until catch-up arrives, the last running turn may have ended offline.
                store.setLiveStateSyncPending(true)
                try? await Task.sleep(for: .seconds(2))
            }
        }
        streamWatchdogTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(10))
                guard !Task.isCancelled, let self, generation == self.streamGeneration else { return }
                guard self.processingGeneration != generation,
                      StateStreamLivenessPolicy.hasExpired(lastActivityAt: self.streamLastActivityAt) else {
                    continue
                }
                self.store.reportSyncError("Session state stream stopped receiving heartbeats.")
                self.restartStream(refreshSnapshotFirst: true)
                return
            }
        }
    }

    private func beginBackgroundActivityIfNeeded() {
        guard backgroundActivity == nil else { return }
        backgroundActivity = ProcessInfo.processInfo.beginActivity(
            options: [.background],
            reason: "Keep Corptie Session state and completion notifications current"
        )
    }

    private func consumeStream(generation: UInt64) async {
        streamConnected = false
        defer { if generation == streamGeneration { streamConnected = false } }
        do {
            var components = URLComponents(
                url: baseURL.appending(path: "state/events"),
                resolvingAgainstBaseURL: false
            )!
            components.queryItems = [URLQueryItem(name: "after", value: String(store.revision))]
            var request = URLRequest(url: components.url!)
            request.timeoutInterval = .infinity
            let (bytes, response) = try await transport.bytes(for: request)
            try Self.requireSuccess(response)
            guard generation == streamGeneration else { return }
            streamConnected = true
            store.reportStateStreamConnected()
            streamLastActivityAt = Date()
            for try await event in ServerSentEventStream.events(from: bytes) {
                guard !Task.isCancelled, generation == streamGeneration else { return }
                streamLastActivityAt = Date()
                if event.isComment { continue }
                guard await processFrame(event, generation: generation) else { return }
            }
            // A clean stream close still has to commit the final batch.
            _ = await flushPendingChangeSets(generation: generation)
        } catch {
            discardPendingChangeSets()
            guard !Task.isCancelled, generation == streamGeneration else { return }
            store.reportSyncError(Self.syncErrorMessage(error))
        }
    }

    private func discardPendingChangeSets() {
        changeSetFlushTask?.cancel()
        changeSetFlushTask = nil
        pendingChangeSets.removeAll(keepingCapacity: true)
        pendingChangeSetGeneration = nil
    }

    private func enqueueChangeSet(_ changes: StateChangeSetEnvelope, generation: UInt64) {
        if pendingChangeSetGeneration != generation {
            changeSetFlushTask?.cancel()
            changeSetFlushTask = nil
            pendingChangeSets.removeAll(keepingCapacity: true)
            pendingChangeSetGeneration = generation
        }
        pendingChangeSets.append(changes)
        guard changeSetFlushTask == nil else { return }
        changeSetFlushTask = Task { [weak self] in
            try? await Task.sleep(for: Self.changeSetBatchWindow)
            guard let self, !Task.isCancelled else { return }
            _ = await self.flushPendingChangeSets(generation: generation)
        }
    }

    @discardableResult
    private func flushPendingChangeSets(generation: UInt64) async -> Bool {
        changeSetFlushTask?.cancel()
        changeSetFlushTask = nil
        guard generation == streamGeneration else {
            pendingChangeSets.removeAll(keepingCapacity: true)
            pendingChangeSetGeneration = nil
            return false
        }
        guard pendingChangeSetGeneration == generation, !pendingChangeSets.isEmpty else { return true }
        let batch = pendingChangeSets
        pendingChangeSets.removeAll(keepingCapacity: true)
        let result = store.apply(changeSets: batch)
        if result.hasArtifactInvalidations { artifactsChanged() }
        guard let gapRevision = result.gapRevision else { return true }
        repairDurableState(generation: generation, minimumRevision: gapRevision)
        return true
    }

    private func repairDurableState(generation: UInt64, minimumRevision: Int64 = 0) {
        repairRevision = max(repairRevision, minimumRevision)
        store.setLiveStateSyncPending(true)
        guard repairTask == nil else { return }
        repairTask = Task { [weak self] in
            guard let self else { return }
            var delay: Duration = .seconds(2)
            while !Task.isCancelled && generation == streamGeneration {
                let before = successfulSnapshots
                await refreshSnapshot(minimumRevision: repairRevision)
                guard !Task.isCancelled, generation == streamGeneration else { return }
                if successfulSnapshots != before && store.revision >= repairRevision {
                    repairTask = nil
                    repairRevision = 0
                    store.setLiveStateSyncPending(!streamConnected)
                    return
                }
                try? await Task.sleep(for: delay)
                delay = min(delay * 2, .seconds(60))
            }
        }
    }

    private func processFrame(_ event: ServerSentEvent, generation: UInt64) async -> Bool {
        processingGeneration = generation
        defer {
            if processingGeneration == generation { processingGeneration = nil }
            if generation == streamGeneration { streamLastActivityAt = Date() }
        }
        return await applyFrame(eventName: event.name, data: event.data, generation: generation)
    }

    private func applyFrame(eventName: String, data: String, generation: UInt64) async -> Bool {
        do {
            let frame = try await decoder.decodeFrame(name: eventName, data: data)
            guard !Task.isCancelled, generation == streamGeneration else { return false }
            switch frame {
            case .terminal(let terminal):
                store.applyLiveTerminal(terminal)
            case .syncPending:
                store.setLiveStateSyncPending(true)
            case .snapshot(let snapshot):
                // Snapshots supersede the stream revision, so drain any pending
                // change-sets first instead of silently dropping them.
                guard await flushPendingChangeSets(generation: generation) else { return false }
                if case .applied = store.apply(snapshot: snapshot) { artifactsChanged() }
                if snapshot.revision >= repairRevision {
                    repairTask?.cancel()
                    repairTask = nil
                    repairRevision = 0
                    store.setLiveStateSyncPending(false)
                }
            case .changes(let changes):
                if repairTask == nil { store.setLiveStateSyncPending(false) }
                enqueueChangeSet(changes, generation: generation)
            case .ignored: break
            }
            return true
        } catch {
            discardPendingChangeSets()
            guard !Task.isCancelled, generation == streamGeneration else { return false }
            store.reportSyncError(Self.syncErrorMessage(error))
            repairDurableState(generation: generation)
            return true
        }
    }

    static func syncErrorMessage(_ error: Error) -> String {
        switch error {
        case let DecodingError.keyNotFound(key, context):
            return "状态数据缺少字段 \(codingPath(context.codingPath + [key]))：\(context.debugDescription)"
        case let DecodingError.typeMismatch(_, context):
            return "状态数据字段类型错误 \(codingPath(context.codingPath))：\(context.debugDescription)"
        case let DecodingError.valueNotFound(_, context):
            return "状态数据缺少必需值 \(codingPath(context.codingPath))：\(context.debugDescription)"
        case let DecodingError.dataCorrupted(context):
            return "状态数据格式错误 \(codingPath(context.codingPath))：\(context.debugDescription)"
        default:
            return error.localizedDescription
        }
    }

    private static func codingPath(_ path: [any CodingKey]) -> String {
        let rendered = path.map { key in
            key.intValue.map { "[\($0)]" } ?? key.stringValue
        }.joined(separator: ".")
        return rendered.isEmpty ? "<root>" : rendered.replacingOccurrences(of: ".[", with: "[")
    }

    private static func requireSuccess(_ response: URLResponse) throws {
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            throw URLError(.badServerResponse)
        }
    }
}
