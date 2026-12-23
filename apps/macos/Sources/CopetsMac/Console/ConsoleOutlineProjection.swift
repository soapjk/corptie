import Combine
import CorptieConversation
import CorptieClientCore
import Foundation

struct ConsoleOutlineProjectionKey: Equatable, Sendable {
    let entityRevision: UInt64
    let sessionRevision: UInt64
    let search: String
    let sort: ProjectOutlineSort
    var expandedWorkerSessionIDs: Set<String> = []
    var archiveRevision: UInt64 = 0
    var archiveFilterRevision: UInt64 = 0
    var showsArchive = false
}

/// Prepared when the inventory changes, never while toggling a Project card.
struct ConsoleOutlineProjectRows: Sendable {
    static let empty = Self(orderedTasks: [])
    var structureRevision = 0
    let rootCount: Int
    let initialRows: [CorptieWorkerSession]
    let allRows: [CorptieWorkerSession]
    let nativeRoots: [CorptieWorkerSession]
    let nativePreviewRoots: [CorptieWorkerSession]
    let nativeChildren: [String: [CorptieWorkerSession]]

    init(orderedTasks: [CorptieWorkerSession]) {
        let roots = orderedTasks.filter { $0.outlineParentID == nil }
        nativeRoots = roots
        nativePreviewRoots = Array(roots.prefix(ProjectOutlineTaskDisclosurePolicy.defaultVisibleCount))
        nativeChildren = Dictionary(grouping: orderedTasks.filter { $0.outlineParentID != nil }, by: { $0.outlineParentID! })
        rootCount = roots.count
        allRows = orderedTasks
        let initialRootIDs = Set(roots.prefix(ProjectOutlineTaskDisclosurePolicy.defaultVisibleCount).map(\.id))
        initialRows = orderedTasks.filter { initialRootIDs.contains($0.outlineParentID ?? $0.id) }
    }

    func rows(showsAll: Bool) -> [CorptieWorkerSession] { showsAll ? allRows : initialRows }

    init(group: ConsoleOutlineComputedGroup, tasks: [String: CorptieWorkerSession]) {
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
    let tasksByProjectID: [String: [CorptieWorkerSession]]
    var projects: [Project]
    let processingProjectIDs: Set<String>
    var projectRowsByProjectID: [String: ConsoleOutlineProjectRows] = [:]
    var archivedTasksByProjectID: [String: [CorptieWorkerSession]] = [:]
    var archivedRowsByProjectID: [String: [SessionRowModel]] = [:]
    static let empty = Self(tasksByProjectID: [:], projects: [], processingProjectIDs: [])
}

struct ConsoleOutlineTaskRecord: Equatable, Sendable {
    let id: String, projectID: String, parentID: String?, title: String, updatedAt: String
    let archived: Bool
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

