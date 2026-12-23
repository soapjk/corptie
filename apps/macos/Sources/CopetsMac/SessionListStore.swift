import Combine
import Foundation
import CorptieClientCore

enum SessionListTitlePolicy {
    static let maximumVisualWidth = 32

    static func displayTitle(_ title: String, isCorptieTaskSession: Bool) -> String {
        guard isCorptieTaskSession else { return title }
        let normalized = title
            .split(whereSeparator: \Character.isWhitespace)
            .joined(separator: " ")
        guard visualWidth(of: normalized) > maximumVisualWidth else { return normalized }

        let contentBudget = maximumVisualWidth - visualWidth(of: "…")
        var width = 0
        var prefix = ""
        for character in normalized {
            let nextWidth = visualWidth(of: character)
            guard width + nextWidth <= contentBudget else { break }
            prefix.append(character)
            width += nextWidth
        }

        if let lastSpace = prefix.lastIndex(of: " ") {
            let wordBoundary = String(prefix[..<lastSpace])
            if visualWidth(of: wordBoundary) >= contentBudget * 3 / 5 {
                prefix = wordBoundary
            }
        }
        prefix = prefix.trimmingCharacters(in: .whitespacesAndNewlines.union(
            CharacterSet(charactersIn: ",，、:：;；-—_/。")
        ))
        return prefix + "…"
    }

    static func visualWidth<S: StringProtocol>(of text: S) -> Int {
        text.reduce(into: 0) { width, character in
            width += visualWidth(of: character)
        }
    }

    private static func visualWidth(of character: Character) -> Int {
        character.unicodeScalars.allSatisfy(\.isASCII) ? 1 : 2
    }
}

private extension CorptieWorkerSession {
    var activityBinding: TaskActivityBinding? {
        TaskActivityBinding(workerSessionID: id, projectID: projectId, logicalSessionID: logicalSessionId,
                            currentSessionID: currentSessionId, archived: archived == true,
                            lifecycleState: lifecycleState, purpose: sessionPurpose, processingSource: processingSource)
    }
}

/// Indexed once at the Session collection update boundary.
struct TaskSessionLookup: Sendable {
    private(set) var byID: [String: TaskSession] = [:]
    private var logicalMembers: [String: Set<String>] = [:]
    private var firstActiveByWorkerSessionID: [String: TaskSession] = [:]
    private var latestActiveByWorkerSessionID: [String: TaskSession] = [:]
    private var firstByWorkerSessionID: [String: TaskSession] = [:]
    private var projectChats: [String: TaskSession] = [:]
    private var taskMembers: [String: [String]] = [:]
    private var projectChatMembers: [String: [String]] = [:]
    private var order: [String: Int] = [:]

    init(sessions: [TaskSession] = []) {
        for (index, session) in sessions.enumerated() {
            byID[session.id] = session
            order[session.id] = index
            addMembership(session)
        }
        for id in taskMembers.keys { refreshTask(id) }
        for id in projectChatMembers.keys { refreshProjectChat(id) }
    }

    mutating func apply(_ patch: SessionCollectionPatch, sessions: [TaskSession]) {
        if patch.hasStructuralChanges { self = Self(sessions: sessions); return }
        var tasks: Set<String> = [], projects: Set<String> = []
        for update in patch.updated {
            if let old = byID[update.sessionID] {
                if let id = old.workerSessionId { tasks.insert(id) }
                if let id = old.projectId { projects.insert(id) }
                if owner(old) != owner(update.session) || old.workerSessionId != update.session.workerSessionId || chatProject(old) != chatProject(update.session) || old.isCoordinationShadow != update.session.isCoordinationShadow {
                    removeMembership(old); addMembership(update.session)
                }
            } else { addMembership(update.session) }
            byID[update.sessionID] = update.session
            if let id = update.session.workerSessionId { tasks.insert(id) }
            if let id = update.session.projectId { projects.insert(id) }
        }
        for id in tasks { refreshTask(id) }
        for id in projects { refreshProjectChat(id) }
    }

