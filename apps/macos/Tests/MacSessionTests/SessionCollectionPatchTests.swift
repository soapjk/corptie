import Combine
import CorptieClientCore
import Foundation
import Testing
@testable import CorptieMac

@MainActor
struct SessionCollectionPatchTests {
    @Test func cachedShadowKeepsItsOwnRouteAndRequiresOneConsistentOwner() throws {
        var shadow = makeSession(id: "session:shadow", sessionKind: .worker,
                                 workerSessionId: "logical:owner", projectId: "work:p")
        shadow.sessionPurpose = .coordinationShadow
        shadow.shadowOwnerSessionId = "logical:owner"
        shadow.logicalSessionId = "session:shadow"
        func restore(_ row: TaskSession) throws -> TaskSession {
            try JSONDecoder().decode(TaskSession.self, from: JSONEncoder().encode(row))
        }
        let restored = try restore(shadow)
        #expect(restored.logicalSessionId == shadow.id)
        #expect(restored.workerSessionId == "logical:owner")
        #expect(restored.isCoordinationShadow)
        shadow.logicalSessionId = nil
        let partial = try restore(shadow)
        #expect(partial.logicalSessionId == nil)
        shadow.logicalSessionId = "logical:owner"
        #expect(throws: ClientConnectionError.self) { try restore(shadow) }
        shadow.logicalSessionId = "session:shadow"
        shadow.shadowOwnerSessionId = "logical:other"
        #expect(throws: ClientConnectionError.self) { try restore(shadow) }
    }

    @Test func sidebarPreparesStableHierarchyAndRejectsSupersededSearch() async throws {
        let index = SessionIndexStore()
        let store = ConsoleOutlineProjectionStore()
        let task = makeCorptieTask(id: "p", lifecycleState: "in_progress")
        let parent = makeSession(id: "root", title: "Zebra", sessionKind: .worker, workerSessionId: task.id)
        var child = makeSession(id: "child", title: "Needle", sessionKind: .worker, workerSessionId: "c", projectId: task.projectId)
        child.parentLogicalSessionId = parent.logicalSessionId
        var shadow = makeSession(id: "shadow", sessionKind: .worker, workerSessionId: "s", projectId: task.projectId)
        shadow.shadowOwnerSessionId = parent.logicalSessionId
        let other = makeSession(id: "second", title: "Alpha", sessionKind: .worker, workerSessionId: "other",
                                projectId: task.projectId, lastMessageAt: "2026-12-15")
        let chat = makeSession(id: "chat", sessionKind: .assistantChat, updatedAt: "2026-11-01")
        let newer = makeSession(id: "newer", sessionKind: .assistantChat, lastMessageAt: "2026-12-10")
        let discussion = makeSession(id: "talk", sessionKind: .projectChat, projectId: task.projectId)
        let sessions = [parent, child, shadow, other, chat, newer, discussion]
        index.replaceAll(with: sessions)
        let request = ConsoleSidebarRequest(sessionRevision: index.sidebarRevision, entityRevision: 1,
            deviceRevision: 0, sort: .name, archive: false, flat: true, discussionTitle: "Discussion")
        await store.prepareSidebar(request, index: index, tasks: [task])
        let snapshot = try #require(store.sidebar)
        #expect(!snapshot.usedMainThread)
        #expect(snapshot.projects[task.projectId]?.roots == ["second", "root"])
        #expect(snapshot.projects[task.projectId]?.earlier.isEmpty == true)
        #expect(snapshot.nextExpiry == nil)
        #expect(snapshot.projects[task.projectId]?.children[parent.id] == ["child", "shadow"])
        #expect(snapshot.chatGroups.map(\.rows) == [["newer", "chat"]])
        #expect(snapshot.flatIDs == ["session:second", "project-chat:project:1", "session:root"])
        let version = store.sidebarVersion
        await store.prepareSidebar(request, index: index, tasks: [task])
        #expect(store.sidebarVersion == version)
        var search = request
        search.search = "needle"
        await store.prepareSidebar(search, index: index, tasks: [task], isCurrent: { false })
        #expect(store.sidebarVersion == version)
        await store.prepareSidebar(search, index: index, tasks: [task])
        #expect(store.sidebar?.projects[task.projectId]?.roots == ["child"])
        #expect(store.sidebar?.projects[task.projectId]?.earlier.isEmpty == true)
        #expect(store.sidebar?.chatGroups.isEmpty == true)
        let archive = ConsoleSidebarRequest(sessionRevision: index.sidebarRevision, entityRevision: 1,
            deviceRevision: 0, sort: .updated, archive: true, flat: false, discussionTitle: "")
        await store.prepareSidebar(archive, index: index, tasks: [task])
        #expect(store.sidebar?.projects[task.projectId]?.roots == ["second", "child", "root"])
        #expect(store.sidebar?.projects[task.projectId]?.earlier.isEmpty == true)
        #expect(store.sidebar?.projects[task.projectId]?.children.isEmpty == true)
    }

    @Test func earlierTasksKeepRunningBlockedFailedAndUnreadRootsVisible() async throws {
        let index = SessionIndexStore()
        let store = ConsoleOutlineProjectionStore()
        var sessions = (0..<10).map { number in
            makeSession(id: "s\(number)", title: "Task \(number)", sessionKind: .worker,
                        workerSessionId: "t\(number)", projectId: "p", status: .complete)
        }
        sessions[5].executionStatus = "running"
        sessions[6].executionStatus = "blocked"
        sessions[7].executionStatus = "failed"
        sessions[8].lastAgentMessageSequence = 4
        sessions[8].lastReadMessageSequence = 2
        index.replaceAll(with: sessions)
        let request = ConsoleSidebarRequest(sessionRevision: index.sidebarRevision, entityRevision: 1,
            deviceRevision: 0, sort: .name, archive: false, flat: false, discussionTitle: "")
        await store.prepareSidebar(request, index: index, tasks: [])
        let group = try #require(store.sidebar?.projects["p"])
        #expect(group.visibleRoots == ["s5", "s6", "s7", "s8"])
        #expect(group.earlier == ["s0", "s1", "s2", "s3", "s4", "s9"])
        #expect(group.hasRunningSession)
        sessions[8].lastReadMessageSequence = 4
        index.replaceAll(with: sessions)
        #expect(index.sidebarRevision > request.sessionRevision)
    }

    @Test func recentProjectSessionsUseRollingTimeRegardlessOfSortOrCount() async throws {
        let now = try Date.ISO8601FormatStyle().parse("2026-12-19T12:00:00Z")
        let index = SessionIndexStore()
        let planner = ConsoleSidebarPlanner()
        var sessions = (0..<8).map { number in
            makeSession(id: "s\(number)", title: "Task \(number)", sessionKind: .worker,
                        workerSessionId: "t\(number)", projectId: "p", updatedAt: "2026-12-19T10:00:00.123Z")
        }
        sessions[0] = makeSession(id: "s0", title: "Task 0", sessionKind: .worker, workerSessionId: "t0",
                                  projectId: "p", updatedAt: "2026-12-16T20:00:00+08:00")
        sessions[3] = makeSession(id: "s3", title: "Task 3", sessionKind: .worker, workerSessionId: "t3",
                                  projectId: "p", updatedAt: "2026-12-16T12:00:01Z")
        sessions.append(makeSession(id: "old", sessionKind: .worker, workerSessionId: "only",
                                    projectId: "small", updatedAt: "2026-12-15T12:00:00Z"))
        index.replaceAll(with: sessions)
        let request = ConsoleSidebarRequest(sessionRevision: index.sidebarRevision, entityRevision: 1,
            deviceRevision: 0, sort: .name, archive: false, flat: false, discussionTitle: "")
        func plan(_ date: Date) async -> ConsoleSidebarSnapshot? {
            await planner.prepare(request, orderedIDs: index.orderedIDs, lookup: index.taskSessionLookup,
                                  tasks: [], now: date)
        }
        let first = await plan(now)
        #expect(first?.projects["p"]?.visibleRoots == ["s1", "s2", "s3", "s4", "s5", "s6", "s7"])
        #expect(first?.projects["p"]?.earlier == ["s0"])
        #expect(first?.projects["small"]?.earlier == ["old"])
        #expect(first?.nextExpiry == now.addingTimeInterval(1))
        let later = await plan(now.addingTimeInterval(1))
        #expect(later?.projects["p"]?.earlier == ["s0", "s3"])
    }

