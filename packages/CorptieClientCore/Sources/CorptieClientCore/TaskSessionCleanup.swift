import Foundation
import Observation

public struct TaskSessionCleanupScope: Identifiable, Sendable {
    public let projectId: String
    public let automatic: Bool
    public var id: String { projectId }
    public init(projectId: String, automatic: Bool) {
        self.projectId = projectId
        self.automatic = automatic
    }
}

public struct TaskSessionCleanupItem: Decodable, Sendable, Identifiable {
    public enum State: String, Decodable, Sendable { case eligible, retained, pending, deleted, attention }
    public var id: String { taskId }
    public let taskId: String
    public let logicalSessionId: String
    public let sessionId: String?
    public var title: String?
    public var state: State
    public var reason: String?
    public let stamp: String?
    public let pinned: Bool?

    public init(taskId: String, logicalSessionId: String, sessionId: String, title: String) {
        self.taskId = taskId
        self.logicalSessionId = logicalSessionId
        self.sessionId = sessionId
        self.title = title
        self.state = .eligible
        self.stamp = nil
        self.pinned = nil
    }

    func retained(_ code: String) -> Self {
        var item = self
        item.state = .retained
        item.reason = code
        return item
    }
}

struct CleanupRequest: Encodable, Sendable {
    struct Target: Encodable, Sendable {
        let taskId: String
        let logicalSessionId: String
        let stamp: String?
    }
    let projectId: String
    let targets: [Target]?
    var requestId: String? = nil
    var verify: Bool? = nil
    var cursor: String? = nil
}

struct CleanupResponse: Decodable, Sendable {
    let requestId: String?
    let items: [TaskSessionCleanupItem]
    let next: String?
    let finished: Bool?
}

public struct TaskSessionCleanupClient: Sendable {
    let request: @Sendable (CleanupRequest?, String?) async throws -> CleanupResponse

    public init(transport: BackendTransport, paired: Bool) {
        let api = ClientSessionAPI(transport: transport)
        request = { body, id in try await api.cleanup(body, id: id, paired: paired) }
    }

    init(request: @escaping @Sendable (CleanupRequest?, String?) async throws -> CleanupResponse) {
        self.request = request
    }
}

@Observable @MainActor
public final class TaskSessionCleanup {
    public typealias Item = TaskSessionCleanupItem
    public typealias OpenClient = @MainActor () async throws -> TaskSessionCleanupClient
    public typealias Protected = @MainActor ([Item]) async throws -> Set<String>
    public typealias Completion = @MainActor (Notice) async -> Void
    public struct Notice: Identifiable {
        public enum Phase { case reversible, processing, reconciling, finished }
        public let id: String
        public var items: [Item]
        public var phase: Phase
        public var deleted: Int { items.filter { $0.state == .deleted }.count }
        public var retained: Int { items.filter { $0.state == .retained }.count }
        public var attention: Int { items.filter { $0.state == .attention }.count }
    }

    public private(set) var hiddenTaskIDs: Set<String> = []
    public private(set) var notices: [Notice] = []
    public private(set) var revision: UInt64 = 0
    @ObservationIgnored private var jobs: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var owners: [String: String] = [:]
    private let grace: Duration

    public init() { grace = .seconds(5) }
    init(grace: Duration) { self.grace = grace }

    private func hide(_ ids: Set<String>) {
        guard ids != hiddenTaskIDs else { return }
        hiddenTaskIDs = ids
        revision &+= 1
    }

    // A retained row may immediately be selected again while its original
    // batch is still processing other items. Only its current owner may reveal it.
    private func restore(_ items: [Item], ownedBy id: String) {
        for item in items where owners[item.id] == id { owners.removeValue(forKey: item.id) }
        hide(Set(owners.keys))
    }

    public func undo(_ id: String) {
        guard let notice = notices.first(where: { $0.id == id }), notice.phase == .reversible else { return }
        jobs.removeValue(forKey: id)?.cancel()
        notices.removeAll { $0.id == id }
        restore(notice.items, ownedBy: id)
    }

    public func cancelUnsent() {
        for notice in notices where notice.phase == .reversible { undo(notice.id) }
    }

    public func dismiss(_ id: String) {
        notices.removeAll { $0.id == id && $0.phase == .finished }
    }

    // Work suggestions use the same fixed targets as manual selection. Only
    // verify a few at a time, and never hold a DB transaction across Git I/O.
    public func page(_ scope: TaskSessionCleanupScope, cursor: String?, client: TaskSessionCleanupClient,
                     protected: Protected) async throws -> (items: [Item], next: String?) {
        let page = try await client.request(.init(projectId: scope.projectId, targets: nil, cursor: cursor), nil)
        let local = try await protected(page.items)
        return (page.items.map { item in
            if hiddenTaskIDs.contains(item.id) { return item.retained("RESOURCE_BUSY") }
            return local.contains(item.id) ? item.retained("LOCAL_DRAFT") : item
        }, page.next)
    }