    func projectChat(for projectID: String) -> TaskSession? { projectChats[projectID] }
    func firstSession(for workerSessionID: String) -> TaskSession? { firstByWorkerSessionID[workerSessionID] }

    private func chatProject(_ session: TaskSession) -> String? {
        session.resolvedSessionKind == .projectChat && session.archived != true ? session.projectId : nil
    }
    private func owner(_ session: TaskSession) -> String? {
        session.logicalSessionId ?? session.external?.logicalSessionId
    }
    private mutating func addMembership(_ session: TaskSession) {
        guard !session.isCoordinationShadow else { return }
        if let id = owner(session) { logicalMembers[id, default: []].insert(session.id) }
        if let id = session.workerSessionId { taskMembers[id, default: []].append(session.id) }
        if let id = chatProject(session) { projectChatMembers[id, default: []].append(session.id) }
    }
    private mutating func removeMembership(_ session: TaskSession) {
        if let id = owner(session) {
            logicalMembers[id]?.remove(session.id)
            if logicalMembers[id]?.isEmpty == true { logicalMembers[id] = nil }
        }
        if let id = session.workerSessionId {
            taskMembers[id]?.removeAll { $0 == session.id }
            if taskMembers[id]?.isEmpty == true { taskMembers[id] = nil }
        }
        if let id = chatProject(session) {
            projectChatMembers[id]?.removeAll { $0 == session.id }
            if projectChatMembers[id]?.isEmpty == true { projectChatMembers[id] = nil }
        }
    }
    private mutating func refreshTask(_ id: String) {
        let members = (taskMembers[id] ?? []).compactMap { byID[$0] }
        let first = members.min { (order[$0.id] ?? .max) < (order[$1.id] ?? .max) }
        firstByWorkerSessionID[id] = first
        let active = members.filter { $0.archived != true }
        firstActiveByWorkerSessionID[id] = active.min { (order[$0.id] ?? .max) < (order[$1.id] ?? .max) }
        latestActiveByWorkerSessionID[id] = active.max {
            $0.updatedAt == $1.updatedAt ? (order[$0.id] ?? .max) > (order[$1.id] ?? .max) : $0.updatedAt < $1.updatedAt
        }
    }
    private mutating func refreshProjectChat(_ id: String) {
        projectChats[id] = (projectChatMembers[id] ?? []).compactMap { byID[$0] }
            .min { (order[$0.id] ?? .max) < (order[$1.id] ?? .max) }
    }

    /// Task restart targets only the authoritative current binding, never a fallback/history row.
    func currentSession(for task: CorptieWorkerSession) -> TaskSession? {
        guard let id = task.logicalSessionId else { return nil }
        return activeSession(logicalID: id)
    }

    func activeSession(logicalID id: String) -> TaskSession? {
        let active = (logicalMembers[id] ?? []).compactMap { byID[$0] }.filter { $0.archived != true }
        // Multiple active projections cannot select a writable binding.
        return active.count == 1 ? active.first : nil
    }

    func session(for task: CorptieWorkerSession) -> TaskSession? { currentSession(for: task) }

    func activity(for task: CorptieWorkerSession) -> TaskSessionActivity {
        guard let binding = task.activityBinding else { return .noSession }
        let bound: TaskSession?
        switch binding.key {
        case .logical: bound = currentSession(for: task)
        case .row(let id): bound = byID[id]
        }
        guard let bound, !bound.isCoordinationShadow,
              binding.matches(workerSessionID: bound.workerSessionId, projectID: bound.projectId, kind: bound.sessionKind?.rawValue,
                              purpose: bound.sessionPurpose, archived: bound.archived == true,
                              lifecycleState: bound.lifecycleState) else { return .noSession }
        return .resolve(hasBinding: true, sessionExecutionStatus: bound.executionStatus ?? bound.status.rawValue,
                        taskExecutionStatus: task.executionStatus)
    }
}