    @Test func botGroupsIncludeOlderChatsBeforePreviewAndRefreshOnRoleOnlyChange() async throws {
        let index = SessionIndexStore()
        var rows = (0..<7).map { makeSession(id: "chat-\($0)", roleId: "a", sessionKind: .assistantChat,
                                            lastMessageAt: "2026-12-1\($0)") }
        rows.append(makeSession(id: "older", roleId: "b", sessionKind: .assistantChat, lastMessageAt: "2026-11-01"))
        rows.append(makeSession(id: "discussion", roleId: "b", sessionKind: .projectChat, projectId: "p"))
        rows.append(makeSession(id: "task", roleId: "b", sessionKind: .worker, workerSessionId: "t", projectId: "p"))
        index.replaceAll(with: rows)
        let revision = index.sidebarRevision
        let planner = ConsoleSidebarPlanner()
        let request = ConsoleSidebarRequest(sessionRevision: revision, entityRevision: 1, deviceRevision: 0,
            sort: .updated, archive: false, flat: true, discussionTitle: "Discussion")
        let snapshot = await planner.prepare(request, orderedIDs: index.orderedIDs, lookup: index.taskSessionLookup,
            tasks: [], availableRoleIDs: ["b", "a", "empty"])
        let groups = try #require(snapshot?.chatGroups)
        #expect(groups.map(\.id.roleID) == ["a", "b", "empty"])
        #expect(groups.map { $0.rows.count } == [7, 1, 0])
        #expect(groups[1].rows == ["older"])
        rows[7] = makeSession(id: "older", roleId: "a", sessionKind: .assistantChat, lastMessageAt: "2026-11-01")
        index.replaceAll(with: rows)
        #expect(index.sidebarRevision > revision)
    }

    @Test func newRunningWorkerPrecedesMessagesAndOnlyRealTransitionsChangeItsPosition() async throws {
        let index = SessionIndexStore()
        let planner = ConsoleSidebarPlanner()
        let now = try Date.ISO8601FormatStyle().parse("2026-12-19T12:00:00Z")
        var sessions = (0..<8).map { i in
            makeSession(id: "s\(i)", sessionKind: .worker, workerSessionId: "t\(i)", projectId: "p",
                        lastMessageAt: "2026-12-19T08:00:0\(i)Z")
        }
        sessions.append(makeSession(id: "new", sessionKind: .worker, workerSessionId: "new", projectId: "p",
                                    status: .running, updatedAt: "2026-12-19T09:00:00Z"))
        func visible() async -> [String]? {
            let request = ConsoleSidebarRequest(sessionRevision: index.sidebarRevision, entityRevision: 1,
                deviceRevision: 0, sort: .initial, archive: false, flat: false, discussionTitle: "")
            let snapshot = await planner.prepare(request, orderedIDs: index.orderedIDs,
                                                 lookup: index.taskSessionLookup, tasks: [], now: now)
            return snapshot?.projects["p"]?.visibleRoots
        }
        index.replaceAll(with: sessions)
        let initial = await visible()
        #expect(initial?.first == "new")
        #expect(initial?.last == "s0")
        let revision = index.sidebarRevision
        sessions[0].updatedAt = "2026-12-19T10:00:00Z"
        index.replaceAll(with: sessions)
        #expect(index.sidebarRevision == revision)
        sessions[0].executionStatus = "blocked"
        sessions[0].sortAt = "2026-12-19T10:01:00Z"
        index.replaceAll(with: sessions)
        #expect(index.sidebarRevision > revision)
        let afterWait = await visible()
        #expect(afterWait?.first == "s0")
        #expect(afterWait?.dropFirst().first == "new")
    }

    @Test func sidebarRefreshesOnRenameAndReparentButSkipsStreamingText() async {
        let index = SessionIndexStore()
        var row = makeSession(id: "one", sessionKind: .worker, workerSessionId: "t", projectId: "p", status: .running,
                              lastMessageAt: "2026-12-18", timelineRevision: 1)
        index.replaceAll(with: [row])
        let revision = index.sidebarRevision
        let filter = index.filterRevision
        let model = index.row(id: row.id)
        row = makeSession(id: "one", summary: "stream", sessionKind: .worker, workerSessionId: "t", projectId: "p",
                          status: .running, lastMessageAt: "2026-12-18", timelineRevision: 2)
        index.replaceAll(with: [row])
        #expect(index.sidebarRevision == revision)
        #expect(index.filterRevision > filter)
        #expect(index.row(id: row.id) === model)
        row.title = "new"
        index.replaceAll(with: [row])
        #expect(index.sidebarRevision > revision)
        let renamed = index.sidebarRevision
        row.parentLogicalSessionId = "logical:parent"
        index.replaceAll(with: [row])
        #expect(index.sidebarRevision > renamed)
        let planner = ConsoleSidebarPlanner()
        let request = ConsoleSidebarRequest(sessionRevision: index.sidebarRevision, entityRevision: 1,
            deviceRevision: 0, sort: .standard, archive: false, flat: false, discussionTitle: "", search: "stream")
        let next = await planner.prepare(request, orderedIDs: index.orderedIDs, lookup: index.taskSessionLookup, tasks: [])
        #expect(next?.projects["p"]?.roots == ["one"])
    }

    @Test func cardPlannerKeepsAttentionAndHierarchyOffTheUIActor() async throws {
        let project = makeProject(id: "project:1", name: "Work")
        let parent = makeCorptieTask(id: "p", lifecycleState: "in_progress")
        var child = makeCorptieTask(id: "c", lifecycleState: "in_progress")
        child.parentWorkerSessionId = parent.id
        let worker = makeSession(id: "w", sessionKind: .worker, workerSessionId: child.id, projectId: project.id, status: .running)
        let talk = makeSession(id: "talk", sessionKind: .projectChat, projectId: project.id, status: .running)
        let chat = makeSession(id: "ask", sessionKind: .assistantChat)
        let rows = [worker, talk, chat]
        let request = ProjectCanvasRequest(entities: 1, devices: 0, sessions: 1, selectedWorkerSessionID: nil, query: "",
            sort: .standard, archive: false, expanded: [parent.id], fixed: [], deferralRevision: 0)
        let planner = ProjectCanvasPlanner()
        let result = await planner.prepare(request, projects: [project], tasks: [parent, child],
            orderedIDs: rows.map(\.id), lookup: TaskSessionLookup(sessions: rows), previous: .init(), deferred: [:])
        let canvas = try #require(result)
        #expect(!canvas.usedMainThread)
        #expect(canvas.chats.flatMap(\.rows).map(\.id) == [chat.id])
        #expect(canvas.runningDiscussions == [project.id])
        #expect(canvas.discussionIDs[project.id] == talk.id)
        #expect(canvas.hierarchy[project.id]?.rowsByRoot[parent.id]?.map(\.id) == [parent.id, child.id])
        #expect(canvas.attentionCount == 1)
        let deferred = [parent.id: ConsoleAttentionPolicy.receipt(parent, session: nil)]
        let updated = await planner.prepare(request, projects: [project], tasks: [parent, child],
            orderedIDs: rows.map(\.id), lookup: TaskSessionLookup(sessions: rows), previous: canvas, deferred: deferred)
        #expect(updated?.members[project.id] == [child.id])
        #expect(updated?.attentionCount == 0)
        #expect(updated?.hierarchy[project.id]?.roots == [parent.id])
    }