    init(key: ConsoleOutlineProjectionKey, tasks: [CorptieWorkerSession], projects: [Project],
         sessions: [TaskSession], archivedSessions: [TaskSession]) {
        self.key = key
        let searching = !key.search.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        self.tasks = tasks.lazy.filter { ($0.sessionPurpose ?? .ordinary) == .ordinary }.map {
            ConsoleOutlineTaskRecord(id: $0.id, projectID: $0.projectId, parentID: $0.outlineParentID,
                title: searching || key.sort == .name ? $0.title : "",
                updatedAt: key.sort == .updated ? $0.updatedAt : "", archived: $0.archived == true,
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
            if let id = session.workerSessionId { taskActivity[id] = max(taskActivity[id] ?? "", date) }
        }
        var rebuilt: Set<String> = []
        func groups(archived: Bool, old: [String: ConsoleOutlineComputedGroup]) -> [String: ConsoleOutlineComputedGroup] {
            let matching = tasks.filter {
                $0.archived == archived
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
                    expanded: key.showsArchive && key.search.isEmpty ? key.expandedWorkerSessionIDs.intersection(recordIDs) : recordIDs,
                    sort: key.sort, activity: activity)
                if let cached = old[projectID], cached.source == source { result[projectID] = cached; continue }
                rebuilt.insert(projectID)
                let ordered = key.sort.ordered(direct, id: { $0.id }, title: { $0.title }, updatedAt: { $0.updatedAt },
                    activityAt: { activity[$0.id] }, prioritizesActivity: true) + parents
                let nodes = ordered.map { TaskHierarchyIndex.Node(id: $0.id, projectId: $0.projectID, parentWorkerSessionId: $0.parentID) }
                let hierarchy = TaskHierarchyIndex(nodes: nodes)
                let orderedIDs = TaskHierarchyIndex.visibleOrder(nodes: nodes, expanded: source.expanded)
                let roots = orderedIDs.filter { byID[$0]?.parentID == nil }
                let initial = Set(roots.prefix(ProjectOutlineTaskDisclosurePolicy.defaultVisibleCount))
                result[projectID] = ConsoleOutlineComputedGroup(source: source, rootCount: roots.count,
                    initialIDs: orderedIDs.filter { initial.contains(hierarchy.rootByWorkerSessionID[$0] ?? $0) }, allIDs: orderedIDs, nativeIDs: TaskHierarchyIndex.visibleOrder(nodes: ordered.map {
                        .init(id: $0.id, projectId: $0.projectID, parentWorkerSessionId: $0.parentID)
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
            let projectID = session.projectId ?? session.workerSessionId.flatMap { byID[$0]?.projectID } ?? ""
            if let workerSessionID = session.workerSessionId, excluded[projectID]?.contains(workerSessionID) == true { continue }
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

/// Selection, expansion, geometry and streaming text are deliberately absent.
struct ConsoleSidebarRequest: Equatable, Sendable {
    let sessionRevision: UInt64
    let entityRevision: UInt64
    let deviceRevision: UInt64
    let sort: ProjectOutlineSort
    let archive: Bool
    let flat: Bool
    let discussionTitle: String
    var search = ""
    var filterRevision: UInt64 = 0
}

extension TaskSession {
    var isPersonalChat: Bool {
        resolvedSessionKind == .assistantChat && projectId == nil && workerSessionId == nil && isVisibleInSessionList
    }

    var botChatKey: BotChatKey {
        BotChatKey(roleID: roleId, workspace: ClientWorkspaceScope.parse(id)?.scope)
    }

    var needsSidebarAttention: Bool {
        attention != nil || isSessionUnread(self)
            || [.running, .blocked, .failed].contains(executionTaskStatus)
    }
}

/// IDs only. The outline binds visible items to the live row models on the UI actor.
struct ConsoleSidebarSnapshot: Sendable {
    struct Group: Sendable {
        var roots: [String] = []
        var visibleRoots: [String] = []
        var earlier: Set<String> = []
        var hasRunningSession = false
        var children: [String: [String]] = [:]
        var structureRevision = 0
    }

    let request: ConsoleSidebarRequest
    let chatGroups: [BotChatGroup<String>]
    let projects: [String: Group]
    let workspaceRoots: [String: String]
    let flatIDs: [String]
    let nextExpiry: Date?
    let usedMainThread: Bool
}

/// One serial planner per console. SwiftUI cancels the old request on a key change.
actor ConsoleSidebarPlanner {
    private static let recentInterval: TimeInterval = 72 * 60 * 60

    func prepare(_ request: ConsoleSidebarRequest, orderedIDs: [String], lookup: TaskSessionLookup,
                 tasks: [CorptieWorkerSession], repositories: [GitRepository] = [], workspaces: [WorkspaceResource] = [],
                 availableRoleIDs: [String] = [], now: Date = .now)
        -> ConsoleSidebarSnapshot? {
        guard !Task.isCancelled else { return nil }
        var roots: [String: String] = [:]
        for repository in repositories { roots[repository.workspaceId] = repository.path }
        for workspace in workspaces {
            roots[workspace.workspaceId] = workspace.location == nil ? workspace.rootPath : nil
        }
        var taskProjects: [String: String]?
        var chats: [TaskSession] = []
        var workers: [String: [TaskSession]] = [:]
        var shadows: [String: [String]] = [:]
        var flat: [(id: String, title: String, activity: String?, updated: String)] = []
        let sortsFlat = request.flat && request.sort != .standard
        for id in orderedIDs {
            guard !Task.isCancelled else { return nil }
            guard let row = lookup.byID[id] else { continue }
            if !request.archive, let owner = row.shadowOwnerSessionId {
                shadows[owner, default: []].append(id)
            }
            guard !row.isCoordinationShadow else { continue }
            if sortsFlat, !request.archive, row.resolvedSessionKind == .projectChat,
               let projectID = row.projectId, lookup.projectChat(for: projectID)?.id == id {
                flat.append(("project-chat:" + projectID, request.discussionTitle, row.lastMessageAt, row.updatedAt))
            }
            guard matchesSessionSearch(row, trimmedQuery: request.search) else { continue }
            if row.isPersonalChat {
                chats.append(row)
            } else if row.resolvedSessionKind == .worker, row.isVisibleInSessionList {
                var project = row.projectId
                if project == nil, let workerSessionID = row.workerSessionId {
                    if taskProjects == nil {
                        taskProjects = Dictionary(tasks.map { ($0.id, $0.projectId) }, uniquingKeysWith: { _, last in last })
                    }
                    project = taskProjects?[workerSessionID]
                }
                workers[project ?? "", default: []].append(row)
            }
        }
        func ordered(_ rows: [TaskSession], _ sort: ProjectOutlineSort) -> [TaskSession] {
            sort.ordered(rows, id: { $0.id }, title: { $0.title },
                         updatedAt: { $0.updatedAt }, activityAt: { $0.lastMessageAt })
        }
        func owner(_ row: TaskSession) -> String { row.logicalSessionId ?? row.external?.logicalSessionId ?? row.id }
        var groups: [String: ConsoleSidebarSnapshot.Group] = [:]
        let groupByAge = !request.archive && !request.flat && request.search.isEmpty
        var nextExpiry: Date?
        let fractional = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
        let standard = Date.ISO8601FormatStyle()
        for (project, rows) in workers {
            guard !Task.isCancelled else { return nil }
            let sorted = ordered(rows, request.sort)
            let byOwner = Dictionary(sorted.map { (owner($0), $0.id) }, uniquingKeysWith: { first, _ in first })
            var group = ConsoleSidebarSnapshot.Group()
            for row in sorted {
                if row.executionTaskStatus == .running { group.hasRunningSession = true }
                if !request.archive, let parent = row.parentLogicalSessionId.flatMap({ byOwner[$0] }), parent != row.id {
                    group.children[parent, default: []].append(row.id)
                } else {
                    group.roots.append(row.id)
                    if groupByAge, !row.needsSidebarAttention,
                       let updated = (try? fractional.parse(row.updatedAt)) ?? (try? standard.parse(row.updatedAt)) {
                        let expiry = updated.addingTimeInterval(Self.recentInterval)
                        if expiry <= now {
                            group.earlier.insert(row.id)
                            continue
                        }
                        nextExpiry = min(nextExpiry ?? expiry, expiry)
                    }
                    if groupByAge { group.visibleRoots.append(row.id) }
                    if sortsFlat {
                        let title = request.sort == .name ? SessionRowModel.makeListTitle(for: row) : ""
                        flat.append(("session:" + row.id, title, row.lastMessageAt, row.updatedAt))
                    }
                }
            }
            if !shadows.isEmpty {
                for row in sorted {
                    if let ids = shadows[owner(row)] { group.children[row.id, default: []].append(contentsOf: ids) }
                }
            }
            group.structureRevision = group.children.hashValue
            groups[project] = group
        }
        guard !Task.isCancelled else { return nil }
        let flatIDs = request.sort.ordered(flat, id: { $0.id }, title: { $0.title }, updatedAt: { $0.updated },
            activityAt: { $0.activity.flatMap { $0.isEmpty ? nil : $0 } }, prioritizesActivity: true).map(\.id)
        let chatGroups = BotChatGroup<String>.ordered(ordered(chats, .updated),
            availableRoleIDs: request.archive || !request.search.isEmpty ? [] : availableRoleIDs,
            key: \.botChatKey, row: \.id)
        return ConsoleSidebarSnapshot(request: request, chatGroups: chatGroups,
            projects: groups, workspaceRoots: roots, flatIDs: flatIDs, nextExpiry: nextExpiry,
            usedMainThread: Thread.isMainThread)
    }
}

/// A single bounded published snapshot. Rendering never invokes a builder.
@MainActor
final class ConsoleOutlineProjectionStore: ObservableObject {
    @Published private(set) var prepared = ConsoleOutlineProjection.empty
    @Published private(set) var sidebar: ConsoleSidebarSnapshot?
    private let sidebarPlanner = ConsoleSidebarPlanner()
    private(set) var sidebarVersion: UInt64 = 0
    private var sidebarRequestID: UInt64 = 0

    func prepareSidebar(_ request: ConsoleSidebarRequest, index: SessionIndexStore, tasks: [CorptieWorkerSession],
                        repositories: [GitRepository] = [], workspaces: [WorkspaceResource] = [],
                        availableRoleIDs: [String] = [],
                        isCurrent: () -> Bool = { true }) async {
        sidebarRequestID &+= 1
        let id = sidebarRequestID
        guard !Task.isCancelled else { return }
        if let sidebar, sidebar.request == request, (sidebar.nextExpiry ?? .distantFuture) > .now { return }
        let next = await sidebarPlanner.prepare(request, orderedIDs: index.orderedIDs, lookup: index.taskSessionLookup,
                                                 tasks: tasks, repositories: repositories, workspaces: workspaces,
                                                 availableRoleIDs: availableRoleIDs)
        guard let next, id == sidebarRequestID, !Task.isCancelled, isCurrent() else { return }
        sidebarVersion &+= 1
        sidebar = next
    }

    private(set) var preparedKey: ConsoleOutlineProjectionKey?
    private(set) var requestedKey: ConsoleOutlineProjectionKey?
    private var computation: ConsoleOutlineComputation?
    private typealias PreparedOutline = (computation: ConsoleOutlineComputation,
                                         rows: [String: ConsoleOutlineProjectRows],
                                         archivedTasks: [String: [CorptieWorkerSession]],
                                         tasksByProject: [String: [CorptieWorkerSession]],
                                         projectsByID: [String: Project])
    private var worker: Task<PreparedOutline?, Never>?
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
        var seen = Set<String>()
        manualProjectOrder = (defaults?.stringArray(forKey: Self.manualProjectOrderKey) ?? []).filter { seen.insert($0).inserted }
    }

    func orderedProjects(including remote: [Project], includesLocal: Bool = true) -> [Project] {
        let local = includesLocal ? prepared.projects : []
        guard !remote.isEmpty else { return local }
        let projects = local + remote
        guard !manualProjectOrder.isEmpty else { return projects }
        var remaining = Dictionary(uniqueKeysWithValues: projects.map { ($0.id, $0) })
        let retained = manualProjectOrder.compactMap { remaining.removeValue(forKey: $0) }
        return retained + projects.filter { remaining[$0.id] != nil }
    }

    /// Reorder only visible slots. Offline and filtered projects keep their positions.
    @discardableResult
    func moveProject(_ sourceID: String, relativeTo targetID: String, after: Bool,
                     visibleIDs: [String]? = nil) -> Bool {
        let visible = visibleIDs ?? prepared.projects.map(\.id)
        guard sourceID != targetID, let source = visible.firstIndex(of: sourceID),
              let target = visible.firstIndex(of: targetID) else { return false }
        let destination = target + (after ? 1 : 0) - (source < target ? 1 : 0)
        guard source != destination else { return false }
        var moved = visible
        moved.remove(at: source)
        moved.insert(sourceID, at: destination)

        var ids = manualProjectOrder
        var known = Set(ids)
        for project in prepared.projects where known.insert(project.id).inserted { ids.append(project.id) }
        for id in visible where known.insert(id).inserted { ids.append(id) }
        let slots = Set(visible)
        var index = 0
        for i in ids.indices where slots.contains(ids[i]) {
            ids[i] = moved[index]
            index += 1
        }
        manualProjectOrder = ids
        defaults?.set(ids, forKey: Self.manualProjectOrderKey)

        let local = Dictionary(uniqueKeysWithValues: prepared.projects.map { ($0.id, $0) })
        var next = prepared
        next.projects = ids.compactMap { local[$0] }
        computation?.projectIDs = next.projects.map(\.id)
        sidebarVersion &+= 1
        prepared = next
        return true
    }

    func prepare(key: ConsoleOutlineProjectionKey, tasks: [CorptieWorkerSession], projects: [Project], sessions: [TaskSession],
                 archivedRows: [SessionRowModel] = [], isCurrent: () -> Bool = { true }) async {
        requestedKey = key
        if preparedKey == key {
            generation &+= 1; worker?.cancel(); worker = nil
            return
        }
        generation &+= 1
        let requested = generation
        worker?.cancel()
        // Read live row models only here. Grouping, building the ID index and
        // resolving the task tree all operate on value snapshots off the UI actor.
        let archivedSessions = key.showsArchive ? archivedRows.map(\.session) : []
        let previous = computation
        let previousRows = prepared.projectRowsByProjectID
        let revision = computationCount + 1
        let work = Task.detached(priority: .userInitiated) { () -> PreparedOutline? in
            guard !Task.isCancelled else { return nil }
            let snapshot = ConsoleOutlineSnapshot(key: key, tasks: tasks, projects: projects, sessions: sessions,
                                                  archivedSessions: archivedSessions)
            guard let result = snapshot.compute(previous: previous), !Task.isCancelled else { return nil }
            let tasksByID = Dictionary(tasks.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
            var rows = result.active.mapValues { ConsoleOutlineProjectRows(group: $0, tasks: tasksByID) }
            for id in rows.keys {
                rows[id]?.structureRevision = result.rebuiltProjectIDs.contains(id)
                    ? revision : previousRows[id]?.structureRevision ?? 0
            }
            let archived = result.archived.mapValues { $0.allIDs.compactMap { tasksByID[$0] } }
            let projectsByID = Dictionary(projects.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
            return (result, rows, archived, rows.mapValues(\.allRows), projectsByID)
        }
        worker = work
        let output = await withTaskCancellationHandler { await work.value } onCancel: { work.cancel() }
        guard requested == generation else { return }
        worker = nil
        guard !Task.isCancelled, isCurrent(), let output else { return }
        var result = output.computation
        // A drag may have committed while the background snapshot was running.
        let incoming = Set(result.projectIDs)
        let preferredOrder = manualProjectOrder.isEmpty ? (computation?.projectIDs ?? []) : manualProjectOrder
        var seen: Set<String> = []
        let retained = preferredOrder.filter { incoming.contains($0) && seen.insert($0).inserted }
        let known = Set(retained)
        result.projectIDs = retained + result.projectIDs.filter { !known.contains($0) }
        let archivedByID = key.showsArchive
            ? Dictionary(archivedRows.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last }) : [:]
        let projection = ConsoleOutlineProjection(tasksByProjectID: output.tasksByProject,
            projects: result.projectIDs.compactMap { output.projectsByID[$0] }, processingProjectIDs: [], projectRowsByProjectID: output.rows,
            archivedTasksByProjectID: output.archivedTasks,
            archivedRowsByProjectID: result.archivedSessionIDs.mapValues { $0.compactMap { archivedByID[$0] } })
        computation = result
        preparedKey = key
        rebuiltProjectIDs = result.rebuiltProjectIDs
        lastComputationUsedMainThread = result.usedMainThread
        computationCount += 1
        prepared = projection
    }
}