@MainActor
final class SessionRowModel: ObservableObject, Identifiable {
    let id: String
    private(set) var session: TaskSession
    @Published private(set) var listTitle: String
    private(set) var changedFields: SessionChangedFields = []

    init(session: TaskSession) {
        id = session.id
        self.session = session
        listTitle = Self.makeListTitle(for: session)
    }

    /// Timeline sync still needs the newest cursor even when the sidebar has
    /// exactly the same content. Compare the whole snapshot to keep mixed updates.
    func applyTimelineUpdate(_ patch: SessionContentPatch) -> Bool {
        guard patch.session.timelineRevision != session.timelineRevision
            || (session.status == .running && session.summary != patch.session.summary) else { return false }
        var next = session
        next.timelineRevision = patch.session.timelineRevision
        next.summary = patch.session.summary
        if session.lastMessageAt != nil { next.updatedAt = patch.session.updatedAt }
        guard next == patch.session else { return false }
        changedFields = patch.changedFields
        session = next
        return true
    }

    func apply(_ patch: SessionContentPatch) {
        guard patch.sessionID == id, patch.session != session else { return }
        changedFields = patch.changedFields
        listTitle = Self.makeListTitle(for: patch.session)
        session = patch.session
    }

    nonisolated static func makeListTitle(for session: TaskSession) -> String {
        SessionListTitlePolicy.displayTitle(
            session.title,
            isCorptieTaskSession: session.resolvedSessionKind == .worker
                && session.workerSessionId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
        )
    }
}

private actor ProjectActivityPlanner {
    struct Index: Sendable {
        var tasks: [String: CorptieWorkerSession]
        var bindings: [TaskActivityBinding.Key: Set<String>] = [:]
        var processing: Set<String> = []
        var counts: [String: Int] = [:]
    }

    func prepare(_ tasks: [CorptieWorkerSession], lookup: TaskSessionLookup) -> Index? {
        guard !Task.isCancelled else { return nil }
        var index = Index(tasks: Dictionary(tasks.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last }))
        for task in index.tasks.values {
            guard !Task.isCancelled else { return nil }
            guard let binding = task.activityBinding else { continue }
            index.bindings[binding.key, default: []].insert(task.id)
            if lookup.activity(for: task) == .processing {
                index.processing.insert(task.id)
                index.counts[task.projectId, default: 0] += 1
            }
        }
        return index
    }
}

/// Authoritative, row-granular projection of the global Session state stream.
/// Selection, timeline, supplementary panels, and commands never write here.
@MainActor
final class SessionIndexStore: ObservableObject {
    @Published private(set) var orderedIDs: [String] = []
    @Published private(set) var groupingRevision: UInt64 = 0
    @Published private(set) var filterRevision: UInt64 = 0
    @Published private(set) var cardRevision: UInt64 = 0
    private var rowsByID: [String: SessionRowModel] = [:]
    private var isReordering = false
    private(set) var contentRevision: UInt64 = 0
    private(set) var taskSessionLookup = TaskSessionLookup()
    @Published private(set) var outlineActivityRevision: UInt64 = 0
    /// Search text is tracked separately. A streaming cursor alone does not reorder the sidebar.
    @Published private(set) var sidebarRevision: UInt64 = 0
    @Published private(set) var projectUnreadSummary = ProjectRailUnreadSummary(sessions: [])
    @Published private(set) var processingProjectIDs: Set<String> = []
    @Published private(set) var hasProcessingAssistantSessions = false
    @Published private(set) var runningChildrenByParent: [String: Int] = [:]
    private var runningParentBySession: [String: String] = [:]
    private var processingAssistantCount = 0
    private var unreadAssistantCount = 0
    private var unreadProjectCounts: [String: Int] = [:]
    private var projectTasks: [String: CorptieWorkerSession] = [:]
    private var boundTasksBySession: [TaskActivityBinding.Key: Set<String>] = [:]
    private var processingTasks: Set<String> = []
    private var processingCounts: [String: Int] = [:]

