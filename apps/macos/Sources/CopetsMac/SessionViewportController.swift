import Combine
import Foundation

extension Notification.Name {
    static let consoleComposerFocusRequested = Notification.Name("consoleComposerFocusRequested")
    static let captureSessionTimelinePositions = Notification.Name("captureSessionTimelinePositions")
    static let sessionTimelineBecameVisible = Notification.Name("sessionTimelineBecameVisible")
    static let sessionTimelineSubmissionAccepted = Notification.Name("sessionTimelineSubmissionAccepted")
}

/// Position repository/cache, not a live viewport authority. The native host
/// owns user intent; persisted positions are initialization candidates only.
@MainActor
final class SessionViewportController: ObservableObject {
    static let shared = SessionViewportController()

    @Published private var hydrationRevision: UInt64 = 0
    var pendingCreationSessionID: String?
    private let hotCapacity: Int
    private let repository: SessionTimelinePositionRepository?
    private var positions: [String: AppKitChatTimelinePosition] = [:]
    private var timestamps: [String: Int64] = [:]
    private var recency: [String] = []
    private var pendingRepositoryWrites: [String: (AppKitChatTimelinePosition, Int64)] = [:]
    /// AppKit must render before the SQLite read completes. Keep that first
    /// viewport observation provisional so the default latest position cannot
    /// outrank a persisted reading anchor merely because it was observed now.
    /// A non-latest observation represents an actual scroll-away and therefore
    /// remains authoritative over the hydrated value.
    private var positionsObservedDuringHydration: [String: AppKitChatTimelinePosition] = [:]
    private var loads: [String: Task<Void, Never>] = [:]
    private var persistenceTask: Task<Void, Never>?

    init(
        hotCapacity: Int = 256,
        repository: SessionTimelinePositionRepository? = SessionTimelinePositionRepository.shared
    ) {
        self.hotCapacity = max(1, hotCapacity)
        self.repository = repository
    }

    func position(for sessionID: String) -> AppKitChatTimelinePosition? { positions[sessionID] }

    func hydrate(_ sessionID: String) {
        guard positions[sessionID] == nil, loads[sessionID] == nil, let repository else { return }
        loads[sessionID] = Task { @MainActor [weak self] in
            let record = try? await repository.load(sessionID: sessionID)
            guard !Task.isCancelled else { return }
            guard let self else { return }
            self.loads[sessionID] = nil
            let observed = self.positionsObservedDuringHydration.removeValue(forKey: sessionID)
            if let observed, !observed.followsLatest {
                // User input during hydration has higher authority than an old
                // disk anchor. Commit it only after removing the load marker.
                self.store(observed, for: sessionID)
                return
            }
            if let record, record.savedAtMilliseconds >= (self.timestamps[sessionID] ?? -1) {
                self.positions[sessionID] = record.position
                self.timestamps[sessionID] = record.savedAtMilliseconds
                self.touch(sessionID)
                self.trimHotCache()
                // Hydration can supply the initial semantic anchor after a cold
                // selection, so publish exactly once. Gesture-driven stores never
                // invalidate the SwiftUI tree or compete with AppKit scrolling.
                self.hydrationRevision &+= 1
                return
            }
            if let observed {
                // No persisted position exists: the provisional latest
                // observation becomes this Session's initial semantic state.
                self.store(observed, for: sessionID)
            }
        }
    }

    func discardPendingHydration(for sessionID: String) {
        guard let task = loads.removeValue(forKey: sessionID) else { return }
        task.cancel()
        if let observed = positionsObservedDuringHydration.removeValue(forKey: sessionID) {
            store(observed, for: sessionID)
        }
    }

    func store(_ position: AppKitChatTimelinePosition, for sessionID: String) {
        if loads[sessionID] != nil, positions[sessionID] == nil {
            positionsObservedDuringHydration[sessionID] = position
            return
        }
        guard positions[sessionID] != position else { return }
        let timestamp = max(Int64(Date().timeIntervalSince1970 * 1_000), (timestamps[sessionID] ?? -1) + 1)
        positions[sessionID] = position
        timestamps[sessionID] = timestamp
        touch(sessionID)
        trimHotCache()
        if repository != nil { pendingRepositoryWrites[sessionID] = (position, timestamp) }
        schedulePersistence()
    }

    func persistNow() {
        Task { [weak self] in await self?.flush() }
    }

    /// AppKit delivers the final viewport capture synchronously during
    /// `applicationWillTerminate`. Drain the already captured values before
    /// returning so the process cannot exit between scheduling and SQLite.
    /// This bounded wait is termination-only; gesture-time stores remain fully
    /// asynchronous and never block the main actor.
    @discardableResult
    func persistSynchronouslyForTermination(timeout: TimeInterval = 2) -> Bool {
        persistenceTask?.cancel()
        persistenceTask = nil
        guard let repository, !pendingRepositoryWrites.isEmpty else { return true }
        let writes = pendingRepositoryWrites
        pendingRepositoryWrites.removeAll(keepingCapacity: true)
        let completed = DispatchSemaphore(value: 0)
        Task.detached(priority: .userInitiated) {
            for (sessionID, (position, timestamp)) in writes {
                try? await repository.upsert(
                    position,
                    for: sessionID,
                    savedAtMilliseconds: timestamp
                )
            }
            try? await repository.flush()
            completed.signal()
        }
        return completed.wait(timeout: .now() + max(0, timeout)) == .success
    }

    func removeDeletedSession(_ sessionID: String) async throws {
        loads[sessionID]?.cancel()
        await loads[sessionID]?.value
        pendingRepositoryWrites[sessionID] = nil
        positionsObservedDuringHydration[sessionID] = nil
        positions[sessionID] = nil
        timestamps[sessionID] = nil
        recency.removeAll { $0 == sessionID }
        try await repository?.delete(sessionID: sessionID)
    }

    func flush() async {
        persistenceTask?.cancel()
        persistenceTask = nil
        if let repository, !pendingRepositoryWrites.isEmpty {
            let writes = pendingRepositoryWrites
            pendingRepositoryWrites.removeAll(keepingCapacity: true)
            for (sessionID, (position, timestamp)) in writes {
                try? await repository.upsert(position, for: sessionID, savedAtMilliseconds: timestamp)
            }
        }
    }

    private func touch(_ sessionID: String) {
        recency.removeAll { $0 == sessionID }
        recency.append(sessionID)
    }

    private func trimHotCache() {
        while positions.count > hotCapacity, let oldest = recency.first {
            recency.removeFirst()
            positions[oldest] = nil
            timestamps[oldest] = nil
        }
    }

    private func schedulePersistence() {
        guard persistenceTask == nil else { return }
        persistenceTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(500))
            guard !Task.isCancelled else { return }
            await self?.flush()
        }
    }
}
