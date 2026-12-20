import Combine
import CorptieClientCore
import Foundation

/// Observable state for exactly one provider-neutral Session timeline.
/// A host observes only its own state, so streaming in Session A cannot make
/// the retained view trees for B and C recompute.
@MainActor
final class SessionTimelineState: ObservableObject {
    let sessionID: String
    let messageQueue: ClientMessageQueueState
    @Published private(set) var detail: SessionTimelineSnapshot?
    private(set) var presentationDetail: SessionTimelineSnapshot?
    private var retainedTurnContext: [CodexThreadItem] = []
    private(set) var timelineRevision: Int
    private(set) var presentationRevision: UInt64 = 0
    private(set) var protectsHistoryWindow = false
    private(set) var tailContentRevision: String

    private(set) var syncRevision: String?
    var syncedItemIDs = Set<String>()
    private(set) var syncStatus: String?
    var historyHandles: [UUID: SessionHandle] = [:]
    var syncBefore: String?
    private(set) var syncTurn: ConversationExecutionTurn?
    private(set) var syncActivity: String?
    private(set) var loadError: String?

    func setLoadError(_ error: String?) {
        guard error != loadError else { return }
        objectWillChange.send()
        loadError = error
    }

    func acceptSyncPage(_ page: SessionSyncPagePresentation, revision: String?) -> Bool {
        if let old = syncRevision, let revision,
           (revision.count, revision) < (old.count, old) { return false }
        if let revision {
            if syncStatus != page.executionStatus || syncTurn != page.currentTurn { objectWillChange.send() }
            syncRevision = revision
            syncStatus = page.executionStatus
            syncTurn = page.currentTurn
        }
        if syncActivity != page.activity {
            objectWillChange.send()
            syncActivity = page.activity
        }
        return true
    }

    func applyTextChange(index: Int, message: ClientMessage, revision: String) -> Bool {
        guard var resident = detail, var presented = presentationDetail,
              resident.items.indices.contains(index), presented.items.indices.contains(index),
              resident.items[index].id == message.id, presented.items[index].id == message.id,
              resident.items[index].type == "agentMessage" else { return false }
        resident.items[index].text = message.text
        presented.items[index].text = message.text
        syncRevision = revision
        presentationRevision &+= 1
        tailContentRevision = timelineTailContentRevision(for: resident.items)
        presentationDetail = presented
        detail = resident
        return true
    }

    func receiveQueue(_ update: SessionViewUpdate) -> Bool {
        guard update.sessionID == messageQueue.sessionID else { return false }
        messageQueue.receive(update)
        guard update.onlyQueueChanged(after: syncRevision), update.before == syncBefore else { return false }
        syncRevision = update.revision
        return true
    }

    func clearSyncPage() {
        messageQueue.clear()
        syncRevision = nil
        syncStatus = nil
        syncTurn = nil
        syncActivity = "无法访问该会话"
        loadError = syncActivity
        syncedItemIDs.removeAll()
        retainedTurnContext.removeAll()
        presentationDetail = nil
        presentationRevision &+= 1
        detail = nil
    }

    func presenting(_ session: TaskSession) -> TaskSession {
        guard let syncStatus else { return session }
        // A pre-upgrade checkpoint can still call the same retired Turn failed.
        if session.isCoordinationShadow, syncStatus == "failed", session.executionStatus == "cancelled",
           let id = syncTurn?.turnId, id.hasPrefix("coordination:"), id == session.executionTurn?.turnId {
            return session
        }
        var value = session
        value.executionStatus = syncStatus
        value.executionTurn = syncTurn
        return value
    }

    init(sessionID: String, detail: SessionTimelineSnapshot? = nil, timelineRevision: Int = 0) {
        self.sessionID = sessionID
        self.messageQueue = ClientMessageQueueState(sessionID: ClientWorkspaceScope.parse(sessionID)?.resource ?? sessionID)
        self.detail = detail
        self.presentationDetail = detail
        self.timelineRevision = max(0, timelineRevision)
        self.tailContentRevision = detail.map { timelineTailContentRevision(for: $0.items) } ?? "none"
    }

    func discardRetainedContext(for itemIDs: [String]) {
        retainedTurnContext.removeAll { itemIDs.contains($0.id) }
    }

    func setProtectsHistoryWindow(_ protects: Bool) {
        guard protectsHistoryWindow != protects else { return }
        protectsHistoryWindow = protects
        if !protects, let detail { apply(detail) }
    }