    private let activityPlanner = ProjectActivityPlanner()
    private var projectRequest: UInt64 = 0

    func updateProjectTasks(_ tasks: [CorptieWorkerSession]) async {
        projectRequest &+= 1
        let request = projectRequest
        // A session delta may arrive during the full rebuild. Never overwrite a newer status.
        while !Task.isCancelled {
            let revision = contentRevision
            guard let next = await activityPlanner.prepare(tasks, lookup: taskSessionLookup),
                  !Task.isCancelled, request == projectRequest else { return }
            guard revision == contentRevision else { continue }
            projectTasks = next.tasks
            boundTasksBySession = next.bindings
            processingTasks = next.processing
            processingCounts = next.counts
            publishProcessingProjects()
            return
        }
    }

    private func publishProcessingProjects() {
        let ids = Set(processingCounts.compactMap { $0.value > 0 ? $0.key : nil })
        if ids != processingProjectIDs { processingProjectIDs = ids }
    }

    func runningChildCount(parentID: String?, hierarchyCount: Int?) -> Int {
        max(hierarchyCount ?? 0, parentID.flatMap { runningChildrenByParent[$0] } ?? 0)
    }

    private func updateOutlineSummaries(_ patch: SessionCollectionPatch) {
        func unread(_ session: TaskSession?, delta: Int) {
            guard let session, isSessionUnread(session), session.hasValidProductClassification,
                  session.archived != true else { return }
            if session.resolvedSessionKind == .assistantChat { unreadAssistantCount += delta }
            else if let id = session.projectId, !id.isEmpty {
                unreadProjectCounts[id, default: 0] += delta
                if unreadProjectCounts[id] == 0 { unreadProjectCounts[id] = nil }
            }
        }
        func processingAssistant(_ session: TaskSession?, delta: Int) {
            guard let session, session.hasValidProductClassification, session.archived != true,
                  session.resolvedSessionKind == .assistantChat, session.executionTaskStatus == .running else { return }
            processingAssistantCount += delta
        }
        var affectedTasks: Set<String> = []
        var activityChanged = patch.hasStructuralChanges
        var sidebarChanged = patch.hasStructuralChanges
        let changes = patch.updated.map { (rowsByID[$0.sessionID]?.session, Optional($0.session)) }
            + patch.inserted.map { (Optional<TaskSession>.none, Optional($0.session)) }
            + patch.removedIDs.map { (rowsByID[$0]?.session, Optional<TaskSession>.none) }
        func runningParent(_ session: TaskSession?) -> String? {
            guard let session, session.archived != true, session.executionTaskStatus == .running else { return nil }
            return session.isCoordinationShadow ? nil : session.parentLogicalSessionId
        }
        var childCounts = runningChildrenByParent
        for (old, new) in changes {
            if let id = new?.id ?? old?.id, runningParentBySession[id] != runningParent(new) {
                let before = runningParentBySession[id], after = runningParent(new)
                runningParentBySession[id] = after
                if let before {
                    childCounts[before, default: 0] -= 1
                    if childCounts[before] == 0 { childCounts.removeValue(forKey: before) }
                }
                if let after { childCounts[after, default: 0] += 1 }
            }
            unread(old, delta: -1); unread(new, delta: 1)
            processingAssistant(old, delta: -1); processingAssistant(new, delta: 1)
            if old?.lastMessageAt != new?.lastMessageAt || old?.projectId != new?.projectId
                || old?.workerSessionId != new?.workerSessionId || old?.archived != new?.archived { activityChanged = true }
            if old?.title != new?.title || old?.updatedAt != new?.updatedAt
                || old?.roleId != new?.roleId
                || old?.resolvedSessionKind != new?.resolvedSessionKind
                || old?.isVisibleInSessionList != new?.isVisibleInSessionList
                || old?.needsSidebarAttention != new?.needsSidebarAttention
                || old?.executionTaskStatus != new?.executionTaskStatus
                || old?.parentLogicalSessionId != new?.parentLogicalSessionId
                || old?.logicalSessionId != new?.logicalSessionId
                || old?.external?.logicalSessionId != new?.external?.logicalSessionId
                || old?.shadowOwnerSessionId != new?.shadowOwnerSessionId
                || old?.isCoordinationShadow != new?.isCoordinationShadow { sidebarChanged = true }
            for session in [old, new].compactMap({ $0 }) {
                affectedTasks.formUnion(boundTasksBySession[.row(session.id)] ?? [])
                if let owner = session.logicalSessionId ?? session.external?.logicalSessionId {
                    affectedTasks.formUnion(boundTasksBySession[.logical(owner)] ?? [])
                }
            }
        }
        if childCounts != runningChildrenByParent { runningChildrenByParent = childCounts }
        if patch.hasStructuralChanges { affectedTasks.formUnion(projectTasks.keys) }
        let summary = ProjectRailUnreadSummary(hasUnreadAssistantSessions: unreadAssistantCount > 0,
            projectIDs: Set(unreadProjectCounts.keys))
        if summary != projectUnreadSummary { projectUnreadSummary = summary }
        let assistantProcessing = processingAssistantCount > 0
        if assistantProcessing != hasProcessingAssistantSessions { hasProcessingAssistantSessions = assistantProcessing }
        if activityChanged { outlineActivityRevision &+= 1 }
        if activityChanged || sidebarChanged { sidebarRevision &+= 1 }
        for id in affectedTasks {
            guard let task = projectTasks[id] else { continue }
            let next = taskSessionLookup.activity(for: task) == .processing
            if next != processingTasks.contains(id) {
                if next { processingTasks.insert(id) } else { processingTasks.remove(id) }
                processingCounts[task.projectId, default: 0] += next ? 1 : -1
            }
        }
        publishProcessingProjects()
    }

