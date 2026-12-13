import Combine
import CorptieConversation
import CorptieClientCore
import Foundation

struct ConsoleOutlineProjectionKey: Equatable, Sendable {
    let entityRevision: UInt64
    let sessionRevision: UInt64
    let search: String
    let sort: ProjectOutlineSort
    var expandedTaskIDs: Set<String> = []
    var archiveRevision: UInt64 = 0
    var archiveFilterRevision: UInt64 = 0
    var showsArchive = false
}

/// Prepared when the inventory changes, never while toggling a Project card.
struct ConsoleOutlineProjectRows {
    static let empty = Self(orderedTasks: [])
    var structureRevision = 0
    let rootCount: Int
    let initialRows: [CorptieTask]
    let allRows: [CorptieTask]
    let nativeRoots: [CorptieTask]
    let nativePreviewRoots: [CorptieTask]
    let nativeChildren: [String: [CorptieTask]]

    init(orderedTasks: [CorptieTask]) {
        let roots = orderedTasks.filter { $0.outlineParentID == nil }
        nativeRoots = roots
        nativePreviewRoots = Array(roots.prefix(ProjectOutlineTaskDisclosurePolicy.defaultVisibleCount))
        nativeChildren = Dictionary(grouping: orderedTasks.filter { $0.outlineParentID != nil }, by: { $0.outlineParentID! })
        rootCount = roots.count
        allRows = orderedTasks
        let initialRootIDs = Set(roots.prefix(ProjectOutlineTaskDisclosurePolicy.defaultVisibleCount).map(\.id))
        initialRows = orderedTasks.filter { initialRootIDs.contains($0.outlineParentID ?? $0.id) }
    }

    func rows(showsAll: Bool) -> [CorptieTask] { showsAll ? allRows : initialRows }

    init(group: ConsoleOutlineComputedGroup, tasks: [String: CorptieTask]) {
        let ordered = group.nativeIDs.compactMap { tasks[$0] }
        let ids = Set(ordered.map(\.id))
        nativeRoots = ordered.filter { $0.outlineParentID == nil || !ids.contains($0.outlineParentID!) }
        nativePreviewRoots = Array(nativeRoots.prefix(ProjectOutlineTaskDisclosurePolicy.defaultVisibleCount))
        nativeChildren = Dictionary(grouping: ordered.filter { $0.outlineParentID.map(ids.contains) == true }, by: { $0.outlineParentID! })
        rootCount = group.rootCount
        initialRows = group.initialIDs.compactMap { tasks[$0] }
        allRows = group.allIDs.compactMap { tasks[$0] }
    }
}

struct ConsoleOutlineProjection {
    let tasksByProjectID: [String: [CorptieTask]]
    var projects: [Project]
    let processingProjectIDs: Set<String>
    var projectRowsByProjectID: [String: ConsoleOutlineProjectRows] = [:]
    var archivedTasksByProjectID: [String: [CorptieTask]] = [:]
    var archivedRowsByProjectID: [String: [SessionRowModel]] = [:]
    static let empty = Self(tasksByProjectID: [:], projects: [], processingProjectIDs: [])
}

struct ConsoleOutlineTaskRecord: Equatable, Sendable {
    let id: String, projectID: String, parentID: String?, title: String, updatedAt: String
    let archived: Bool, done: Bool
    var pendingChildIDs: [String] = []
}

struct ConsoleOutlineGroupSource: Equatable, Sendable {
    let records: [ConsoleOutlineTaskRecord]
    let directIDs: [String]
    let expanded: Set<String>
    let sort: ProjectOutlineSort
    let activity: [String: String]
}

struct ConsoleOutlineComputedGroup: Sendable {
    let source: ConsoleOutlineGroupSource
    let rootCount: Int
    let initialIDs: [String]
    let allIDs: [String]
    let nativeIDs: [String]
}

struct ConsoleOutlineComputation: Sendable {
    let key: ConsoleOutlineProjectionKey
    var projectIDs: [String]
    let active: [String: ConsoleOutlineComputedGroup]
    let archived: [String: ConsoleOutlineComputedGroup]
    let archivedSessionIDs: [String: [String]]
    let rebuiltProjectIDs: Set<String>
    let usedMainThread: Bool
}

/// Only Sendable values cross the worker boundary; no observable stores or UI models.
struct ConsoleOutlineSnapshot: Sendable {
    struct ProjectRecord: Sendable { let id: String }
    let key: ConsoleOutlineProjectionKey
    let tasks: [ConsoleOutlineTaskRecord]
    let projects: [ProjectRecord]
    let sessions: [TaskSession]
    let archivedSessions: [TaskSession]

