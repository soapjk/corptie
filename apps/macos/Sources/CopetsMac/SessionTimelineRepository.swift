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
        // Sync indexes its full page. The resident suffix and the transcript
        // can begin at different offsets in that page.
        let residentIndex = index - max(0, syncedItemIDs.count - (detail?.items.count ?? 0))
        let presentedIndex = retainedTurnContext.count + residentIndex
        guard var resident = detail, var presented = presentationDetail,
              resident.items.indices.contains(residentIndex), presented.items.indices.contains(presentedIndex),
              resident.items[residentIndex].id == message.id, presented.items[presentedIndex].id == message.id,
              resident.items[residentIndex].type == "agentMessage" else { return false }
        resident.items[residentIndex].text = message.text
        presented.items[presentedIndex].text = message.text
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

    // A long tool run can consume the entire contiguous page. Keep just one
    // screen of messages outside it, never using this prefix as a paging cursor.
    private func displayPrefix(_ items: [CodexThreadItem], clipped: Int,
                               bindingChanged: Bool) -> [CodexThreadItem] {
        guard !items.isEmpty else { return [] }
        let limit = ChatTimelineFeatureFlags.current.initialDisplayWeight
        func isContext(_ item: CodexThreadItem) -> Bool {
            switch item.type {
            case "userMessage", "executionPlan", "executionChecklist", "plan": return true
            case "agentMessage":
                return !ConversationPresentationKind.isCommentary(type: item.type, presentationRole: item.presentationRole)
            default: return false
            }
        }
        var preceding: [CodexThreadItem] = []
        for item in items.prefix(clipped).reversed() where isContext(item) {
            preceding.append(item)
            if preceding.count == limit { return Array(preceding.reversed()) }
        }
        var prefix = bindingChanged ? [] : retainedTurnContext
        // The normal append starts at the resident cursor. A prepend or
        // full snapshot can supply previously retained messages again.
        if let last = prefix.last, items.first?.id != detail?.items.first?.id {
            let first = preceding.last ?? items.dropFirst(clipped).first { isContext($0) }
            if let overlap = prefix.firstIndex(where: { $0.id == first?.id }) {
                prefix.removeSubrange(overlap...)
            } else if preceding.contains(where: { $0.id == last.id })
                        || items.dropFirst(clipped).contains(where: { $0.id == last.id }) {
                prefix.removeAll()
            }
        }
        guard !preceding.isEmpty else { return prefix }
        return Array((prefix + preceding.reversed()).suffix(limit))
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
        let items = detail.items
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
        retainedTurnContext = displayPrefix(items, clipped: items.count - detail.items.count, bindingChanged: bindingChanged)
        let contentChanged = bindingChanged || !Self.sameItems(self.detail?.items ?? [], detail.items)
            || retainedTurnContext != previousContext
            || presentationDetail?.items.count != detail.items.count + retainedTurnContext.count
        let messageCursorChanged = self.detail?.lastAgentMessageSequence != detail.lastAgentMessageSequence
        guard contentChanged || messageCursorChanged || self.timelineRevision != nextRevision else { return }
        self.timelineRevision = nextRevision
        presentationDetail = retainedTurnContext.isEmpty ? detail
            : ResidentTimelineWindow.replacingItems(in: detail, with: retainedTurnContext + detail.items)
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
