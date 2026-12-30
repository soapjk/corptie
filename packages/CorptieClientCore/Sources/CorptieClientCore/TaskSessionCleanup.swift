import Foundation
import Observation

public struct TaskSessionCleanupScope: Identifiable, Sendable {
    public let projectId: String
    public let completedOnly: Bool
    public var id: String { projectId }
    public init(projectId: String, completedOnly: Bool) {
        self.projectId = projectId
        self.completedOnly = completedOnly
    }

    public func canSelect(_ item: TaskSessionCleanupItem, verified: Set<String>,
                          failure: TaskSessionCleanup.PreviewFailure?) -> Bool {
        item.state == .eligible && failure?.blocksSubmission != true && (!completedOnly || verified.contains(item.id))
    }
}

public struct TaskSessionCleanupItem: Decodable, Sendable, Identifiable {
    public enum State: String, Decodable, Sendable { case eligible, retained, pending, deleted, attention }
    public enum Check: String, Codable, Sendable { case inspecting, reviewing, unavailable }
    public var id: String { workerSessionId }
    public let workerSessionId: String
    public let logicalSessionId: String
    public let sessionId: String?
    public var title: String?
    public var state: State
    public var reason: String?
    public let reviewReason: String?
    public let recommendCleanup: Bool?
    public private(set) var checking: Check?
    public let stamp: String?
    public var recommended: Bool { recommendCleanup == true && pinned != true }
    public let pinned: Bool?

    public init(workerSessionId: String, logicalSessionId: String, sessionId: String, title: String) {
        self.workerSessionId = workerSessionId
        self.logicalSessionId = logicalSessionId
        self.sessionId = sessionId
        self.title = title
        self.state = .eligible
        self.reviewReason = nil
        self.recommendCleanup = nil
        self.stamp = nil
        self.pinned = nil
    }

    // The Mac selection and draft stores use a device-scoped logical ID. The
    // server stamp still binds the inspected runtime through submit and verify.
    init(_ item: Self, scope: ClientWorkspaceScope) {
        workerSessionId = scope.scopedID(item.workerSessionId)
        logicalSessionId = scope.scopedID(item.logicalSessionId)
        sessionId = item.sessionId == nil ? nil : logicalSessionId
        title = item.title
        state = item.state
        reason = item.reason
        reviewReason = item.reviewReason
        recommendCleanup = item.recommendCleanup
        checking = item.checking
        stamp = item.stamp
        pinned = item.pinned
    }

    func retained(_ code: String) -> Self {
        var item = self
        item.state = .retained
        item.reason = code
        item.checking = nil
        return item
    }
}

/// Selection belongs to the entire sheet. Search only changes which rows an
/// action can reach, and a late review cannot overwrite an explicit edit.
public struct TaskSessionCleanupSelection {
    public typealias Item = TaskSessionCleanupItem
    public static let limit = 500
    public private(set) var selected = Set<String>()
    public private(set) var edited = false
    private var verified = Set<String>()

    public init() {}

    public mutating func acceptPreview(_ item: Item) {
        guard item.state == .eligible, item.sessionId != nil, item.stamp?.isEmpty == false else {
            verified.remove(item.id)
            selected.remove(item.id)
            return
        }
        verified.insert(item.id)
        guard !edited else { return }
        if item.recommended {
            if selected.count < Self.limit { selected.insert(item.id) }
        } else {
            selected.remove(item.id)
        }
    }

    public mutating func set(_ rows: [Item], checked: Bool) {
        edited = true
        for row in rows where row.state == .eligible {
            if checked {
                if selected.count == Self.limit { break }
                selected.insert(row.id)
            } else {
                selected.remove(row.id)
            }
        }
    }

    public mutating func restoreRecommendations(_ items: [Item]) {
        edited = false
        selected = Set(items.lazy.filter { [verified] in $0.recommended && $0.state == .eligible && verified.contains($0.id) }
            .prefix(Self.limit).map(\.id))
    }