    @Test func scheduleCountChangesStayOnTheOwningSessionWithoutRegrouping() throws {
        let store = SessionIndexStore()
        let first = makeSession(id: "one", sessionKind: .assistantChat)
        let second = makeSession(id: "two", sessionKind: .projectChat)
        store.replaceAll(with: [first, second])
        let grouping = store.groupingRevision
        var json = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(first)) as? [String: Any])
        for count in [1, 3, 0] {
            json["activeScheduledTaskCount"] = count
            let row = try JSONDecoder().decode(TaskSession.self, from: JSONSerialization.data(withJSONObject: json))
            store.replaceAll(with: [row, second])
            #expect(store.row(id: first.id)?.session.activeScheduledTaskCount == count)
            #expect(store.row(id: second.id)?.session.activeScheduledTaskCount == 0)
            #expect(store.groupingRevision == grouping)
        }
        json.removeValue(forKey: "activeScheduledTaskCount")
        let legacy = try JSONDecoder().decode(TaskSession.self, from: JSONSerialization.data(withJSONObject: json))
        #expect(legacy.activeScheduledTaskCount == 0)
    }

    @Test func workTitleFollowsControlPlaneSnapshotAndSessionOnlyChanges() async throws {
        let decoder = StateStreamDecoder()
        let state = AppStateStore()
        let backend = BackendClient(appState: state)
        defer { withExtendedLifetime(backend) {} }
        let index = backend.sessionIndexStore
        // The Session projection carries both identities. presentTaskAcceptance
        // carries the current row ID and a potentially older execution status.
        let task = """
        {"id":"task:a","projectId":"work:a","title":"Task","lifecycleState":"in_progress",
         "currentSessionId":"session:a","executionStatus":"idle","resourceVersion":1,"revision":1,
         "createdAt":"now","updatedAt":"now"}
        """
        func row(_ status: String) -> String {
            """
            {"id":"session:a","logicalSessionId":"logical:owner","title":"Run","agent":"Agent","progress":1,
             "summary":"","accent":"cyan","sessionKind":"worker","projectId":"work:a","workerSessionId":"task:a",
             "status":"complete","executionStatus":"\(status)","updatedAt":"now"}
            """
        }
        let empty = #""projects":[],"agents":[],"skills":[],"repositories":[],"integrationRuns":[]"#
        let snapshot = try await decoder.decodeSnapshot(Data("""
        {"revision":1,"state":{"sessions":[\(row("running"))],"workerSessions":[\(task)],\(empty)}}
        """.utf8))
        // BackendClient receives session commits on DispatchQueue.main.
        func afterCommit() async {
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                DispatchQueue.main.async { continuation.resume() }
            }
        }
        #expect(state.apply(snapshot: snapshot) == .applied)
        await index.updateProjectTasks(state.tasks)
        await afterCommit()
        let current = try #require(state.tasks.first)
        #expect(current.logicalSessionId == nil)
        #expect(index.taskSessionLookup.currentSession(for: current) == nil)
        #expect(index.processingProjectIDs == ["work:a"])
        let original = try #require(index.row(id: "session:a"))
        let grouping = index.groupingRevision
        let tasksCommit = state.commitToken.tasks
        for (step, status) in ["completed", "running", "failed", "running", "cancelled", "running"].enumerated() {
            let json = """
            {"snapshotRequired":false,"baseRevision":\(step + 1),"revision":\(step + 2),
             "upserts":{"sessions":[\(row(status))],"workerSessions":[],\(empty)},
             "deletes":{"sessions":[],"workerSessions":[],\(empty)}}
            """
            guard case .changes(let delta) = try await decoder.decodeFrame(name: "state-change-set", data: json)
            else { Issue.record("Missing state change"); return }
            #expect(state.apply(changeSet: delta) == .applied)
            await afterCommit()
            #expect(state.commitToken.tasks == tasksCommit)
            let expected: Set<String> = status == "running" ? ["work:a"] : []
            #expect(index.processingProjectIDs == expected)
            #expect(index.row(id: original.id) === original)
            #expect(index.groupingRevision == grouping)
        }
        await index.updateProjectTasks(state.tasks) // Work re-entry
        #expect(index.processingProjectIDs == ["work:a"])
        index.replaceAll(with: [])
        #expect(index.processingProjectIDs.isEmpty)
    }

    @Test func projectFocusExcludesOtherProjectsAndInactiveTasks() async {
        var tasks = ["first", "second", "third", "fourth", "done", "hidden", "other"].map {
            makeCorptieTask(id: $0, lifecycleState: "in_progress")
        }
        for index in tasks.indices { tasks[index].updatedAt = "2026-12-1\(index)" }
        tasks[4].lifecycleState = "done"
        tasks[5].archived = true
        tasks[6].projectId = "project:2"
        let entries = await SessionDetailPanel.projectFocus(tasks, projectID: "project:1")
        #expect(entries.map(\.id) == ["fourth", "third", "second"])
        let empty = await SessionDetailPanel.projectFocus(tasks, projectID: "no-matches")
        #expect(empty.isEmpty)
    }

    @Test func workTitlePublishesOnlyChangesToProcessingProjects() async {
        let index = SessionIndexStore()
        var tasks = ["a", "b", "c"].map { makeCorptieTask(id: $0, lifecycleState: "in_progress") }
        tasks[0].logicalSessionId = nil
        tasks[0].currentSessionId = "row:a"
        tasks[2].projectId = "project:2"
        var rows = tasks.map { task in
            makeSession(id: "row:" + task.id, sessionKind: .worker, workerSessionId: task.id,
                        projectId: task.projectId, status: .running)
        }
        rows[0].logicalSessionId = nil // older inventories have no ownership fields
        index.replaceAll(with: rows)
        var publications: [Set<String>] = []
        let subscription = index.$processingProjectIDs.dropFirst().sink { publications.append($0) }
        defer { subscription.cancel() }
        await index.updateProjectTasks(tasks)
        #expect(index.processingProjectIDs == ["project:1", "project:2"])
        rows[0].executionStatus = "completed"
        index.replaceAll(with: rows)
        #expect(publications.count == 1)
        rows[1].executionStatus = "blocked"
        index.replaceAll(with: rows)
        #expect(index.processingProjectIDs == ["project:2"])
        rows[2].executionStatus = "cancelled"
        index.replaceAll(with: rows)
        #expect(index.processingProjectIDs.isEmpty)
        #expect(publications.count == 3)
    }

    @Test func runningChildrenCountTracksExecutionIndependentlyOfParentAndDisclosure() {
        let store = SessionIndexStore()
        var parent = makeSession(id: "parent")
        var first = makeSession(id: "child-one", status: .running)
        var second = makeSession(id: "child-two", status: .running)
        first.parentLogicalSessionId = "logical:parent"
        second.parentLogicalSessionId = "logical:parent"
        store.replaceAll(with: [parent, first, second])
        #expect(store.runningChildrenByParent == ["logical:parent": 2])
        #expect(store.runningChildCount(parentID: "logical:parent", hierarchyCount: 0) == 2)
        #expect(store.runningChildCount(parentID: "logical:parent", hierarchyCount: 3) == 3)
        parent.executionStatus = "running"
        first.executionStatus = "blocked"
        store.replaceAll(with: [parent, first, second])
        #expect(store.runningChildrenByParent == ["logical:parent": 1])
        store.replaceAll(with: [parent, first])
        #expect(store.runningChildrenByParent.isEmpty)
        #expect(store.runningChildCount(parentID: "logical:parent", hierarchyCount: 0) == 0)
    }

    @Test func sessionParentChangeMovesRunningCountWithoutTaskInventory() {
        let store = SessionIndexStore()
        var parent = makeSession(id: "parent-row")
        parent.logicalSessionId = "logical:parent"
        var child = makeSession(id: "child-row", status: .running)
        child.parentLogicalSessionId = "logical:parent"
        store.replaceAll(with: [parent, child])
        #expect(store.taskSessionLookup.activeSession(logicalID: "logical:parent")?.id == parent.id)
        #expect(store.runningChildrenByParent == ["logical:parent": 1])
        child.parentLogicalSessionId = "logical:other"
        store.replaceAll(with: [parent, child])
        #expect(store.runningChildrenByParent == ["logical:other": 1])
        child.parentLogicalSessionId = nil
        store.replaceAll(with: [parent, child])
        #expect(store.runningChildrenByParent.isEmpty)
    }

    @Test func taskRestartNeverFallsBackToAnUnrelatedOrHistoricalSession() {
        var task = makeCorptieTask(id: "task:restart", lifecycleState: "in_progress")
        task.currentSessionId = "current"
        task.logicalSessionId = nil
        let history = makeSession(id: "history", sessionKind: .worker, workerSessionId: task.id, archived: true)
        var fallback = makeSession(id: "fallback", sessionKind: .worker, workerSessionId: task.id,
                                   projectId: task.projectId, status: .running)
        fallback.logicalSessionId = "logical:older"
        var current = makeSession(id: "current", sessionKind: .worker, workerSessionId: task.id,
                                  projectId: task.projectId, status: .running)
        var lookup = TaskSessionLookup(sessions: [history, fallback])
        #expect(lookup.session(for: task) == nil)
        #expect(lookup.activity(for: task) == .noSession)
        #expect(lookup.currentSession(for: task) == nil)
        lookup = TaskSessionLookup(sessions: [history, fallback, current])
        #expect(lookup.activity(for: task) == .processing)
        #expect(lookup.currentSession(for: task) == nil)
        task.logicalSessionId = current.logicalSessionId
        #expect(lookup.currentSession(for: task)?.id == "current")
        current = makeSession(id: "current", sessionKind: .worker, workerSessionId: task.id, archived: true)
        lookup = TaskSessionLookup(sessions: [history, fallback, current])
        #expect(lookup.currentSession(for: task) == nil)
        current = makeSession(id: "current", sessionKind: .worker, workerSessionId: "task:other")
        lookup = TaskSessionLookup(sessions: [history, fallback, current])
        #expect(lookup.currentSession(for: task) == nil)
        task.currentSessionId = nil
        #expect(lookup.currentSession(for: task) == nil)
    }

    @Test func assistantProcessingSummaryTracksMultipleSessionsAndMembershipChanges() {
        let store = SessionIndexStore()
        var first = makeSession(id: "first", sessionKind: .assistantChat, status: .running)
        var second = makeSession(id: "second", sessionKind: .assistantChat, status: .running)
        let worker = makeSession(id: "worker", sessionKind: .worker, status: .running)
        store.replaceAll(with: [first, second, worker])
        #expect(store.hasProcessingAssistantSessions)
        first.executionStatus = "completed"
        store.replaceAll(with: [first, second, worker])
        #expect(store.hasProcessingAssistantSessions)
        second = makeSession(id: "second", sessionKind: .assistantChat, status: .running, archived: true)
        store.replaceAll(with: [first, second, worker])
        #expect(!store.hasProcessingAssistantSessions)
        second = makeSession(id: "second", sessionKind: .assistantChat, status: .running)
        store.replaceAll(with: [first, second, worker])
        #expect(store.hasProcessingAssistantSessions)
        second.sessionKind = .projectChat
        second.projectId = "project:other"
        store.replaceAll(with: [first, second, worker])
        #expect(!store.hasProcessingAssistantSessions)
        first.executionStatus = "running"
        store.replaceAll(with: [first, second, worker])
        #expect(store.hasProcessingAssistantSessions)
        store.replaceAll(with: [second, worker])
        #expect(!store.hasProcessingAssistantSessions)
        store.replaceAll(with: [])
        #expect(!store.hasProcessingAssistantSessions)
    }

    @Test func outlineSummariesAndLookupsStayEquivalentAcrossContentStatusAndMembershipPatches() async {
        let store = SessionIndexStore()
        var task = makeCorptieTask(id: "task:one", lifecycleState: "in_progress")
        task.currentSessionId = "worker"
        task.executionStatus = "idle"
        await store.updateProjectTasks([task])
        var sessions = [
            makeSession(id: "worker", sessionKind: .worker, workerSessionId: task.id, projectId: task.projectId,
                status: .running, lastAgentMessageSequence: 4, lastReadMessageSequence: 1),
            makeSession(id: "chat", sessionKind: .projectChat, projectId: task.projectId),
            makeSession(id: "archive", sessionKind: .worker, workerSessionId: task.id, projectId: task.projectId, archived: true),
            makeSession(id: "assistant", sessionKind: .assistantChat, lastAgentMessageSequence: 7, lastReadMessageSequence: 1)
        ]
        func apply() {
            store.replaceAll(with: sessions)
            #expect(store.projectUnreadSummary == ProjectRailUnreadSummary(sessions: sessions))
            #expect(store.processingProjectIDs == ConsoleProjectActivityPolicy.processingProjectIDs(tasks: [task], sessions: sessions))
            #expect(store.taskSessionLookup.projectChat(for: task.projectId)?.id == sessions.first {
                $0.resolvedSessionKind == .projectChat && $0.projectId == task.projectId && $0.archived != true
            }?.id)
            #expect(store.taskSessionLookup.session(for: task)?.id == TaskSessionLookup(sessions: sessions).session(for: task)?.id)
        }
        apply()
        let activityRevision = store.outlineActivityRevision
        for index in 0..<20 {
            sessions[0] = makeSession(id: "worker", summary: "Streaming summary \(index)", sessionKind: .worker,
                workerSessionId: task.id, projectId: task.projectId, status: .running,
                lastAgentMessageSequence: 4, lastReadMessageSequence: 1)
            apply()
            #expect(store.taskSessionLookup.session(for: task)?.summary == sessions[0].summary)
        }
        #expect(store.outlineActivityRevision == activityRevision)
        sessions[0].executionStatus = "completed"
        apply()
        sessions[0].lastReadMessageSequence = 4
        apply()
        sessions[1].projectId = "project:other"
        apply()
        #expect(store.taskSessionLookup.projectChat(for: "project:other")?.id == "chat")
        sessions[1] = makeSession(id: "chat", sessionKind: .projectChat, projectId: "project:other", archived: true)
        apply()
        #expect(store.taskSessionLookup.projectChat(for: "project:other") == nil)
        sessions.removeFirst()
        apply()
        sessions = []
        apply()
        #expect(store.projectUnreadSummary.projectIDs.isEmpty)
    }

    @Test func authoritativeExecutionCompletionInvalidatesOnlyTheChangedStatusRow() {
        let previous = makeSession(id: "status", status: .running)
        var completed = previous
        completed.executionStatus = "completed"

        let patch = SessionCollectionDiffer.patch(from: [previous], to: [completed], revision: 1)

        #expect(patch.updated.count == 1)
        #expect(patch.updated.first?.changedFields == [.status])
    }

    @Test
    func contentUpdatePreservesStableRowAndDoesNotPublishStructure() {
        let original = makeSession(id: "one", summary: "Before")
        let updated = makeSession(id: "one", summary: "After")
        let patch = SessionCollectionDiffer.patch(from: [original], to: [updated], revision: 1)
        let store = SessionIndexStore()
        store.apply(
            SessionCollectionDiffer.patch(from: [], to: [original], revision: 0),
            authoritativeSessions: [original]
        )
        let row = store.row(id: "one")
        let orderedIDs = store.orderedIDs

        store.apply(patch, authoritativeSessions: [updated])

        #expect(store.row(id: "one") === row)
        #expect(store.orderedIDs == orderedIDs)
        #expect(row?.session.summary == "After")
        #expect(row?.changedFields == [.summary])
    }

    @Test
    func independentlyReplacedArchiveIndexNeverMutatesTheActiveIndex() {
        let active = SessionIndexStore()
        let archive = SessionIndexStore()
        let activeSession = makeSession(id: "active", sessionKind: .worker)
        let archivedSession = makeSession(id: "archived", sessionKind: .worker, archived: true)

        active.replaceAll(with: [activeSession])
        archive.replaceAll(with: [archivedSession])

        #expect(active.sessions.map(\.id) == ["active"])
        #expect(archive.sessions.map(\.id) == ["archived"])
        archive.replaceAll(with: [])
        #expect(active.sessions.map(\.id) == ["active"])
        #expect(archive.sessions.isEmpty)
    }

    @Test
    func terminalStatusChangeUpdatesOnlyTheStableSessionRow() {
        let running = makeSession(id: "one", status: .running)
        let completed = makeSession(id: "one", status: .complete)
        let store = SessionIndexStore()
        store.apply(
            SessionCollectionDiffer.patch(from: [], to: [running], revision: 1),
            authoritativeSessions: [running]
        )
        let row = store.row(id: running.id)

        store.apply(
            SessionCollectionDiffer.patch(from: [running], to: [completed], revision: 2),
            authoritativeSessions: [completed]
        )

        #expect(store.row(id: running.id) === row)
        #expect(row?.session.status == .complete)
        #expect(row?.changedFields == [.status])
        #expect(store.orderedIDs == [running.id])
    }

    @Test
    func authoritativeStatusAdvanceDuringDragUpdatesTheRowWithoutStealingLocalOrder() {
        let first = makeSession(id: "first", status: .running)
        let second = makeSession(id: "second", status: .running)
        let store = SessionIndexStore()
        store.replaceAll(with: [first, second])
        let stableFirstRow = store.row(id: first.id)

        store.beginReorder()
        store.move(second.id, before: first.id)
        var completedFirst = first
        completedFirst.executionStatus = "completed"
        store.apply(
            SessionCollectionDiffer.patch(
                from: [first, second],
                to: [completedFirst, second],
                revision: 2
            ),
            authoritativeSessions: [completedFirst, second]
        )

        #expect(store.orderedIDs == [second.id, first.id])
        #expect(store.row(id: first.id) === stableFirstRow)
        #expect(store.row(id: first.id)?.session.executionTaskStatus == .complete)
        #expect(store.row(id: first.id)?.changedFields == [.status])
    }

    @Test
    func completedDragReconcilesToTheServerOrderAndPreservesStableRows() {
        let first = makeSession(id: "first")
        let second = makeSession(id: "second")
        let third = makeSession(id: "third")
        let store = SessionIndexStore()
        store.replaceAll(with: [first, second, third])
        let stableRows = Dictionary(uniqueKeysWithValues: store.rows.map { ($0.id, $0) })

        store.beginReorder()
        store.move(third.id, before: first.id)
        store.endReorder(authoritativeSessions: [second, third, first])

        #expect(store.orderedIDs == [second.id, third.id, first.id])
        #expect(store.row(id: first.id) === stableRows[first.id])
        #expect(store.row(id: second.id) === stableRows[second.id])
        #expect(store.row(id: third.id) === stableRows[third.id])
    }

    @Test
    func structuralPatchDescribesInsertRemoveAndMove() {
        let one = makeSession(id: "one")
        let two = makeSession(id: "two")
        let three = makeSession(id: "three")

        let patch = SessionCollectionDiffer.patch(
            from: [one, two],
            to: [two, three],
            revision: 8
        )

        #expect(patch.removedIDs == ["one"])
        #expect(patch.inserted.map(\.session.id) == ["three"])
        #expect(patch.moved.contains { $0.sessionID == "two" && $0.fromIndex == 1 && $0.toIndex == 0 })
        #expect(patch.orderedIDs == ["two", "three"])
        #expect(patch.hasStructuralChanges)
    }

    @Test func singleContentChangeAndReorderPreserveTheCompletePatch() {
        let rows = (0..<512).map { makeSession(id: "s-\($0)", summary: "before") }
        var next = rows
        next[318] = makeSession(id: "s-318", summary: "after")
        let delta = SessionCollectionDiffer.patch(from: rows, to: next, revision: 21)
        #expect(!delta.hasStructuralChanges)
        #expect(delta.orderedIDs == rows.map(\.id))
        #expect(delta.updated.map(\.sessionID) == ["s-318"])
        #expect(delta.updated.first?.changedFields.contains(.summary) == true)

        next.swapAt(0, 318)
        let moved = SessionCollectionDiffer.patch(from: rows, to: next, revision: 22)
        #expect(moved.removedIDs.isEmpty && moved.inserted.isEmpty)
        #expect(moved.updated == delta.updated)
        #expect(moved.moved.map(\.sessionID) == ["s-318", "s-0"])
        #expect(moved.orderedIDs == next.map(\.id))
    }

    @Test
    func processorDecodesAndDiffsOffTheMainActor() async throws {
        let current = makeSession(id: "one", summary: "Before")
        let data = Data(
            """
            {"sessions":[{"id":"one","title":"one","agent":"Codex","status":"complete","progress":1,"summary":"After","updatedAt":"2026-08-12T00:00:00Z","accent":"cyan"}]}
            """.utf8
        )
        let result = try await SessionPayloadProcessor().processSnapshot(data: data, current: [current])

        #expect(result.sessions.first?.summary == "After")
        #expect(result.patch.updated.first?.changedFields.contains(SessionChangedFields.summary) == true)
    }

    @Test
    func processorPreservesCorptieTaskBindingMetadata() async throws {
        let current = makeSession(id: "one")
        let data = Data(
            """
            {"sessions":[{"id":"one","title":"one","agent":"Codex","projectId":"project:1","workerSessionId":"task:1","status":"complete","progress":1,"summary":"Summary","updatedAt":"2026-08-12T00:00:00Z","accent":"cyan"}]}
            """.utf8
        )

        let result = try await SessionPayloadProcessor().processSnapshot(data: data, current: [current])

        #expect(result.sessions.first?.projectId == "project:1")
        #expect(result.sessions.first?.workerSessionId == "task:1")
        #expect(result.patch.updated.first?.changedFields.contains(.metadata) == true)
    }

    @Test
    func explicitConflictRouteHydratesOnlyItsWorkerWithoutReadingAWorkspaceSnapshot() async throws {
        let target = "session:conflict"
        var session = makeSession(id: target, sessionKind: .worker, workerSessionId: target, projectId: "project:1")
        session.logicalSessionId = target
        session.sessionPurpose = .temporaryProcessing
        session.processingSource = "worktree_management"
        let body = try JSONEncoder().encode(["sessions": [session]])
        let url = try #require(URL(string: "http://127.0.0.1:54321"))
        let transport = BackendTransport(endpoint: try BackendEndpoint(url), data: { request in
            let lookup = try #require(request.url)
            #expect(lookup.path == "/sessions")
            let params = URLComponents(url: lookup, resolvingAgainstBaseURL: false)?.queryItems ?? []
            #expect(params.contains(URLQueryItem(name: "sessionId", value: target)))
            #expect(params.contains(URLQueryItem(name: "archived", value: "false")))
            #expect(params.contains(URLQueryItem(name: "limit", value: "1")))
            return (body, HTTPURLResponse(url: lookup, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }, bytes: { _ in throw URLError(.unsupportedURL) })
        let store = AppStateStore()
        let controller = AppStateSyncController(store: store, baseURL: url, transport: transport, artifactsChanged: {})
        let wrong = await controller.hydrateSession(target, workerSessionID: "session:other")
        #expect(wrong == nil)
        #expect(store.sessions.isEmpty)
        let result = await controller.hydrateSession(target, workerSessionID: target)
        #expect(result?.id == target)
        #expect(store.session(target)?.isVisibleInSessionList == true)
        #expect(sessionMatchingPendingSelection(target, in: store.activeSessions)?.id == target)
        let wrongCached = await controller.hydrateSession(target, workerSessionID: "session:other")
        #expect(wrongCached == nil)
    }

    @Test
    func conflictWorkersShareVisibilityAcrossOutlineAndCards() async throws {
        let project = makeProject(id: "project:1", name: "Work")
        var conflict = makeCorptieTask(id: "session:opaque", lifecycleState: "in_progress")
        conflict.sessionPurpose = .temporaryProcessing
        conflict.processingSource = "worktree_management"
        conflict.logicalSessionId = conflict.id
        var internalTask = makeCorptieTask(id: "internal", lifecycleState: "in_progress")
        internalTask.sessionPurpose = .temporaryProcessing
        var shadow = makeCorptieTask(id: "shadow", lifecycleState: "in_progress")
        shadow.sessionPurpose = .coordinationShadow
        let tasks = [conflict, internalTask, shadow]
        var session = makeSession(id: "runtime", sessionKind: .worker, workerSessionId: conflict.id,
                                  projectId: project.id, status: .running)
        session.logicalSessionId = conflict.id
        session.sessionPurpose = .temporaryProcessing
        session.processingSource = conflict.processingSource
        #expect(sessionMatchingPendingSelection(conflict.id, in: [session])?.id == session.id)
        let key = ConsoleOutlineProjectionKey(entityRevision: 1, sessionRevision: 1, search: "", sort: .standard)
        let outline = ConsoleOutlineSnapshot(key: key, tasks: tasks, projects: [project], sessions: [session], archivedSessions: [])
        #expect(outline.tasks.map(\.id) == [conflict.id])
        let request = ProjectCanvasRequest(entities: 1, devices: 0, sessions: 1, selectedWorkerSessionID: conflict.id,
            query: "", sort: .standard, archive: false, expanded: [], fixed: Set(tasks.map(\.id)), deferralRevision: 0)
        let cards = await ProjectCanvasPlanner().prepare(request, projects: [project], tasks: tasks,
            orderedIDs: [session.id], lookup: TaskSessionLookup(sessions: [session]), previous: .init(), deferred: [:])
        #expect(cards?.members[project.id] == [conflict.id])
    }

    @Test
    func pendingSelectionMatchesWhenTheSessionSnapshotArrivesFirst() {
        let session = makeSession(id: "codex:new-session")

        #expect(sessionMatchingPendingSelection("codex:new-session", in: [session])?.id == session.id)
        #expect(sessionMatchingPendingSelection("codex:missing", in: [session]) == nil)
        #expect(sessionMatchingPendingSelection(nil, in: [session]) == nil)
    }

    @Test
    func taskNavigationResolvesEveryDeclaredSessionRouteIdentifier() {
        let routed = makeSession(
            id: "openclacky:legacy-session",
            external: ExternalSession(
                provider: "codex-app-server",
                threadId: "provider-thread-after-switch",
                sessionId: "provider-thread-after-switch",
                agentSessionId: nil,
                connectionStatus: "connected",
                currentModel: nil,
                currentReasoningLevel: nil,
                cwd: nil,
                sandbox: nil,
                approvalPolicy: nil,
                source: "corptie",
                logicalSessionId: "logical:stable-session",
                workspace: nil,
                routingVersion: 3,
                providerSwitchInFlight: nil,
                providerTransition: nil
            )
        )

        #expect(sessionMatchingPendingSelection("openclacky:legacy-session", in: [routed])?.id == routed.id)
        #expect(sessionMatchingPendingSelection(" logical:stable-session ", in: [routed])?.id == routed.id)
        #expect(sessionMatchingPendingSelection("provider-thread-after-switch", in: [routed])?.id == routed.id)
    }

    @Test
    func canonicalSessionIdWinsOverAnotherSessionsRouteAlias() {
        let canonical = makeSession(id: "session:target")
        let aliasCollision = makeSession(
            id: "session:other",
            external: ExternalSession(
                provider: "test-provider",
                threadId: "session:target",
                sessionId: nil,
                agentSessionId: nil,
                connectionStatus: nil,
                currentModel: nil,
                currentReasoningLevel: nil,
                cwd: nil,
                sandbox: nil,
                approvalPolicy: nil,
                source: nil,
                logicalSessionId: nil,
                workspace: nil,
                routingVersion: nil,
                providerSwitchInFlight: nil,
                providerTransition: nil
            )
        )

        #expect(sessionMatchingPendingSelection("session:target", in: [aliasCollision, canonical])?.id == canonical.id)
        #expect(sessionMatchingPendingSelection("provider:missing", in: [aliasCollision, canonical]) == nil)
    }

    @Test
    func sessionDetailResolvesTheBoundAgentInsteadOfTheProviderLabel() {
        let session = makeSession(id: "codex:thread", roleId: "research-agent")
        let agent = Role(
            roleId: "research-agent",
            name: "研究员",
            description: "",
            status: "active",
            systemPrompt: "",
            capabilities: [],
            workDir: nil,
            avatarPath: nil,
            skillIds: nil,
            currentSessionId: session.id,
            createdAt: "2026-08-12T00:00:00Z",
            updatedAt: "2026-08-12T00:00:00Z"
        )

        #expect(sessionAgentDisplayName(session: session, roles: [agent]) == "研究员")
        #expect(sessionAgentDisplayName(session: session, roles: []) == "research-agent")
        #expect(sessionAgentDisplayName(session: makeSession(id: "unbound"), roles: [agent]) == "未挂载")
    }

    @Test
    func conflictProcessingSessionAppearsInProjectList() {
        var conflict = makeSession(id: "conflict", sessionKind: .worker, workerSessionId: "task:integration_conflicts:job",
                                   projectId: "project:1")
        conflict.sessionPurpose = .temporaryProcessing
        var other = makeSession(id: "other", sessionKind: .worker, workerSessionId: "task:other", projectId: "project:1")
        other.sessionPurpose = .temporaryProcessing
        #expect(conflict.isVisibleInSessionList)
        #expect(!other.isVisibleInSessionList)
    }

    @Test
    func assistantChatGroupingDoesNotDependOnAgentCache() {
        let assistant = SessionRowModel(session: makeSession(
            id: "assistant-chat",
            roleId: "assistant",
            sessionKind: .assistantChat
        ))
        let worker = SessionRowModel(session: makeSession(
            id: "worker",
            roleId: "contributor",
            sessionKind: .worker,
            workerSessionId: "task:1"
        ))
        let legacy = SessionRowModel(session: makeSession(id: "legacy", roleId: "unknown"))

        let groups = makeSessionGroups(
            rows: [worker, legacy, assistant],
            roles: [],
            tasks: [],
            projects: [],
            category: .assistant
        )

        #expect(groups.map(\.key) == [BotChatKey(roleID: "assistant").outlineID])
        #expect(groups[0].rows.map(\.id) == ["assistant-chat"])
        #expect(!groups.flatMap(\.rows).contains(where: { $0.id == legacy.id }))
        #expect(!groups.flatMap(\.rows).contains(where: { $0.id == worker.id }))
    }

    @Test
    func projectChatIsGroupedSeparatelyFromAssistantAndWorkerSessions() {
        let project = SessionRowModel(session: makeSession(
            id: "project-chat",
            roleId: "assistant",
            sessionKind: .projectChat,
            projectId: "project:1"
        ))
        let assistant = SessionRowModel(session: makeSession(
            id: "assistant-chat",
            roleId: "assistant",
            sessionKind: .assistantChat
        ))
        let groups = makeSessionGroups(
            rows: [project, assistant],
            roles: [],
            tasks: [],
            projects: [makeProject(id: "project:1", name: "Sessions UI")],
            category: .project
        )

        #expect(groups.map(\.key) == ["project:project:1"])
        #expect(groups.map(\.title) == ["Sessions UI"])
        #expect(groups[0].rows.map(\.id) == ["project-chat"])
    }

    @Test
    func activeWorkerSessionsExcludeBackendResolvedCompletedCorptieTasksAndGroupByProject() {
        let active = SessionRowModel(session: makeSession(
            id: "active-worker",
            sessionKind: .worker,
            workerSessionId: "task:active"
        ))
        let completed = SessionRowModel(session: makeSession(
            id: "completed-worker",
            sessionKind: .worker,
            workerSessionId: "task:completed",
            archived: true
        ))
        let orphaned = SessionRowModel(session: makeSession(
            id: "orphaned-worker",
            sessionKind: .worker,
            workerSessionId: "task:missing"
        ))

        let groups = makeSessionGroups(
            rows: [active, completed, orphaned],
            roles: [],
            tasks: [
                makeCorptieTask(id: "task:active", lifecycleState: "in_progress"),
                makeCorptieTask(id: "task:completed", lifecycleState: "done")
            ],
            projects: [makeProject(id: "project:1", name: "Sessions UI")],
            category: .worker
        )

        #expect(groups.map(\.key) == ["worker-project:project:1", "worker-project:__no_project__"])
        #expect(groups.map(\.title) == ["Sessions UI", L10n("No Project")])
        #expect(groups[0].rows.map(\.id) == ["active-worker"])
        #expect(groups[1].rows.map(\.id) == ["orphaned-worker"])
    }

    @Test
    func ungroupedWorkerSessionsAppearOnceWithoutAnProjectHeader() {
        let first = SessionRowModel(session: makeSession(
            id: "first-worker",
            sessionKind: .worker,
            workerSessionId: "task:first"
        ))
        let second = SessionRowModel(session: makeSession(
            id: "second-worker",
            sessionKind: .worker,
            workerSessionId: "task:second"
        ))

        let groups = makeSessionGroups(
            rows: [first, second],
            roles: [],
            tasks: [
                makeCorptieTask(id: "task:first", lifecycleState: "in_progress"),
                makeCorptieTask(id: "task:second", lifecycleState: "todo")
            ],
            projects: [makeProject(id: "project:1", name: "Sessions UI")],
            category: .worker,
            workerGroupingMode: .none
        )

        #expect(groups.count == 1)
        #expect(groups[0].key == "worker-ungrouped")
        #expect(groups[0].showsHeader == false)
        #expect(groups[0].rows.map(\.id) == ["first-worker", "second-worker"])
        #expect(groups[0].rowSubtitles == [
            "first-worker": "Sessions UI",
            "second-worker": "Sessions UI"
        ])
    }

    @Test
    func sessionGroupsSortByLastMessageInsteadOfMetadataUpdateTime() {
        let newestMessage = SessionRowModel(session: makeSession(
            id: "newest-message",
            sessionKind: .worker,
            workerSessionId: "task:newest",
            updatedAt: "2026-08-20T01:00:00Z",
            lastMessageAt: "2026-08-20T03:00:00Z"
        ))
        let newestMetadata = SessionRowModel(session: makeSession(
            id: "newest-metadata",
            sessionKind: .worker,
            workerSessionId: "task:metadata",
            updatedAt: "2026-08-20T04:00:00Z",
            lastMessageAt: "2026-08-20T02:00:00Z"
        ))

        let groups = makeSessionGroups(
            rows: [newestMetadata, newestMessage],
            roles: [],
            tasks: [
                makeCorptieTask(id: "task:newest", lifecycleState: "in_progress"),
                makeCorptieTask(id: "task:metadata", lifecycleState: "in_progress")
            ],
            projects: [makeProject(id: "project:1", name: "Sessions UI")],
            category: .worker,
            workerGroupingMode: .none
        )

        #expect(groups[0].rows.map(\.id) == ["newest-message", "newest-metadata"])
    }

    @Test
    func archivedWorkerSessionsUseTheSessionArchiveFlagRatherThanCorptieTaskStatus() {
        let active = SessionRowModel(session: makeSession(
            id: "active-worker",
            sessionKind: .worker,
            workerSessionId: "task:active"
        ))
        let completed = SessionRowModel(session: makeSession(
            id: "completed-worker",
            sessionKind: .worker,
            workerSessionId: "task:completed",
            archived: true
        ))

        let groups = makeSessionGroups(
            rows: [active, completed],
            roles: [],
            tasks: [
                makeCorptieTask(id: "task:active", lifecycleState: "in_progress"),
                makeCorptieTask(id: "task:completed", lifecycleState: "done")
            ],
            projects: [makeProject(id: "project:1", name: "Sessions UI")],
            category: .worker,
            workerScope: .archived
        )

        #expect(groups.map(\.title) == ["Sessions UI"])
        #expect(groups.flatMap(\.rows).map(\.id) == ["completed-worker"])
        #expect(groups.map(\.showsHeader) == [true])
    }

    @Test
    func onlyAssistantSessionsAllowManualArchiveOperations() {
        let assistant = makeSession(id: "assistant", sessionKind: .assistantChat)
        let project = makeSession(
            id: "project",
            sessionKind: .projectChat,
            projectId: "project:1"
        )
        let worker = makeSession(
            id: "worker",
            sessionKind: .worker,
            workerSessionId: "task:1"
        )

        #expect(assistant.allowsManualArchive)
        #expect(!project.allowsManualArchive)
        #expect(!worker.allowsManualArchive)
    }

    @Test
    func workerSelectionRespectsActiveAndArchiveScopes() {
        let active = SessionRowModel(session: makeSession(
            id: "active-worker",
            sessionKind: .worker,
            workerSessionId: "task:active"
        ))
        let completed = SessionRowModel(session: makeSession(
            id: "completed-worker",
            sessionKind: .worker,
            workerSessionId: "task:completed",
            archived: true
        ))
        #expect(resolvedSessionSelection(
            category: .worker,
            rows: [completed, active],
            selectedSessionId: "completed-worker",
            lastSelectedId: nil,
            workerScope: .active
        ) == "active-worker")
        #expect(resolvedSessionSelection(
            category: .worker,
            rows: [active, completed],
            selectedSessionId: "active-worker",
            lastSelectedId: nil,
            workerScope: .archived
        ) == "completed-worker")
    }

    @Test
    func sessionIsUnreadOnlyWhenAgentMessageCursorAdvancesPastReceipt() {
        #expect(isSessionUnread(makeSession(
            id: "unread",
            lastAgentMessageSequence: 8,
            lastReadMessageSequence: 5
        )))
        #expect(!isSessionUnread(makeSession(
            id: "read",
            lastAgentMessageSequence: 8,
            lastReadMessageSequence: 8
        )))
        #expect(!isSessionUnread(makeSession(id: "user-or-tool-only")))
        #expect(!isSessionUnread(makeSession(
            id: "running-with-agent-message",
            status: .running,
            lastAgentMessageSequence: 2,
            lastReadMessageSequence: 1
        )))
    }

    @Test
    func openingSessionAcknowledgesLatestAgentMessageWithoutTimelinePosition() {
        let unread = makeSession(
            id: "opened",
            lastAgentMessageSequence: 8,
            lastReadMessageSequence: 5
        )

        #expect(SessionReadAcknowledgementPolicy.sequenceForOpenedSession(
            unread,
            alreadySubmittedSequence: nil
        ) == 8)
        #expect(SessionReadAcknowledgementPolicy.sequenceForOpenedSession(
            unread,
            alreadySubmittedSequence: 8
        ) == nil)

        let read = makeSession(
            id: "already-read",
            lastAgentMessageSequence: 8,
            lastReadMessageSequence: 8
        )
        #expect(SessionReadAcknowledgementPolicy.sequenceForOpenedSession(
            read,
            alreadySubmittedSequence: nil
        ) == nil)
    }

    @Test
    func readReceiptCursorChangeInvalidatesUnreadGroupingWithoutReordering() {
        let unread = makeSession(
            id: "receipt",
            lastAgentMessageSequence: 3,
            lastReadMessageSequence: 1
        )
        let read = makeSession(
            id: "receipt",
            lastAgentMessageSequence: 3,
            lastReadMessageSequence: 3
        )
        let patch = SessionCollectionDiffer.patch(from: [unread], to: [read], revision: 9)

        #expect(patch.updated.first?.changedFields.contains(.metadata) == true)
        #expect(patch.updated.first?.changedFields.contains(.ordering) == false)
    }

    @Test
    func timelineRevisionWakesBackgroundSyncWithoutReorderingTheList() {
        let previous = makeSession(id: "timeline", timelineRevision: 7)
        let current = makeSession(id: "timeline", timelineRevision: 8)
        let patch = SessionCollectionDiffer.patch(from: [previous], to: [current], revision: 10)

        #expect(patch.updated.first?.changedFields == [.metadata])
        #expect(patch.moved.isEmpty)
    }

    @Test
    func streamingTimelineKeepsSidebarMountedUntilItsContentChanges() throws {
        let store = SessionIndexStore()
        var session = makeSession(id: "stream", title: "Chat", sessionKind: .assistantChat, status: .running, lastMessageAt: "2026-08-12T00:00:00Z")
        store.replaceAll(with: [session])
        let row = try #require(store.row(id: session.id))
        var publications = 0
        let observer = row.objectWillChange.sink { publications += 1 }
        defer { observer.cancel() }
        let content = store.contentRevision
        let grouping = store.groupingRevision
        let filter = store.filterRevision
        for revision in 1...20 {
            session.summary = "Chunk \(revision)"
            session.updatedAt = "2026-08-12T00:01:\(revision)Z"
            session.timelineRevision = (revision + 1) / 2
            store.replaceAll(with: [session])
        }
        #expect(store.filterRevision > filter)
        #expect(row.session.summary == "Chunk 20")
        #expect(row.session.timelineRevision == 10)
        #expect(publications == 0)
        #expect(store.groupingRevision == grouping)
        #expect(store.contentRevision == content)
        let renamed = makeSession(id: "stream", title: "Renamed", sessionKind: .assistantChat, timelineRevision: 21)
        store.replaceAll(with: [renamed])
        #expect(publications == 1)
        #expect(row.session.title == "Renamed")
        #expect(store.contentRevision == content + 1)
    }

    @Test
    func readReceiptResponseClearsUnreadImmediatelyWithoutClearingConcurrentMessages() {
        let unread = makeSession(
            id: "logical-session",
            lastAgentMessageSequence: 8,
            lastReadMessageSequence: 3
        )
        let untouched = makeSession(
            id: "other-session",
            lastAgentMessageSequence: 4,
            lastReadMessageSequence: 1
        )
        let receipt = SessionReadReceiptResponse(
            sessionId: "logical-session",
            legacySessionId: "provider-session",
            lastAgentMessageSequence: 8,
            lastReadMessageSequence: 8
        )

        let store = AppStateStore()
        _ = store.apply(snapshot: .init(
            revision: 1,
            state: emptyControlPlaneState(sessions: [unread, untouched])
        ))
        store.acceptReadReceipt(receipt, requestedSessionID: "logical-session")
        let updated = store.session("logical-session")

        #expect(updated?.lastAgentMessageSequence == 8)
        #expect(updated?.lastReadMessageSequence == 8)
        #expect(updated.map(isSessionUnread) == false)
        #expect(store.session("other-session") == untouched)

        let concurrent = makeSession(
            id: "logical-session",
            lastAgentMessageSequence: 9,
            lastReadMessageSequence: 3
        )
        let concurrentStore = AppStateStore()
        _ = concurrentStore.apply(snapshot: .init(
            revision: 1,
            state: emptyControlPlaneState(sessions: [concurrent])
        ))
        concurrentStore.acceptReadReceipt(receipt, requestedSessionID: "logical-session")
        #expect(concurrentStore.sessions[0].lastAgentMessageSequence == 9)
        #expect(concurrentStore.sessions[0].lastReadMessageSequence == 8)
        #expect(isSessionUnread(concurrentStore.sessions[0]))
    }

    @Test
    func notificationScopeExcludesArchivedSessions() {
        let snapshots = SessionNotificationScope.activeSnapshots(from: [
            makeSession(id: "active", lastAgentMessageSequence: 2),
            makeSession(id: "archived", lastAgentMessageSequence: 3, archived: true),
            makeSession(
                id: "completed-task",
                sessionKind: .worker,
                workerSessionId: "task:done",
                lastAgentMessageSequence: 4
            )
        ])

        #expect(snapshots.map(\.id) == ["active", "completed-task"])
        #expect(snapshots.first?.needsUserAttention == true)
    }

    @Test
    func unreadTabCountsUseSessionCategoryAndExcludeArchivedProjectSessions() {
        let activeWorker = makeSession(
            id: "active-worker",
            sessionKind: .worker,
            workerSessionId: "task:active",
            lastAgentMessageSequence: 1
        )
        let archivedWorker = makeSession(
            id: "archived-worker",
            sessionKind: .worker,
            workerSessionId: "task:done",
            lastAgentMessageSequence: 1,
            archived: true
        )
        let project = makeSession(
            id: "project",
            sessionKind: .projectChat,
            projectId: "project:1",
            lastAgentMessageSequence: 1
        )
        let assistant = makeSession(
            id: "assistant",
            sessionKind: .assistantChat,
            status: .running
        )
        let sessions = [activeWorker, archivedWorker, project, assistant]
        #expect(countUnreadSessions(
            in: sessions,
            category: .worker
        ) == 1)
        #expect(countUnreadSessions(
            in: sessions,
            category: .project
        ) == 1)
        #expect(countUnreadSessions(
            in: sessions,
            category: .assistant
        ) == 0)
    }

    @Test
    func sessionCategoriesClassifyValidProductSessions() {
        #expect(SessionCategory(session: makeSession(id: "worker", sessionKind: .worker)) == .worker)
        #expect(SessionCategory(session: makeSession(id: "project", sessionKind: .projectChat)) == .project)
        #expect(SessionCategory(session: makeSession(id: "assistant", sessionKind: .assistantChat)) == .assistant)
    }

    @Test
    func assistantListAndSelectionExcludeMissingOrLegacyClassifications() {
        let legacy = makeSession(id: "legacy")
        let assistant = makeSession(id: "assistant", sessionKind: .assistantChat)
        let rows = [SessionRowModel(session: legacy), SessionRowModel(session: assistant)]

        let groups = makeSessionGroups(
            rows: rows,
            roles: [],
            tasks: [],
            projects: [],
            category: .assistant
        )

        #expect(groups.flatMap(\.rows).map(\.id) == ["assistant"])
        #expect(resolvedSessionSelection(
            category: .assistant,
            rows: [SessionRowModel(session: legacy)],
            selectedSessionId: "legacy",
            lastSelectedId: "legacy"
        ) == nil)
        #expect(countUnreadSessions(
            in: [makeSession(id: "legacy-unread", lastAgentMessageSequence: 1)],
            category: .assistant
        ) == 0)
    }

    @Test
    func unknownAndEmptySessionKindsDecodeToHiddenLegacySentinel() throws {
        let decoder = JSONDecoder()
        let unknown = try decoder.decode(SessionKind.self, from: Data("\"unknown\"".utf8))
        let empty = try decoder.decode(SessionKind.self, from: Data("\"  \"".utf8))

        #expect(unknown == .legacy)
        #expect(empty == .legacy)
        #expect(makeSession(id: "missing").hasValidProductClassification == false)
    }

    @Test
    func sessionKindChangeInvalidatesGrouping() {
        let legacy = makeSession(id: "one")
        let assistant = makeSession(id: "one", roleId: "assistant", sessionKind: .assistantChat)
        let patch = SessionCollectionDiffer.patch(from: [legacy], to: [assistant], revision: 2)
        let store = SessionIndexStore()
        store.apply(
            SessionCollectionDiffer.patch(from: [], to: [legacy], revision: 1),
            authoritativeSessions: [legacy]
        )
        let previousGroupingRevision = store.groupingRevision

        store.apply(patch, authoritativeSessions: [assistant])

        #expect(patch.updated.first?.changedFields.contains(.metadata) == true)
        #expect(store.groupingRevision == previousGroupingRevision + 1)
    }

}