    var sessions: [TaskSession] {
        orderedIDs.compactMap { rowsByID[$0]?.session }
    }

    var rows: [SessionRowModel] {
        orderedIDs.compactMap { id in
            guard let row = rowsByID[id], !row.session.isCoordinationShadow else { return nil }
            return row
        }
    }

    var shadowsByOwner: [String: [SessionRowModel]] {
        var result: [String: [SessionRowModel]] = [:]
        for id in orderedIDs {
            guard let row = rowsByID[id], let owner = row.session.shadowOwnerSessionId else { continue }
            result[owner, default: []].append(row)
        }
        return result
    }

    func row(id: String) -> SessionRowModel? {
        rowsByID[id]
    }

    /// Replace one independently owned index (for example, the on-demand
    /// archive index) without routing it through the global active State Sync.
    /// Stable rows are retained for content-only changes.
    func replaceAll(with authoritativeSessions: [TaskSession]) {
        let patch = SessionCollectionDiffer.patch(
            from: sessions,
            to: authoritativeSessions,
            revision: 0
        )
        apply(patch, authoritativeSessions: authoritativeSessions)
    }

    func beginReorder() {
        isReordering = true
    }

    func move(_ sessionID: String, before targetSessionID: String?) {
        guard let sourceIndex = orderedIDs.firstIndex(of: sessionID) else { return }
        var next = orderedIDs
        let moved = next.remove(at: sourceIndex)
        if let targetSessionID, let targetIndex = next.firstIndex(of: targetSessionID) {
            next.insert(moved, at: targetIndex)
        } else {
            let movedIsPinned = rowsByID[moved]?.session.pinned == true
            let lastMatchingIndex = next.lastIndex {
                (rowsByID[$0]?.session.pinned == true) == movedIsPinned
            }
            next.insert(moved, at: lastMatchingIndex.map { $0 + 1 } ?? next.count)
        }
        guard next != orderedIDs else { return }
        orderedIDs = next
        groupingRevision &+= 1
        sidebarRevision &+= 1
    }