    func apply(_ detail: SessionTimelineSnapshot, timelineRevision: Int? = nil) {
        // Responses can complete out of order when a stored snapshot races an
        // incremental page. An explicitly older authority must never replace
        // newer resident items while retaining the newer revision number.
        if let timelineRevision {
            if timelineRevision < self.timelineRevision { return }
            // Equal durable revisions may still replace a local optimistic
            // projection. The stored snapshot is authoritative for message
            // delivery state even when no newer item revision is required.
        }
        let previousContext = retainedTurnContext
        // Auxiliary events can arrive after the active turn. They must not
        // evict the retained prompt before a newer user input replaces it.
        let items = detail.items
        let prompt = items.indices.last { items[$0].type == "userMessage" }.map { items[$0] }
        let contextTurn = prompt?.turnId
            ?? retainedTurnContext.first { $0.type == "userMessage" }?.turnId
            ?? items.last?.turnId
        if !items.isEmpty, let contextTurn {
            let plan = items.indices.last { items[$0].type == "executionPlan" && items[$0].turnId == contextTurn }
            let context = [prompt, plan.map { items[$0] }].compactMap { $0 }
            retainedTurnContext = (context + retainedTurnContext.filter { old in
                old.turnId == contextTurn && !context.contains { $0.type == old.type }
            }).sorted { $0.type == "userMessage" && $1.type != "userMessage" }
        } else { retainedTurnContext = [] }
        let detail = ResidentTimelineWindow.compact(detail, protectingHistory: protectsHistoryWindow)
        let nextRevision = max(self.timelineRevision, timelineRevision ?? self.timelineRevision)
        // Only the ordered item list and the retained turn context feed the
        // display projection. A newer durable revision, or a metadata-only
        // snapshot (updatedAt / status / actions), carries no new renderable
        // content. Bumping the presentation version for those background
        // polls made every open page rebuild its display cache, rebind its
        // AppKit rows and dirty the whole window while the user was idle.
        // A route rebind also changes presentation context (file links and
        // provider identity), even when it retains exactly the same messages.
        let bindingChanged = self.detail?.id != detail.id || self.detail?.cwd != detail.cwd
            || self.detail?.source != detail.source
        let contentChanged = bindingChanged || !Self.sameItems(self.detail?.items ?? [], detail.items)
            || retainedTurnContext != previousContext
        let messageCursorChanged = self.detail?.lastAgentMessageSequence != detail.lastAgentMessageSequence
        guard contentChanged || messageCursorChanged || self.timelineRevision != nextRevision else { return }
        self.timelineRevision = nextRevision
        // Only a prompt and a plan can outlive the resident window. Both
        // normally appear near its tail. Avoid indexing every event per publish.
        let residentItems = detail.items
        let context = retainedTurnContext.filter { retained in
            !residentItems.indices.reversed().contains { residentItems[$0].id == retained.id }
        }
        presentationDetail = context.isEmpty ? detail
            : ResidentTimelineWindow.replacingItems(in: detail, with: context + detail.items)
        // Publish only after every scalar used to invalidate the display cache
        // describes this snapshot. Synchronous subscribers must never see new
        // items paired with the previous presentation version.
        if contentChanged {
            presentationRevision &+= 1
            tailContentRevision = timelineTailContentRevision(for: detail.items)
        }
        self.detail = detail
    }

    /// Streaming usually replaces the last event. Compare from that end while
    /// still detecting historical edits and cheaply accepting shared storage.
    private static func sameItems(_ previous: [CodexThreadItem], _ next: [CodexThreadItem]) -> Bool {
        guard previous.count == next.count else { return false }
        return previous.withUnsafeBufferPointer { lhs in
            next.withUnsafeBufferPointer { rhs in
                lhs.baseAddress == rhs.baseAddress || lhs.indices.reversed().allSatisfy { lhs[$0] == rhs[$0] }
            }
        }
    }
}

/// The sole Session-indexed timeline repository on macOS. Transport code
/// publishes provider-neutral `SessionTimelineSnapshot` snapshots here; presentation
/// code never needs to observe the global selected-detail stream.
@MainActor
final class SessionTimelineRepository {
    static let shared = SessionTimelineRepository()

    private var residentStates: ResidentSessionCache<SessionTimelineState>

    init(capacity: Int = 48) {
        residentStates = ResidentSessionCache(capacity: capacity)
    }

    func state(for sessionID: String) -> SessionTimelineState {
        residentStates.value(for: sessionID) {
            SessionTimelineState(sessionID: sessionID)
        }
    }

    func hasResidentDetail(for sessionID: String) -> Bool {
        residentStates.peek(sessionID)?.detail != nil
    }

    func detail(for sessionID: String) -> SessionTimelineSnapshot? {
        residentStates.value(for: sessionID)?.detail
    }