    public func preview(_ projectId: String, items: [Item], client: TaskSessionCleanupClient, verify: Bool) async throws -> [Item] {
        let targets = items.map { CleanupRequest.Target(taskId: $0.id, logicalSessionId: $0.logicalSessionId, stamp: nil) }
        let result = try await client.request(.init(projectId: projectId, targets: targets, verify: verify), nil)
        guard items.count == result.items.count else { throw ClientConnectionError.invalidResponse }
        return zip(items, result.items).map { old, preview in
            var new = preview
            guard old.id == new.id, old.logicalSessionId == new.logicalSessionId, old.sessionId == new.sessionId,
                  old.stamp == nil || old.stamp == new.stamp || new.state == .retained else {
                return old.retained("CLEANUP_SCOPE_CHANGED")
            }
            new.title = new.title ?? old.title
            if new.state == .retained { return new }
            guard new.state == .eligible, new.stamp?.isEmpty == false else { return old.retained("PREVIEW_FAILED") }
            return new
        }
    }

    @discardableResult
    public func begin(projectId: String, selected: [Item], open: @escaping OpenClient,
                      protected: @escaping Protected, completed: @escaping Completion) -> Bool {
        var seen = hiddenTaskIDs
        let items = selected.filter { $0.state == .eligible && seen.insert($0.id).inserted }
        guard !items.isEmpty, items.count <= 500 else { return false }
        let id = UUID().uuidString
        let deadline = ContinuousClock.now.advanced(by: grace)
        for item in items { owners[item.id] = id }
        hide(seen)
        notices.insert(.init(id: id, items: items, phase: .reversible), at: 0)
        jobs[id] = Task { @MainActor in
            defer { jobs[id] = nil }
            do {
                let client = try await open()
                let checked = items.allSatisfy { $0.stamp != nil } ? items
                    : try await preview(projectId, items: items, client: client, verify: false)
                if checked.allSatisfy({ $0.state == .retained }) {
                    guard !Task.isCancelled else { return }
                    await finish(id, items: checked, completed: completed)
                    return
                }
                try await Task.sleep(until: deadline, clock: .continuous)
                let drafts = try await protected(checked)
                try Task.checkCancellation()
                guard let index = notices.firstIndex(where: { $0.id == id && $0.phase == .reversible }) else { return }
                guard ContinuousClock.now < deadline.advanced(by: .seconds(3)) else { undo(id); return }
                let ready = checked.map { drafts.contains($0.id) ? $0.retained("LOCAL_DRAFT") : $0 }
                let targets = ready.compactMap { item -> CleanupRequest.Target? in
                    guard item.state == .eligible, let stamp = item.stamp else { return nil }
                    return .init(taskId: item.id, logicalSessionId: item.logicalSessionId, stamp: stamp)
                }
                // The MainActor serializes expiry and undo. No await or
                // permanent mutation before the reversible phase is closed.
                notices[index].phase = .processing
                if targets.isEmpty {
                    await finish(id, items: ready, completed: completed)
                    return
                }
                let body = CleanupRequest(projectId: projectId, targets: targets, requestId: id)
                await follow(id, body: body, items: ready, client: client, completed: completed)
            } catch {
                guard !Task.isCancelled else { return }
                await finish(id, items: items.map { $0.retained("PREVIEW_FAILED") }, completed: completed)
            }
        }
        return true
    }

    private func follow(_ id: String, body: CleanupRequest, items: [Item],
                        client: TaskSessionCleanupClient, completed: Completion) async {
        var submitting = true
        var delay = 1
        var errors = 0
        while !Task.isCancelled {
            do {
                let response = try await client.request(submitting ? body : nil, submitting ? nil : id)
                guard response.requestId == id, response.items.count == body.targets?.count,
                      Set(response.items.map(\.id)).count == response.items.count else { throw ClientConnectionError.invalidResponse }
                let byID = Dictionary(uniqueKeysWithValues: response.items.map { ($0.id, $0) })
                let merged = try items.map { item -> Item in
                    if item.state == .retained { return item }
                    guard var updated = byID[item.id], updated.logicalSessionId == item.logicalSessionId,
                          updated.state != .eligible else { throw ClientConnectionError.invalidResponse }
                    updated.title = item.title
                    return updated
                }
                if response.finished == true && !merged.contains(where: { $0.state == .pending }) {
                    await finish(id, items: merged, completed: completed)
                    return
                }
                if let index = notices.firstIndex(where: { $0.id == id }) {
                    notices[index].phase = .processing
                    notices[index].items = merged
                    restore(merged.filter { $0.state == .retained }, ownedBy: id)
                }
                errors = 0
            } catch {
                guard let index = notices.firstIndex(where: { $0.id == id }) else { return }
                notices[index].phase = .reconciling
                errors += 1
                if errors >= 8 {
                    var results = notices[index].items
                    for i in results.indices where results[i].state == .eligible || results[i].state == .pending {
                        results[i].state = .attention
                        results[i].reason = "RECEIPT_UNAVAILABLE"
                    }
                    await finish(id, items: results, completed: completed)
                    return
                }
            }
            // Including a lost submit acknowledgement, every retry is GET.
            submitting = false
            try? await Task.sleep(for: .seconds(delay))
            delay = min(delay * 2, 15)
        }
    }

    private func finish(_ id: String, items: [Item], completed: Completion) async {
        guard let index = notices.firstIndex(where: { $0.id == id }) else { return }
        let notice = Notice(id: id, items: items, phase: .finished)
        notices[index] = notice
        restore(items.filter { $0.state != .deleted }, ownedBy: id)
        await completed(notice)
        restore(items.filter { $0.state == .deleted }, ownedBy: id)
        if notice.deleted == items.count {
            try? await Task.sleep(for: .seconds(4))
            dismiss(id)
        }
    }
}