    public struct ListRows {
        public fileprivate(set) var recommended: [Item] = []
        public fileprivate(set) var other: [Item] = []
        public fileprivate(set) var protected: [Item] = []
        public fileprivate(set) var chosen: [Item] = []
        public fileprivate(set) var visibleSelected = 0
        public fileprivate(set) var totalSelectable = 0
        public var selectableCount: Int { recommended.count + other.count }
        public var hiddenSelected: Int { chosen.count - visibleSelected }
    }

    public func rows(_ items: [Item], scope: TaskSessionCleanupScope, query: String, onlySelected: Bool,
                     failure: TaskSessionCleanup.PreviewFailure?) -> ListRows {
        var result = ListRows()
        for item in items {
            let selectable = scope.canSelect(item, verified: verified, failure: failure)
            let chosen = selectable && selected.contains(item.id)
            if selectable { result.totalSelectable += 1 }
            if chosen { result.chosen.append(item) }
            guard (!onlySelected || chosen), query.isEmpty || (item.title ?? item.id).localizedCaseInsensitiveContains(query)
            else { continue }
            if chosen { result.visibleSelected += 1 }
            if !selectable { result.protected.append(item) }
            else if scope.completedOnly && item.recommended { result.recommended.append(item) }
            else { result.other.append(item) }
        }
        return result
    }
}

/// A sheet watches only rows that the host is still preparing. Keep the
/// original order and the user's selection while batches arrive.
public struct TaskSessionCleanupPreview {
    public private(set) var items: [TaskSessionCleanupItem] = []
    public var selection = TaskSessionCleanupSelection()
    fileprivate var pending: [String: Int] = [:]
    public private(set) var total = 0
    public private(set) var inspecting = 0
    public private(set) var unavailable = 0
    public var completed: Int { total - pending.count }
    public var isChecking: Bool { !pending.isEmpty }

    public init() {}

    public mutating func append(_ page: [TaskSessionCleanupItem], completedOnly: Bool) {
        let first = items.count
        items.append(contentsOf: page)
        guard completedOnly else { return }
        for index in first..<items.count { record(index, initial: true) }
    }

    private mutating func record(_ index: Int, initial: Bool) {
        let item = items[index]
        selection.acceptPreview(item)
        switch item.checking {
        case .inspecting, .reviewing:
            if initial { total += 1 }
            if item.checking == .inspecting { inspecting += 1 }
            pending[item.id] = index
        case .unavailable: unavailable += 1
        case nil: break
        }
    }

    public mutating func apply(_ updates: [TaskSessionCleanupItem]) throws {
        for item in updates {
            guard let index = pending.removeValue(forKey: item.id) else { throw ClientConnectionError.invalidResponse }
            let old = items[index]
            if old.checking == .inspecting { inspecting -= 1 }
            if item.logicalSessionId != old.logicalSessionId || item.sessionId != old.sessionId
                || (item.state == .eligible && old.stamp != nil && item.stamp != old.stamp) {
                items[index] = old.retained("CLEANUP_SCOPE_CHANGED")
            } else {
                items[index] = item
            }
            record(index, initial: false)
        }
    }
}

struct CleanupRequest: Encodable, Sendable {
    enum Intent: String, Encodable, Sendable { case single, batch, completed }
    enum Check: String, Encodable, Sendable { case start, progress }
    struct Target: Encodable, Sendable {
        let workerSessionId: String
        let logicalSessionId: String
        let stamp: String?
        var checking: TaskSessionCleanupItem.Check? = nil
    }
    let projectId: String
    let targets: [Target]?
    var intent: Intent = .batch
    var requestId: String? = nil
    var verify: Bool? = nil
    var cursor: String? = nil
    var includeManual: Bool? = nil
    var check: Check? = nil
}

struct ProjectAutomationNotice: Decodable, Sendable {
    enum Kind: String, Decodable, Sendable { case cleanup, advance, cleanupFailed, advanceFailed }
    let id: String
    let kind: Kind
    let reason: String?
}