    @MainActor init(key: ConsoleOutlineProjectionKey, tasks: [CorptieTask], projects: [Project],
                    sessions: [TaskSession], archivedSessions: [TaskSession]) {
        self.key = key
        let searching = !key.search.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        self.tasks = tasks.lazy.filter { ($0.sessionPurpose ?? .ordinary) == .ordinary }.map {
            ConsoleOutlineTaskRecord(id: $0.id, projectID: $0.projectId, parentID: $0.outlineParentID,
                title: searching || key.sort == .name ? $0.title : "",
                updatedAt: key.sort == .updated ? $0.updatedAt : "", archived: $0.archived == true, done: $0.lifecycleState == "done",
                pendingChildIDs: $0.hierarchy?.pendingChildren?.map(\.id) ?? [])
        }
        self.projects = projects.map { ProjectRecord(id: $0.id) }
        self.sessions = key.sort == .updated ? sessions : []
        self.archivedSessions = key.showsArchive ? archivedSessions.filter { ($0.sessionPurpose ?? .ordinary) == .ordinary } : []
    }

    nonisolated func compute(previous: ConsoleOutlineComputation?) -> ConsoleOutlineComputation? {
        guard !Task.isCancelled else { return nil }
        let query = key.search.trimmingCharacters(in: .whitespacesAndNewlines)
        let byID = Dictionary(tasks.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        var taskActivity: [String: String] = [:]
        for session in sessions {
            guard let date = session.lastMessageAt else { continue }
            if let id = session.taskId { taskActivity[id] = max(taskActivity[id] ?? "", date) }
        }
        var rebuilt: Set<String> = []
        func groups(archived: Bool, old: [String: ConsoleOutlineComputedGroup]) -> [String: ConsoleOutlineComputedGroup] {
            let matching = tasks.filter {
                $0.archived == archived && (archived || !$0.done)
                    && (query.isEmpty || $0.title.localizedCaseInsensitiveContains(query))
            }
            var result: [String: ConsoleOutlineComputedGroup] = [:]
            for (projectID, direct) in Dictionary(grouping: matching, by: \.projectID) {
                if Task.isCancelled { break }
                let ids = Set(direct.map(\.id))
                var included = ids
                var parents: [ConsoleOutlineTaskRecord] = []
                var pending = direct
                while let item = pending.popLast() {
                    if let id = item.parentID, included.insert(id).inserted, let parent = byID[id], parent.projectID == projectID {
                        parents.append(parent); pending.append(parent)
                    }
                }
                let records = direct + parents
                let recordIDs = Set(records.map(\.id))
                let activity: [String: String] = key.sort == .updated
                    ? Dictionary(records.compactMap { record in taskActivity[record.id].map { (record.id, $0) } },
                        uniquingKeysWith: { _, last in last }) : [:]
                let source = ConsoleOutlineGroupSource(records: records, directIDs: direct.map(\.id),
                    expanded: key.showsArchive && key.search.isEmpty ? key.expandedTaskIDs.intersection(recordIDs) : recordIDs,
                    sort: key.sort, activity: activity)
                if let cached = old[projectID], cached.source == source { result[projectID] = cached; continue }
                rebuilt.insert(projectID)
                let ordered = key.sort.ordered(direct, id: { $0.id }, title: { $0.title }, updatedAt: { $0.updatedAt },
                    activityAt: { activity[$0.id] }, prioritizesActivity: true) + parents
                let nodes = ordered.map { TaskHierarchyIndex.Node(id: $0.id, projectId: $0.projectID, parentTaskId: $0.parentID) }
                let hierarchy = TaskHierarchyIndex(nodes: nodes)
                let orderedIDs = TaskHierarchyIndex.visibleOrder(nodes: nodes, expanded: source.expanded)
                let roots = orderedIDs.filter { byID[$0]?.parentID == nil }
                let initial = Set(roots.prefix(ProjectOutlineTaskDisclosurePolicy.defaultVisibleCount))
                result[projectID] = ConsoleOutlineComputedGroup(source: source, rootCount: roots.count,
                    initialIDs: orderedIDs.filter { initial.contains(hierarchy.rootByTaskID[$0] ?? $0) }, allIDs: orderedIDs, nativeIDs: TaskHierarchyIndex.visibleOrder(nodes: ordered.map {
                        .init(id: $0.id, projectId: $0.projectID, parentTaskId: $0.parentID)
                    }, expanded: recordIDs))
            }
            return result
        }
        let active = groups(archived: false, old: previous?.active ?? [:])
        let archived = key.showsArchive ? groups(archived: true, old: previous?.archived ?? [:]) : [:]
        let excluded = archived.mapValues { Set($0.source.directIDs) }
        var archiveIDs: [String: [String]] = [:]
        for session in archivedSessions where session.resolvedSessionKind == .worker {
            if !query.isEmpty && ![session.title, session.summary, session.agent, session.external?.cwd ?? ""]
                .contains(where: { $0.localizedCaseInsensitiveContains(query) }) { continue }
            let projectID = session.projectId ?? session.taskId.flatMap { byID[$0]?.projectID } ?? ""
            if let taskID = session.taskId, excluded[projectID]?.contains(taskID) == true { continue }
            archiveIDs[projectID, default: []].append(session.id)
        }
        guard !Task.isCancelled else { return nil }
        // Project positions survive sort, activity and inventory refreshes. Only
        // Task groups above use the selected ordering; newly seen Projects append.
        let incomingProjectIDs = projects.map(\.id)
        let incoming = Set(incomingProjectIDs)
        let retained = (previous?.projectIDs ?? []).filter { incoming.contains($0) }
        let known = Set(retained)
        let projectIDs = retained + incomingProjectIDs.filter { !known.contains($0) }
        return ConsoleOutlineComputation(key: key, projectIDs: projectIDs, active: active, archived: archived,
            archivedSessionIDs: archiveIDs, rebuiltProjectIDs: rebuilt, usedMainThread: Thread.isMainThread)
    }
}

/// A single bounded published snapshot. Rendering never invokes a builder.
@MainActor
final class ConsoleOutlineProjectionStore: ObservableObject {
    @Published private(set) var prepared = ConsoleOutlineProjection.empty
    private(set) var preparedKey: ConsoleOutlineProjectionKey?
    private(set) var requestedKey: ConsoleOutlineProjectionKey?
    private var computation: ConsoleOutlineComputation?
    private var worker: Task<ConsoleOutlineComputation?, Never>?
    private var generation: UInt64 = 0
    private(set) var computationCount = 0
    private(set) var rebuiltProjectIDs: Set<String> = []
    private(set) var lastComputationUsedMainThread = false