    func timelineRevision(for sessionID: String) -> Int {
        residentStates.peek(sessionID)?.timelineRevision ?? 0
    }

    func publish(_ detail: SessionTimelineSnapshot, for sessionID: String, timelineRevision: Int? = nil) {
        state(for: sessionID).apply(detail, timelineRevision: timelineRevision)
    }

    /// A Workspace transition changes the Provider binding beneath one logical
    /// Session. Re-key the resident projection in place so presentation never
    /// observes an empty Timeline while the authoritative stored snapshot is
    /// being refreshed. Pagination and optimistic rows belong to the logical
    /// Session and therefore survive this Provider identity change.
    @discardableResult
    func rebindProviderIdentity(for session: TaskSession) -> SessionTimelineSnapshot? {
        guard let current = residentStates.peek(session.id)?.detail else { return nil }
        let rebound = SessionTimelineBindingReconciler.rebind(current, to: session)
        publish(rebound, for: session.id)
        return rebound
    }

    func remove(_ sessionID: String) {
        residentStates.remove(sessionID)
    }

    func pin(_ sessionIDs: Set<String>) {
        residentStates.pin(sessionIDs)
    }

    func setPinned(_ pinned: Bool, for sessionID: String) {
        residentStates.setPinned(pinned, for: sessionID)
    }

    func prune(to validSessionIDs: Set<String>) {
        residentStates.prune(to: validSessionIDs)
    }
}

enum SessionTimelineBindingReconciler {
    static func routeIdentity(of session: TaskSession) -> String {
        if ClientWorkspaceScope.isScoped(session.id) { return session.id }
        let external = session.external
        return [
            external?.provider ?? "",
            external?.threadId ?? session.id,
            external?.sessionId ?? "",
            String(external?.routingVersion ?? 0),
            external?.workspace?.id ?? ""
        ].joined(separator: "\u{1f}")
    }

    static func sameRoute(_ left: TaskSession, _ right: TaskSession) -> Bool {
        left.id == right.id && routeIdentity(of: left) == routeIdentity(of: right)
    }

    static func rebind(_ detail: SessionTimelineSnapshot, to session: TaskSession) -> SessionTimelineSnapshot {
        let threadID = session.external?.threadId ?? session.id
        guard detail.id != threadID
                || detail.cwd != session.external?.workspace?.path
                || detail.source != session.external?.source else {
            return detail
        }
        return SessionTimelineSnapshot(
            id: threadID,
            title: detail.title,
            source: session.external?.source ?? detail.source,
            cwd: session.external?.workspace?.path ?? session.external?.cwd ?? detail.cwd,
            createdAt: detail.createdAt,
            updatedAt: detail.updatedAt,
            turnCount: detail.turnCount,
            items: detail.items,
            lastAgentMessageSequence: detail.lastAgentMessageSequence,
            hasMoreHistory: detail.hasMoreHistory,
            historyItemsCount: detail.historyItemsCount
        )
    }
}

/// Keep a contiguous, recoverable tail even inside a long execution turn.
/// Unsent input and unresolved approvals remain protected; display-only turn
/// context is retained separately and never changes the history cursor.
enum ResidentTimelineWindow {
    static let itemBudget = 400

    static func compact(_ detail: SessionTimelineSnapshot, protectingHistory: Bool, budget: Int = itemBudget) -> SessionTimelineSnapshot {
        guard !protectingHistory, budget > 0, detail.items.count > budget else { return detail }
        var start = detail.items.count - budget
        // Processing input already belongs to the executing turn. Its prompt
        // is retained as display context, not as a reason to pin every step.
        let pendingStates: Set<String> = ["queued", "pending", "sending", "failed"]
        if let pending = detail.items[..<start].firstIndex(where: { item in
            item.userMessageStatus.map(pendingStates.contains) == true
                || (item.type == "choice" && !["completed", "approved", "declined", "cancelled", "selected"].contains(item.status ?? ""))
        }) {
            start = min(start, pending)
            let turn = detail.items[start].turnId
            if !turn.isEmpty {
                while start > 0 && detail.items[start - 1].turnId == turn { start -= 1 }
            }
        }
        guard start > 0 else { return detail }
        return replacingItems(in: detail, with: Array(detail.items[start...]), clipped: true)
    }

    static func replacingItems(in detail: SessionTimelineSnapshot, with items: [CodexThreadItem], clipped: Bool = false) -> SessionTimelineSnapshot {
        var snapshot = detail
        snapshot.items = items
        if clipped {
            snapshot.hasMoreHistory = true
            snapshot.historyItemsCount = nil
        }
        return snapshot
    }
}