struct CleanupResponse: Decodable, Sendable {
    var notices: [ProjectAutomationNotice]? = nil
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

    public init(workspace transport: BackendTransport) throws {
        guard let scope = transport.workspaceScope else { throw ClientConnectionError.invalidCredential }
        let api = ClientSessionAPI(transport: transport)
        request = { body, id in
            let input = try body.map { value in
                CleanupRequest(projectId: try scope.resourceID(value.projectId),
                    targets: try value.targets?.map { target in
                        .init(workerSessionId: try scope.resourceID(target.workerSessionId),
                              logicalSessionId: try scope.resourceID(target.logicalSessionId), stamp: target.stamp,
                              checking: target.checking)
                    }, intent: value.intent, requestId: value.requestId, verify: value.verify, cursor: value.cursor,
                    includeManual: value.includeManual, check: value.check)
            }
            let response = try await api.cleanup(input, id: id, paired: true)
            return CleanupResponse(notices: response.notices, requestId: response.requestId,
                items: response.items.map { TaskSessionCleanupItem($0, scope: scope) },
                next: response.next, finished: response.finished)
        }
    }

    func automationNotices(projectID: String) async throws -> [ProjectAutomationNotice] {
        let response = try await request(CleanupRequest(projectId: projectID, targets: nil), "notices")
        return response.notices ?? []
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
    public typealias Review = @MainActor (_ reason: String) -> Bool

    public enum PreviewFailure: Equatable, Sendable {
        case storeTimeout, disconnected, denied, update(ClientUpdateRequired), incomplete

        public init(_ error: any Error) {
            if let update = error as? ClientUpdateRequired { self = .update(update); return }
            let service = error as? ClientServiceFailure
            let code = service?.code ?? (error as? DevicePairingFailure)?.code
            let status: Int?
            if case ClientConnectionError.httpStatus(let value) = error { status = value }
            else { status = service?.statusCode }
            if status == 401 || status == 403 || error as? ClientConnectionError == .invalidCredential {
                self = .denied
                return
            }
            switch code {
            case "STORE_READ_TIMEOUT": self = .storeTimeout
            case "TASK_DELETE_FORBIDDEN", "DEVICE_AUTH_CHANGED", "INVALID_CREDENTIAL", "HOST_ACCESS_DENIED": self = .denied
            case "HOST_CONNECTION_LOST", "SSH_CONNECTION_UNAVAILABLE": self = .disconnected
            default: self = error is URLError ? .disconnected : .incomplete
            }
        }

        public var blocksSubmission: Bool {
            switch self {
            case .denied, .update: true
            case .storeTimeout, .disconnected, .incomplete: false
            }
        }
    }

    public struct UndoWindow: Equatable, Sendable {
        public let requestID: String
        public let workerSessionID: String
        let sessionID: String
        let deadline: ContinuousClock.Instant
        let duration: Duration

        public func remaining(at now: ContinuousClock.Instant = ContinuousClock.now) -> (fraction: Double, seconds: Int) {
            let left = min(duration, now.duration(to: deadline))
            guard left > .zero else { return (0, 0) }
            return (left / duration, Int((left / .seconds(1)).rounded(.up)))
        }
    }

    public enum RowState: Equatable, Sendable {
        case undo(UndoWindow)
        case processing, reconciling, syncing
    }

    public struct Notice: Identifiable {
        public enum Phase { case reversible, processing, reconciling, finished }
        public let id: String
        public var items: [Item]
        public var phase: Phase
        public var completedOnly = false
        public var deleted: Int { items.filter { $0.state == .deleted }.count }
        public var retained: Int { items.filter { $0.state == .retained }.count }
        public var attention: Int { items.filter { $0.state == .attention }.count }
        public var keptOccupiedWorktree: Bool {
            items.contains { $0.state == .deleted && $0.reason == "WORKTREE_RETAINED_FOR_PROCESS" }
        }
    }

    public private(set) var hiddenWorkerSessionIDs: Set<String> = []
    public private(set) var notices: [Notice] = []
    public private(set) var revision: UInt64 = 0
    @ObservationIgnored private var jobs: [String: Task<Void, Never>] = [:]
    // Receipts can omit the runtime session ID. Keep the original binding until the row is released.
    private var owners: [String: UndoWindow] = [:]
    private let grace: Duration

    public init() { grace = .seconds(5) }
    init(grace: Duration) { self.grace = grace }

    public func rowState(workerSessionID: String?, sessionID: String?) -> RowState? {
        // Only the selected rows need to observe receipt updates.
        guard let workerSessionID, let window = owners[workerSessionID], window.sessionID == sessionID else { return nil }
        switch notices.first(where: { $0.id == window.requestID })?.phase {
        case .reversible: return .undo(window)
        case .processing: return .processing
        case .reconciling: return .reconciling
        // Only deleted rows remain owned while the inventory refreshes. The
        // completion handler may already have dismissed the finished notice.
        case .finished, nil: return hiddenWorkerSessionIDs.contains(workerSessionID) ? .syncing : nil
        }
    }

    public func undoWindow(workerSessionID: String?, sessionID: String?) -> UndoWindow? {
        guard case let .undo(window) = rowState(workerSessionID: workerSessionID, sessionID: sessionID) else { return nil }
        return window
    }

    public func batchUndoWindow(for notice: Notice) -> UndoWindow? {
        guard notice.completedOnly, notice.phase == .reversible, let first = notice.items.first,
              let window = undoWindow(workerSessionID: first.id, sessionID: first.sessionId),
              window.requestID == notice.id else { return nil }
        return window
    }

    public func isPending(_ workerSessionID: String) -> Bool {
        owners[workerSessionID] != nil
    }

    private func hide(_ ids: Set<String>) {
        guard ids != hiddenWorkerSessionIDs else { return }
        hiddenWorkerSessionIDs = ids
        revision &+= 1
    }

    // A retained row may immediately be selected again while its original
    // batch is still processing other items. Only its current owner may reveal it.
    private func restore(_ items: [Item], ownedBy id: String) {
        guard !items.isEmpty else { return }
        var hidden = hiddenWorkerSessionIDs
        var active = owners
        for item in items where active[item.id]?.requestID == id {
            active[item.id] = nil
            hidden.remove(item.id)
        }
        if active.count != owners.count { owners = active }
        hide(hidden)
    }

    public func undo(_ window: UndoWindow, entireBatch: Bool = false) {
        guard owners[window.workerSessionID] == window, ContinuousClock.now < window.deadline,
              let index = notices.firstIndex(where: { $0.id == window.requestID && $0.phase == .reversible }) else { return }
        if entireBatch || notices[index].items.count == 1 {
            cancel(window.requestID)
        } else if let item = notices[index].items.firstIndex(where: { $0.id == window.workerSessionID }) {
            let restored = notices[index].items.remove(at: item)
            restore([restored], ownedBy: window.requestID)
        }
    }

    public func canUndoBatch(_ window: UndoWindow) -> Bool {
        (notices.first { $0.id == window.requestID }?.items.count ?? 0) > 1
    }

    private func cancel(_ id: String) {
        guard let notice = notices.first(where: { $0.id == id }), notice.phase == .reversible else { return }
        jobs.removeValue(forKey: id)?.cancel()
        notices.removeAll { $0.id == id }
        restore(notice.items, ownedBy: id)
    }

    public func cancelUnsent() {
        for notice in notices where notice.phase == .reversible { cancel(notice.id) }
    }

    public func dismiss(_ id: String) {
        notices.removeAll { $0.id == id && $0.phase == .finished }
    }

    // A prepared selection still needs this device's current draft protection.
    public func page(_ scope: TaskSessionCleanupScope, cursor: String?, client: TaskSessionCleanupClient,
                     protected: Protected) async throws -> (items: [Item], next: String?) {
        let page: CleanupResponse
        do {
            page = try await client.request(.init(projectId: scope.projectId, targets: nil,
                                                  intent: scope.completedOnly ? .completed : .batch, cursor: cursor,
                                                  includeManual: scope.completedOnly ? true : nil,
                                                  check: scope.completedOnly ? .start : nil), nil)
        } catch let failure as ClientServiceFailure where scope.completedOnly && cursor == nil && failure.code == "CLEANUP_INVALID_SCOPE" {
            // Older hosts reject the new intent. Never repeat this as an ordinary selection.
            throw ClientUpdateRequired(target: .backend, feature: "sessions.cleanup")
        }
        if scope.completedOnly && page.items.contains(where: { $0.reason == "CLEANUP_DEVICE_PROTECTION" }) {
            throw ClientUpdateRequired(target: .backend, feature: "sessions.cleanup")
        }
        return (try await protect(page.items, completedOnly: scope.completedOnly, protected: protected), page.next)
    }

    public func updates(_ scope: TaskSessionCleanupScope, preview: TaskSessionCleanupPreview,
                        client: TaskSessionCleanupClient, protected: Protected) async throws -> [Item] {
        guard scope.completedOnly, preview.isChecking else { return [] }
        let indices = Array(preview.pending.values)
        var changed: [Item] = []
        for start in stride(from: 0, to: indices.count, by: 100) {
            try Task.checkCancellation()
            let targets = indices[start..<min(start + 100, indices.count)].map { index in
                let item = preview.items[index]
                return CleanupRequest.Target(workerSessionId: item.id, logicalSessionId: item.logicalSessionId,
                                             stamp: nil, checking: item.checking)
            }
            let result = try await client.request(.init(projectId: scope.projectId, targets: targets, intent: .completed,
                                                       includeManual: true, check: .progress), nil)
            try Task.checkCancellation()
            guard result.items.allSatisfy({ preview.pending[$0.id] != nil }) else { throw ClientConnectionError.invalidResponse }
            changed.append(contentsOf: result.items)
        }
        return try await protect(changed, completedOnly: true, protected: protected)
    }

    private func protect(_ rows: [Item], completedOnly: Bool, protected: Protected) async throws -> [Item] {
        try Task.checkCancellation()
        let ready = rows.filter { $0.state == .eligible }
        guard !ready.isEmpty else { return rows }
        let drafts = try await protected(ready)
        try Task.checkCancellation()
        return rows.map { item in
            guard item.state == .eligible else { return item }
            if drafts.contains(item.id) { return item.retained("LOCAL_DRAFT") }
            if isPending(item.id) { return item.retained("RESOURCE_BUSY") }
            if completedOnly && item.stamp?.isEmpty != false { return item.retained("CLEANUP_PENDING_INSPECTION") }
            return item
        }
    }

    private func preview(_ projectId: String, items: [Item], client: TaskSessionCleanupClient,
                         intent: CleanupRequest.Intent) async throws -> [Item] {
        let targets = items.map { CleanupRequest.Target(workerSessionId: $0.id, logicalSessionId: $0.logicalSessionId, stamp: nil) }
        let result = try await client.request(.init(projectId: projectId, targets: targets, intent: intent, verify: false), nil)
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
    public func begin(projectId: String, selected: [Item], completedOnly: Bool = false, open: @escaping OpenClient,
                      protected: @escaping Protected, review: Review? = nil,
                      canSubmit: @escaping @MainActor () -> Bool = { true },
                      submitting: @escaping @MainActor ([Item]) -> Void = { _ in },
                      completed: @escaping Completion) -> Bool {
        var seen = Set(owners.keys)
        let items = selected.filter { $0.state == .eligible && $0.sessionId != nil && seen.insert($0.id).inserted }
        guard !items.isEmpty, items.count <= 500, !completedOnly || items.allSatisfy({ $0.stamp != nil }) else { return false }
        let id = UUID().uuidString
        let deadline = ContinuousClock.now.advanced(by: grace)
        var active = owners
        for item in items {
            guard let sessionID = item.sessionId else { continue }
            active[item.id] = UndoWindow(requestID: id, workerSessionID: item.id, sessionID: sessionID,
                                         deadline: deadline, duration: grace)
        }
        owners = active
        notices.insert(.init(id: id, items: items, phase: .reversible, completedOnly: completedOnly), at: 0)
        // Only an explicit single-row action can open a destructive confirmation.
        // A batch that shrinks to one item must still retain every risky target.
        let review = !completedOnly && selected.count == 1 ? review : nil
        let intent: CleanupRequest.Intent = completedOnly ? .completed : (review == nil ? .batch : .single)
        let publish: Completion = { [weak self] notice in
            if let review, let item = notice.items.first, item.state == .retained, let reason = item.reason,
               TaskDeletionConfirmationPolicy.isCodeRisk(reason),
               review(reason) {
                self?.dismiss(notice.id)
                return
            }
            // Keep the current row selected while a single deletion can still require code review.
            if intent == .single, notice.deleted == 1, let self {
                self.hide(self.hiddenWorkerSessionIDs.union(items.map(\.id)))
                submitting(items)
            }
            await completed(notice)
        }
        jobs[id] = Task { @MainActor in
            defer { jobs[id] = nil }
            do {
                let client = try await open()
                try Task.checkCancellation()
                // Bind the selection now. Submission checks Git before releasing any processes.
                let checked = intent != .single && items.allSatisfy { $0.stamp != nil } ? items
                    : try await preview(projectId, items: items, client: client, intent: intent)
                try Task.checkCancellation()
                if checked.contains(where: { $0.state == .eligible }) {
                    try await Task.sleep(until: deadline, clock: .continuous)
                }
                let selection = checked.filter { owners[$0.id]?.requestID == id }
                // A deliberate single deletion discards local drafts. A batch
                // still protects them even when undo leaves only one row.
                let candidates = intent != .single ? selection.filter { $0.state == .eligible } : []
                let drafts: Set<String> = candidates.isEmpty ? [] : try await protected(candidates)
                try Task.checkCancellation()
                guard let index = notices.firstIndex(where: { $0.id == id && $0.phase == .reversible }) else { return }
                let ready = selection.map { drafts.contains($0.id) ? $0.retained("LOCAL_DRAFT") : $0 }
                let sending = ready.filter { $0.state == .eligible }
                if sending.isEmpty {
                    await finish(id, items: ready, completed: publish)
                    return
                }
                guard canSubmit() else {
                    await finish(id, items: ready.map { $0.state == .eligible ? $0.retained("DEVICE_AUTH_CHANGED") : $0 }, completed: publish)
                    return
                }
                guard ContinuousClock.now < deadline.advanced(by: .seconds(3)) else {
                    await finish(id, items: ready.map { $0.retained("PREVIEW_FAILED") }, completed: publish)
                    return
                }
                let targets = try sending.map { item in
                    guard let stamp = item.stamp, !stamp.isEmpty else { throw ClientConnectionError.invalidResponse }
                    return CleanupRequest.Target(workerSessionId: item.id, logicalSessionId: item.logicalSessionId, stamp: stamp)
                }
                // The MainActor serializes expiry and undo. No await or
                // permanent mutation before the reversible phase is closed.
                notices[index].phase = .processing
                notices[index].items = ready
                restore(ready.filter { $0.state == .retained }, ownedBy: id)
                if intent != .single {
                    hide(hiddenWorkerSessionIDs.union(sending.map(\.id)))
                    submitting(sending)
                }
                let body = CleanupRequest(projectId: projectId, targets: targets, intent: intent, requestId: id)
                await follow(id, body: body, items: ready, client: client, completed: publish)
            } catch {
                guard !Task.isCancelled else { return }
                await finish(id, items: items.filter { owners[$0.id]?.requestID == id }.map { $0.retained("PREVIEW_FAILED") }, completed: publish)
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
                          updated.sessionId == nil || updated.sessionId == item.sessionId,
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
        let notice = Notice(id: id, items: items, phase: .finished, completedOnly: notices[index].completedOnly)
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