    private static let manualProjectOrderKey = "console.workOutline.manualOrder.v1"
    private let defaults: UserDefaults?
    private var manualProjectOrder: [String]

    // Tests and transient projections remain in-memory unless a preferences
    // store is explicitly supplied by the application host.
    init(defaults: UserDefaults? = nil) {
        self.defaults = defaults
        manualProjectOrder = defaults?.stringArray(forKey: Self.manualProjectOrderKey) ?? []
    }

    /// Reorder only the small Project inventory; reuse all prepared Task rows.
    @discardableResult
    func moveProject(_ sourceID: String, relativeTo targetID: String, after: Bool) -> Bool {
        guard sourceID != targetID,
              let source = prepared.projects.firstIndex(where: { $0.id == sourceID }),
              prepared.projects.contains(where: { $0.id == targetID }) else { return false }
        var projects = prepared.projects
        let moved = projects.remove(at: source)
        guard let target = projects.firstIndex(where: { $0.id == targetID }) else { return false }
        projects.insert(moved, at: target + (after ? 1 : 0))
        let ids = projects.map(\.id)
        guard ids != prepared.projects.map(\.id) else { return false }
        computation?.projectIDs = ids
        var next = prepared
        next.projects = projects
        prepared = next
        manualProjectOrder = ids
        defaults?.set(ids, forKey: Self.manualProjectOrderKey)
        return true
    }

    func prepare(key: ConsoleOutlineProjectionKey, tasks: [CorptieTask], projects: [Project], sessions: [TaskSession],
                 archivedRows: [SessionRowModel] = [], isCurrent: () -> Bool = { true }) async {
        requestedKey = key
        if preparedKey == key {
            generation &+= 1; worker?.cancel(); worker = nil
            return
        }
        generation &+= 1
        let requested = generation
        worker?.cancel()
        let snapshot = ConsoleOutlineSnapshot(key: key, tasks: tasks, projects: projects, sessions: sessions,
            archivedSessions: archivedRows.map(\.session))
        let previous = computation
        let work = Task.detached(priority: .userInitiated) { snapshot.compute(previous: previous) }
        worker = work
        let result = await withTaskCancellationHandler { await work.value } onCancel: { work.cancel() }
        guard requested == generation else { return }
        worker = nil
        guard !Task.isCancelled, isCurrent(), var result else { return }
        // A drag may have committed while the background snapshot was running.
        let incoming = Set(result.projectIDs)
        let preferredOrder = manualProjectOrder.isEmpty ? (computation?.projectIDs ?? []) : manualProjectOrder
        var seen: Set<String> = []
        let retained = preferredOrder.filter { incoming.contains($0) && seen.insert($0).inserted }
        let known = Set(retained)
        result.projectIDs = retained + result.projectIDs.filter { !known.contains($0) }
        let tasksByID = Dictionary(tasks.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        let projectsByID = Dictionary(projects.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        let archivedByID = Dictionary(archivedRows.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        var rows = result.active.mapValues { ConsoleOutlineProjectRows(group: $0, tasks: tasksByID) }
        for id in rows.keys {
            rows[id]?.structureRevision = result.rebuiltProjectIDs.contains(id)
                ? computationCount + 1 : prepared.projectRowsByProjectID[id]?.structureRevision ?? 0
        }
        let projection = ConsoleOutlineProjection(tasksByProjectID: rows.mapValues(\.allRows),
            projects: result.projectIDs.compactMap { projectsByID[$0] }, processingProjectIDs: [], projectRowsByProjectID: rows,
            archivedTasksByProjectID: result.archived.mapValues { $0.allIDs.compactMap { tasksByID[$0] } },
            archivedRowsByProjectID: result.archivedSessionIDs.mapValues { $0.compactMap { archivedByID[$0] } })
        computation = result
        preparedKey = key
        rebuiltProjectIDs = result.rebuiltProjectIDs
        lastComputationUsedMainThread = result.usedMainThread
        computationCount += 1
        prepared = projection
    }
}