struct SessionCollectionWirePatchTests {
    @Test
    func appliesContentOnlyWirePatchWithoutChangingOrder() throws {
        let first = makeSession(id: "a", summary: "old")
        let second = makeSession(id: "b", summary: "stable")
        let changed = makeSession(id: "a", summary: "new")
        let patch = SessionCollectionPatchEnvelope(
            baseRevision: 3,
            revision: 4,
            orderedIds: nil,
            inserted: [],
            removedIds: [],
            updated: [.init(sessionId: "a", changedFields: ["summary"], session: changed)]
        )

        let result = BackendClient.applyingSessionCollectionPatch(patch, to: [first, second])
        #expect(result?.map(\.id) == ["a", "b"])
        #expect(result?.first?.summary == "new")
    }

    @Test
    func rejectsStructuralPatchWhoseCanonicalOrderDoesNotMatchContents() throws {
        let patch = SessionCollectionPatchEnvelope(
            baseRevision: 9,
            revision: 10,
            orderedIds: ["missing"],
            inserted: [],
            removedIds: [],
            updated: []
        )
        #expect(BackendClient.applyingSessionCollectionPatch(
            patch,
            to: [makeSession(id: "a", summary: "ready")]
        ) == nil)
    }
}

private func makeSession(
    id: String,
    title: String? = nil,
    summary: String = "Summary",
    roleId: String? = nil,
    sessionKind: SessionKind? = nil,
    workerSessionId: String? = nil,
    projectId: String? = nil,
    status: TaskStatus = .complete,
    updatedAt: String = "2026-08-12T00:00:00Z",
    lastMessageAt: String? = nil,
    lastAgentMessageSequence: Int? = nil,
    lastReadMessageSequence: Int? = nil,
    timelineRevision: Int? = nil,
    archived: Bool = false,
    pinned: Bool = false,
    external: ExternalSession? = nil
) -> TaskSession {
    var value = TaskSession(
        id: id,
        title: title ?? id,
        agent: "Codex",
        roleId: roleId,
        sessionKind: sessionKind,
        projectId: projectId,
        workerSessionId: workerSessionId,
        status: status,
        progress: 1,
        summary: summary,
        suggestedOptions: nil,
        suggestedPrompt: nil,
        activityStatus: nil,
        updatedAt: updatedAt,
        sortAt: lastMessageAt ?? updatedAt,
        lastMessageAt: lastMessageAt,
        lastAgentMessageSequence: lastAgentMessageSequence,
        lastReadMessageSequence: lastReadMessageSequence,
        timelineRevision: timelineRevision,
        accent: .cyan,
        archived: archived,
        pinned: pinned,
        sortOrder: nil,
        capabilities: nil,
        external: external,
        actions: nil,
    )
    value.logicalSessionId = workerSessionId.map { "logical:" + $0 }
    return value
}

private func emptyControlPlaneState(sessions: [TaskSession]) -> ControlPlaneStatePayload {
    .init(
        sessions: sessions,
        tasks: [],
        projects: [],
        roles: [],
        skills: [],
        repositories: [],
        integrationRuns: []
    )
}

private func makeProject(id: String, name: String) -> Project {
    Project(
        id: id,
        workspaceId: "workspace:\(id)",
        name: name,
        description: "",
        status: "active",
        profile: "general",
        tags: [],
        contributorRoleIds: [],
        createdAt: "2026-08-12T00:00:00Z",
        updatedAt: "2026-08-12T00:00:00Z"
    )
}

private func makeCorptieTask(id: String, lifecycleState: String) -> CorptieWorkerSession {
    var value = CorptieWorkerSession(
        id: id,
        projectId: "project:1",
        title: id,

        lifecycleState: lifecycleState,
        mainRoleId: nil,
        currentSessionId: nil,
        executionStatus: nil,
        acceptanceAssessment: nil,
        completionSuggestion: nil,
        createdAt: "2026-08-12T00:00:00Z",
        updatedAt: "2026-08-12T00:00:00Z"
    )
    value.logicalSessionId = "logical:" + id
    return value
}