    func endReorder(authoritativeSessions: [TaskSession]) {
        isReordering = false
        replaceAll(with: authoritativeSessions)
    }

    func apply(_ patch: SessionCollectionPatch, authoritativeSessions: [TaskSession]) {
        if patch.hasStructuralChanges || !patch.updated.isEmpty {
            taskSessionLookup.apply(patch, sessions: authoritativeSessions)
        }
        var searchContentChanged = false
        let listUpdates = patch.updated.filter { update in
            guard let row = rowsByID[update.sessionID] else { return true }
            let summaryChanged = row.session.summary != update.session.summary
            guard row.applyTimelineUpdate(update) else { return true }
            if summaryChanged { searchContentChanged = true }
            return false
        }
        if searchContentChanged { filterRevision &+= 1 }
        guard patch.hasStructuralChanges || !listUpdates.isEmpty else { return }
        contentRevision &+= 1
        updateOutlineSummaries(patch)
        if isReordering {
            applyContentOnly(authoritativeSessions)
            return
        }
        var groupingChanged = patch.hasStructuralChanges
        var filterChanged = patch.hasStructuralChanges
        var cardsChanged = patch.hasStructuralChanges

        for id in patch.removedIDs {
            rowsByID[id] = nil
        }
        for insertion in patch.inserted {
            rowsByID[insertion.session.id] = SessionRowModel(session: insertion.session)
        }
        for contentPatch in listUpdates {
            let previous = rowsByID[contentPatch.sessionID]?.session
            if !contentPatch.changedFields.intersection([.status, .attention, .identity, .ordering]).isEmpty
                || previous?.lastAgentMessageSequence != contentPatch.session.lastAgentMessageSequence
                || previous?.lastReadMessageSequence != contentPatch.session.lastReadMessageSequence {
                cardsChanged = true
            }
            if contentPatch.changedFields.contains(.workspace)
                || contentPatch.changedFields.contains(.ordering)
                || contentPatch.changedFields.contains(.metadata) {
                groupingChanged = true
            }
            if contentPatch.changedFields.contains(.identity)
                || contentPatch.changedFields.contains(.summary) {
                filterChanged = true
            }
            if let row = rowsByID[contentPatch.sessionID] {
                row.apply(contentPatch)
            } else {
                rowsByID[contentPatch.sessionID] = SessionRowModel(session: contentPatch.session)
            }
        }
        if patch.hasStructuralChanges || rowsByID.count != authoritativeSessions.count {
            for session in authoritativeSessions where rowsByID[session.id] == nil {
                rowsByID[session.id] = SessionRowModel(session: session)
            }
            let nextIDs = patch.orderedIDs.filter { rowsByID[$0] != nil }
            if orderedIDs != nextIDs { orderedIDs = nextIDs }
        }
        if groupingChanged {
            groupingRevision &+= 1
        }
        if filterChanged {
            filterRevision &+= 1
        }
        if cardsChanged { cardRevision &+= 1 }
    }

    private func applyContentOnly(_ authoritativeSessions: [TaskSession]) {
        let nextByID = Dictionary(uniqueKeysWithValues: authoritativeSessions.map { ($0.id, $0) })
        for id in orderedIDs {
            guard let row = rowsByID[id], let next = nextByID[id], row.session != next,
                  let patch = SessionCollectionDiffer.patch(
                    from: [row.session],
                    to: [next],
                    revision: 0
                  ).updated.first else { continue }
            if patch.changedFields.contains(.workspace)
                || patch.changedFields.contains(.ordering)
                || patch.changedFields.contains(.metadata) {
                groupingRevision &+= 1
            }
            if patch.changedFields.contains(.identity)
                || patch.changedFields.contains(.summary) {
                filterRevision &+= 1
            }
            row.apply(patch)
        }
    }
}
