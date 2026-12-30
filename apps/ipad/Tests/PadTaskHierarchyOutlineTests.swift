import Foundation
import Testing
import CorptieClientCore
import CorptieConversation
@testable import CorptieMobileState

@MainActor struct PadTaskHierarchyOutlineTests {
    @Test func projectsInterleaveAcrossHostsAndRetainHiddenRanks() throws {
        struct Row: Identifiable {
            let id: String
            let value: ClientProject
            let time: String
        }
        func row(_ host: String, _ resource: String, _ name: String, _ time: String) throws -> Row {
            let item = try JSONDecoder().decode(ClientProject.self, from: Data("""
            {"id":"\(resource)","name":"\(name)","updatedAt":"0","status":"active"}
            """.utf8))
            return Row(id: PadProjectOrder.key(host, resource), value: item, time: time)
        }
        let a = try row("mac", "one", "Alpha", "1")
        let b = try row("mac", "two", "Delta", "4")
        let c = try row("linux", "one", "Beta", "3")
        let d = try row("linux", "two", "Charlie", "2")
        #expect(a.id != c.id)
        #expect(PadProjectOrder.key("a:b", "c") != PadProjectOrder.key("a", "b:c"))
        let host = UUID()
        #expect(PadProjectOrder.key(host.uuidString, "a") == PadProjectOrder.key(host.uuidString.lowercased(), "a"))
        let rows = [a,b,c,d]
        var order = PadProjectOrder()
        func sorted(_ mode: PadOutlineSort) -> [String] {
            order.ordered(rows, by: mode, project: { $0.value }, activity: { $0.time }).map(\.id)
        }
        order.move([c.id], before: b.id, visible: rows.map(\.id))
        #expect(sorted(.standard) == [a.id,c.id,b.id,d.id])
        order.move([a.id], before: nil, visible: [a.id,b.id])
        #expect(sorted(.standard) == [b.id,c.id,a.id,d.id])
        #expect(sorted(.name) == [a.id,c.id,d.id,b.id])
        #expect(sorted(.updated) == [b.id,c.id,d.id,a.id])
        order = PadProjectOrder(order.ids)
        order.move([c.id], before: "gone", visible: order.ids)
        #expect(sorted(.standard) == [b.id,c.id,a.id,d.id])
    }

    @Test func expansionMigrationIsDeviceScopedAndRunsOnce() throws {
        let suite = UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = PadProjectExpansionStore(defaults: defaults)
        store.save(["same"])
        let mac = PadProjectOrder.key("mac", "same")
        let linux = PadProjectOrder.key("linux", "same")
        #expect(store.loadMobile(serverID: "mac", defaults: defaults) == [mac])
        store.save([mac, linux])
        #expect(store.loadMobile(serverID: "linux", defaults: defaults) == [mac, linux])
    }

    @Test func filteringStaysWithinTheOwningInventory() throws {
        func rows(_ title: String) throws -> PadDeviceRows {
            let workspace = PadWorkspace()
            workspace.projects = [try JSONDecoder().decode(ClientProject.self, from: Data("""
            {"id":"project","name":"\(title)","status":"active","updatedAt":"now"}
            """.utf8))]
            workspace.tasks = [try task()]
            workspace.sessions = [try padBoundSession("row", logicalID: "logical:parent",
                                                        workerSessionID: "logical:parent", projectID: "project")]
            workspace.rebuildGroups()
            return PadDeviceRows(workspace: workspace, sort: .standard, searchText: "linux", showingArchived: false,
                archivedSessions: [], focusedProject: nil, expandedParentIDs: [])
        }
        let mac = try rows("Mac")
        let linux = try rows("Linux")
        #expect(mac.orderedProjects.isEmpty && mac.projectSessions.isEmpty)
        #expect(linux.orderedProjects.map(\.id) == ["project"])
        #expect(linux.sessionsByProject["project"]?.count == 1)
        #expect(linux.projectSessions.map(\.id) == ["row"])
    }

    @Test func sessionGuidesUseVisibleSiblingsAndCollapsedRowsKeepCountsAndUnread() throws {
        let workspace = PadWorkspace()
        func worker(_ id: String, parent: String? = nil, project: String = "project") throws -> ClientSession {
            var session = try padBoundSession(id, logicalID: "logical:" + id,
                                              workerSessionID: "logical:" + id, projectID: project)
            session.parentLogicalSessionId = parent.map { "logical:" + $0 }
            return session
        }
        workspace.tasks = try [task("root"), task("first")]
        workspace.sessions = try [worker("root"), worker("first", parent: "root"),
                                  worker("grandchild", parent: "first"), worker("last", parent: "root"),
                                  worker("foreign", parent: "root", project: "elsewhere")]
        workspace.rebuildGroups()
        func visible(_ parents: Set<String>, query: String = "") -> PadDeviceRows {
            PadDeviceRows(workspace: workspace, sort: .standard, searchText: query, showingArchived: false,
                          archivedSessions: [], focusedProject: nil, expandedParentIDs: parents)
        }
        let expanded = visible(["logical:root", "logical:first"])
        #expect(expanded.projectSessions.map(\.id) == ["root", "first", "grandchild", "last", "foreign"])
        #expect(expanded.branches["foreign"] == nil)
        #expect(expanded.branches["first"]?.continues(at: 0) == true)
        #expect(expanded.branches["last"]?.continues(at: 0) == false)
        let branch = try #require(expanded.branches["grandchild"])
        #expect(branch.depth == 2 && branch.parentTitle == "first")
        #expect(branch.continues(at: 0) && !branch.continues(at: 1))
        #expect(expanded.sessionsByProject["project"]?.count == 4)
        #expect(!expanded.showsUnread("root", unread: ["grandchild"]))
        let partial = visible(["logical:root"])
        #expect(partial.branches["first"]?.continues(at: 0) == true)
        #expect(partial.showsUnread("first", unread: ["grandchild"]))
        #expect(partial.sessionsByProject["project"]?.count == 4)
        let folded = visible([])
        #expect(folded.projectSessions.map(\.id) == ["root", "foreign"])
        #expect(folded.branches.isEmpty && folded.sessionsByProject["project"]?.count == 4)
        #expect(folded.showsUnread("root", unread: ["grandchild"]))
        #expect(!folded.showsUnread("root", unread: ["foreign"]))
        let filtered = visible([], query: "grandchild")
        #expect(filtered.projectSessions.map(\.id) == ["grandchild"])
        #expect(filtered.branches.isEmpty && filtered.sessionsByProject["project"]?.count == 1)
    }

    @Test func deepSessionsRetainTheirParentAfterVisualIndentationStops() {
        var path: PadSessionBranch?
        for depth in 1...12 {
            path = .child(of: path, title: "parent \(depth)", hasNext: depth < 12)
        }
        #expect(path?.depth == 12 && path?.parentTitle == "parent 12")
        #expect(path?.continuations == 0b0111)
    }

    @Test func disclosureTrailsTheTaskAndProgressWithoutLeadingPlaceholder() throws {
        let source = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("Sources/PadProjectOutline.swift")
        let contents = try String(contentsOf: source, encoding: .utf8)
        let start = try #require(contents.range(of: "private func hierarchyTaskRow("))
        let end = try #require(contents.range(of: "@ViewBuilder private func childrenFooter("))
        let row = String(contents[start.lowerBound..<end.lowerBound])
        let title = try #require(row.range(of: "taskRow(task, session: session, layout: layout)"))
        let progress = try #require(row.range(of: "Text(task.hierarchy?.disclosureSummary()"))
        let disclosure = try #require(row.range(of: "Image(systemName: expanded ?"))
        #expect(title.lowerBound < progress.lowerBound)
        #expect(progress.lowerBound < disclosure.lowerBound)
        #expect(row.contains(".frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())"))
        #expect(!row.contains("Color.clear"))
        #expect(row.contains(".disabled(hasSearch)"))
        let surface = try #require(row.range(of: ".modifier(layout)"))
        let footer = try #require(row.range(of: "childrenFooter(parentTask)"))
        #expect(disclosure.lowerBound < surface.lowerBound)
        #expect(surface.lowerBound < footer.lowerBound)
        #expect(row.contains("workspace.loadTaskChildren(task, connection: connection)"))
    }

    private func task(_ id: String = "parent", parent: String? = nil, archived: Bool = false, temporary: Bool = false,
                      integration: Bool = false) throws -> ClientWorkerSession {
        try JSONDecoder().decode(ClientWorkerSession.self, from: Data("""
        {"id":"logical:\(id)","title":"\(id)","projectId":"project","lifecycleState":"in_progress",
         "processingSource":\(integration ? "\"worktree_management\"" : "null"),
         "sessionPurpose":\(temporary ? "\"temporaryProcessing\"" : "null"),"archived":\(archived),"executionStatus":"completed","updatedAt":"now","resourceVersion":1,
         "parentWorkerSessionId":\(parent.map { "\"\($0)\"" } ?? "null")}
        """.utf8))
    }

    @Test func conflictHelpersStayOutOfTaskListsWhileRemainingAddressable() throws {
        let workspace = PadWorkspace()
        let helper = try task("opaque-helper", temporary: true)
        let replacement = try task("task:integration_conflicts:old:replacement-1", archived: true, temporary: true)
        let normal = try task("task:integration_conflicts:ordinary")
        workspace.tasks = [helper, replacement, normal]
        workspace.sessions = try [helper, replacement, normal].map { row in
            try padBoundSession("session:\(row.id)", logicalID: #require(row.logicalSessionId),
                                workerSessionID: row.id, projectID: row.projectId)
        }
        workspace.rebuildGroups()
        #expect(PadOutlineSort.standard.tasks(workspace.tasks).map(\.id) == [normal.id])
        #expect(PadOutlineSort.standard.tasks(workspace.tasks, showingArchived: true).isEmpty)
        #expect(workspace.tasksByProject["project"]?.map(\.id) == [normal.id])
        #expect(workspace.tasks.contains { $0.id == helper.id })
    }

    @Test func onlyTheCurrentFinishedConflictWorkerCanOpenDeletionReview() throws {
        let decoder = JSONDecoder()
        func eligible(_ changes: [String: String] = [:], row: [String: String] = [:],
                      source: String = "worktree_management") throws -> Bool {
            let common = ["logicalSessionId": "logical:job", "projectId": "project", "title": "合并冲突处理",
                          "sessionPurpose": "temporaryProcessing", "processingSource": source,
                          "executionStatus": "completed", "updatedAt": "now"]
            let worker = common.merging(["id": "logical:job", "lifecycleState": "in_progress",
                                         "currentSessionId": "session:conflict"]) { _, new in new }
            let session = common.merging(["id": "session:conflict", "sessionKind": "worker",
                                          "workerSessionId": "logical:job"]) { _, new in new }
            let task = try decoder.decode(ClientWorkerSession.self, from: JSONEncoder().encode(worker.merging(changes) { _, new in new }))
            let current = try decoder.decode(ClientSession.self, from: JSONEncoder().encode(session.merging(row) { _, new in new }))
            return task.canRequestConflictDeletion(for: current)
        }
        #expect(try eligible())
        #expect(try eligible(["deletionStatus": "delete_failed", "lifecycleState": "done"]))
        #expect(try eligible(["deletionStatus": "delete_failed"], row: ["executionStatus": "idle"], source: "child_reclamation"))
        for state in ["running", "blocked", "queued", "starting"] {
            #expect(try !eligible(["executionStatus": state]))
            #expect(try !eligible(row: ["executionStatus": state]))
        }
        #expect(try !eligible(["deletionStatus": "deleting"]))
        #expect(try !eligible(["currentSessionId": "session:replacement"]))
        #expect(try !eligible(row: ["projectId": "another"]))
        #expect(try !eligible(row: ["processingSource": "child_reclamation"]))
        #expect(try !eligible(row: ["sessionPurpose": "ordinary"]))
        #expect(try !eligible(source: "other_helper"))
    }

    @Test func integrationWorkerIsVisibleOnArrivalAndKeepsItsLogicalSession() throws {
        let workspace = PadWorkspace()
        let decoder = JSONDecoder()
        let workerSessionID = "logical:job"
        let sessionID = "session:conflict"
        func update(_ revision: Int, status: String) throws {
            let delta = try decoder.decode(ClientInventoryDelta.self, from: Data("""
            {"baseRevision":\(revision - 1),"revision":\(revision),"reset":false,
             "upserts":{"projects":[],"workerSessions":[],"sessions":[
              {"id":"\(sessionID)","logicalSessionId":"\(workerSessionID)","projectId":"project","workerSessionId":"\(workerSessionID)",
               "sessionKind":"worker","sessionPurpose":"temporaryProcessing","processingSource":"worktree_management",
               "title":"合并冲突处理-job","executionStatus":"\(status)","updatedAt":"now","lastAgentMessageSequence":1}]},
             "deletes":{"projects":[],"workerSessions":[],"sessions":[]}}
            """.utf8))
            try workspace.applyInventory(delta)
        }
        func matches(_ query: String, project: String? = nil) -> [String] {
            PadOutlineSort.filteredProjectSessions(workspace.sessions, showingArchived: false,
                focusedProjectID: project, query: query, projectName: { $0 == "project" ? "Corptie" : nil }).map(\.id)
        }
        try update(1, status: "running")
        // Session inventory can arrive before the task page.
        #expect(matches("") == [sessionID])
        #expect(matches("合并冲突", project: "project") == [sessionID])
        #expect(matches("corptie") == [sessionID])
        #expect(matches("合并冲突", project: "another").isEmpty)
        #expect(matches("unrelated").isEmpty)
        workspace.tasks = [try task("job", temporary: true, integration: true)]
        workspace.rebuildGroups()
        #expect(workspace.sessionIDByWorkerSessionID[workerSessionID] == sessionID)
        #expect(workspace.processingProjectIDs == ["project"])
        #expect(workspace.tasksByProject["project"] == nil)
        let connection = PadConnection()
        connection.serverID = "server"
        workspace.rememberOpenedMobileTask(connection, sessionID: sessionID)
        #expect(workspace.previousMobileTaskSession(connection) == sessionID)
        try update(2, status: "completed")
        #expect(matches("") == [sessionID])
        #expect(workspace.unreadSessionIDs.contains(sessionID))
        #expect(workspace.processingProjectIDs.isEmpty)
        let failed = try decoder.decode(ClientWorkerSession.self, from: Data("""
        {"id":"\(workerSessionID)","logicalSessionId":"\(workerSessionID)","projectId":"project","currentSessionId":"\(sessionID)",
         "title":"合并冲突处理-job","lifecycleState":"done","deletionStatus":"delete_failed","executionStatus":"completed",
         "sessionPurpose":"temporaryProcessing","processingSource":"worktree_management","updatedAt":"now"}
        """.utf8))
        workspace.tasks = [failed]
        workspace.rebuildGroups()
        let rows = PadDeviceRows(workspace: workspace, sort: .standard, searchText: "合并冲突", showingArchived: false,
                                 archivedSessions: [], focusedProject: nil, expandedParentIDs: [])
        let visible = try #require(rows.projectSessions.first)
        #expect(visible.id == sessionID)
        #expect(rows.taskMetadata[workerSessionID]?.canRequestConflictDeletion(for: visible) == true)
    }

    @Test func allSessionPurposesAreListedWithoutSourceOrProjectRequirements() throws {
        func session(_ id: String, workerSessionID: String? = "task:integration_conflicts:job:replacement-1",
                     purpose: SessionPurpose? = .temporaryProcessing, kind: String = "worker",
                     archived: Bool = false, project: String? = "project") throws -> ClientSession {
            var fields: [String: Any] = ["id": id, "title": "合并冲突处理", "sessionKind": kind,
                "executionStatus": "running", "updatedAt": "now", "archived": archived]
            fields["sessionPurpose"] = purpose?.rawValue
            fields["workerSessionId"] = workerSessionID
            fields["projectId"] = project
            return try JSONDecoder().decode(ClientSession.self, from: JSONSerialization.data(withJSONObject: fields))
        }
        let sessions = try [
            session("legacy", workerSessionID: "plain", purpose: nil), session("replacement"),
            session("helper", workerSessionID: "other"), session("missing", workerSessionID: nil),
            session("shadow", purpose: .coordinationShadow), session("discussion", kind: "projectChat"),
            session("no-project", project: nil), session("old-helper", archived: true),
            session("old-task", workerSessionID: "old", purpose: .ordinary, archived: true)
        ]
        func visible(archived: Bool) -> [String] {
            PadOutlineSort.filteredProjectSessions(sessions, showingArchived: archived, focusedProjectID: nil,
                                                    query: "", projectName: { _ in nil }).map(\.id)
        }
        #expect(visible(archived: false) == ["legacy", "replacement", "helper", "missing", "shadow", "discussion", "no-project"])
        #expect(visible(archived: true) == ["old-helper", "old-task"])
    }

    @Test func discussionDeletionRemovesTheCachedRowAndKeepsAnIdenticallyNamedChat() throws {
        let workspace = PadWorkspace()
        let decoder = JSONDecoder()
        func rows() -> PadDeviceRows {
            PadDeviceRows(workspace: workspace, sort: .standard, searchText: "测试", showingArchived: false,
                          archivedSessions: [], focusedProject: nil, expandedParentIDs: [])
        }
        try workspace.applyInventory(decoder.decode(ClientInventoryDelta.self, from: Data("""
        {"baseRevision":0,"revision":1,"reset":true,
         "upserts":{"projects":[],"workerSessions":[],"sessions":[
           {"id":"discussion","title":"测试_Chat","projectId":"missing","sessionKind":"projectChat","executionStatus":"completed","updatedAt":"now"},
           {"id":"personal","title":"测试_Chat","sessionKind":"assistantChat","executionStatus":"completed","updatedAt":"now"}]},
         "deletes":{"projects":[],"workerSessions":[],"sessions":[]}}
        """.utf8)))
        #expect(rows().ungroupedSessions.map(\.id) == ["discussion"])
        try workspace.applyInventory(decoder.decode(ClientInventoryDelta.self, from: Data("""
        {"baseRevision":1,"revision":2,"reset":false,
         "upserts":{"projects":[],"workerSessions":[],"sessions":[]},
         "deletes":{"projects":[],"workerSessions":[],"sessions":["discussion"]}}
        """.utf8)))
        #expect(workspace.sessionsByID["discussion"] == nil)
        #expect(workspace.sessions.map(\.id) == ["personal"])
        #expect(rows().ungroupedSessions.isEmpty)
        #expect(rows().visibleChats.map(\.id) == ["personal"])
    }

    @Test func shadowOnlyParentUsesActualChildCountAndSearchKeepsOrphans() throws {
        let workspace = PadWorkspace()
        let parent = try padBoundSession("parent", logicalID: "logical:parent",
                                         workerSessionID: "logical:parent", projectID: "project")
        let shadow = try JSONDecoder().decode(ClientSession.self, from: Data("""
        {"id":"shadow","logicalSessionId":"logical:shadow","sessionPurpose":"coordinationShadow","sessionKind":"worker",
         "workerSessionId":"logical:parent","shadowOwnerSessionId":"logical:parent","projectId":"project",
         "title":"Summary","executionStatus":"completed","updatedAt":"now"}
        """.utf8))
        func rows(_ expanded: Set<String> = [], query: String = "") -> PadDeviceRows {
            workspace.rebuildGroups()
            return PadDeviceRows(workspace: workspace, sort: .standard, searchText: query, showingArchived: false,
                                 archivedSessions: [], focusedProject: nil, expandedParentIDs: expanded)
        }
        workspace.sessions = [shadow]
        #expect(rows().ungroupedSessions.map(\.id) == ["shadow"])
        workspace.sessions = [shadow, parent]
        #expect(rows().projectSessions.map(\.id) == ["parent", "shadow"])
        workspace.tasks = [try task()]
        let closed = rows()
        #expect(closed.projectSessions.map(\.id) == ["parent"])
        #expect(closed.childCounts["parent"] == 1)
        #expect(closed.sessionsByProject["project"]?.count == 2)
        #expect(closed.showsUnread("parent", unread: ["shadow"]))
        let open = rows(["logical:parent"])
        #expect(open.projectSessions.map(\.id) == ["parent", "shadow"])
        #expect(open.parentByID["shadow"] == "parent")
        #expect(open.branches["shadow"]?.depth == 1)
        #expect(rows(query: "Summary").projectSessions.map(\.id) == ["shadow"])
        #expect(workspace.sessionIDByWorkerSessionID["logical:parent"] == "parent")
    }

    @Test func projectionKeepsChildrenAndFooterInsideTheParentSubtree() throws {
        let parent = try task()
        let child1 = try task("child1", parent: parent.id)
        let child2 = try task("child2", parent: parent.id)
        let plain = try task("plain")
        let items = [child1, parent, plain, child2]
        let open = PadTaskOutlineHierarchy(filtered: items, inventory: items, expanded: [parent.id], searching: false)
        #expect(open.tasks.map(\.id) == [parent.id, child1.id, child2.id, plain.id])
        #expect(open.childCountByParent[parent.id] == 2)
        #expect(open.footerParentByRowID == [child2.id: parent.id])
        let closed = PadTaskOutlineHierarchy(filtered: items, inventory: items, expanded: [], searching: false)
        #expect(closed.tasks.map(\.id) == [parent.id, plain.id])
        #expect(closed.footerParentByRowID.isEmpty)
    }

    @Test func searchOrArchiveFilteringRestoresParentContextWithoutUnrelatedChildren() throws {
        let parent = try task()
        let child = try task("match", parent: parent.id)
        let unrelated = try task("other", parent: parent.id)
        let projection = PadTaskOutlineHierarchy(filtered: [child], inventory: [parent, unrelated, child], expanded: [], searching: true)
        #expect(projection.tasks.map(\.id) == [parent.id, child.id])
        #expect(projection.footerParentByRowID == [child.id: parent.id])
    }

    private func fixture(_ probe: HierarchyOutlineProbe) throws -> (PadWorkspace, PadConnection, ClientWorkerSession) {
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1:1234")!),
            data: { request in try await probe.read(request) }, bytes: { _ in throw URLError(.unsupportedURL) })
        let connection = PadConnection(transportOverride: transport)
        connection.serverID = "server"
        let workspace = PadWorkspace()
        let parent = try task()
        workspace.tasks = [parent]
        return (workspace, connection, parent)
    }

    @Test func loadingIsCoalescedAndOldScopeResponseCannotChangeTheNewInventory() async throws {
        let probe = HierarchyOutlineProbe()
        await probe.hold()
        let (workspace, connection, parent) = try fixture(probe)
        let pending = Task { await workspace.loadTaskChildren(parent, connection: connection) }
        await probe.waitForRead()
        #expect(workspace.taskChildrenLoading.contains(parent.id))
        await workspace.loadTaskChildren(parent, connection: connection, force: true)
        #expect(await probe.count == 1)
        connection.serverID = "other"
        workspace.prepareTaskChildrenScope(connection)
        await probe.release()
        await pending.value
        #expect(workspace.tasks.map(\.id) == [parent.id])
        #expect(workspace.taskChildrenLoading.isEmpty)
        #expect(workspace.taskChildrenCursors.isEmpty)
    }

    @Test func failureIsInlineAndRetryDoesNotLeaveTheParentStuckLoading() async throws {
        let probe = HierarchyOutlineProbe()
        await probe.failNext()
        let (workspace, connection, parent) = try fixture(probe)
        await workspace.loadTaskChildren(parent, connection: connection)
        #expect(workspace.taskChildrenErrors[parent.id] != nil)
        #expect(workspace.taskChildrenLoading.isEmpty)
        #expect(connection.notice.isEmpty)
        await workspace.loadTaskChildren(parent, connection: connection, force: true)
        #expect(workspace.taskChildrenErrors[parent.id] == nil)
        #expect(workspace.tasks.map(\.id) == [parent.id, "logical:child1"])
    }

    @Test func rebindingTheParentDiscardsItsInFlightChildPage() async throws {
        let probe = HierarchyOutlineProbe()
        await probe.hold()
        let (workspace, connection, parent) = try fixture(probe)
        let pending = Task { await workspace.loadTaskChildren(parent, connection: connection) }
        await probe.waitForRead()
        workspace.tasks = [try JSONDecoder().decode(ClientWorkerSession.self, from: Data("""
        {"id":"logical:new","title":"Parent","projectId":"project","lifecycleState":"in_progress",
         "executionStatus":"idle","updatedAt":"now","resourceVersion":1,"logicalSessionId":"logical:new"}
        """.utf8))]
        await probe.release()
        await pending.value
        #expect(workspace.tasks.map(\.id) == ["logical:new"])
        #expect(workspace.taskChildrenLoading.isEmpty)
        #expect(workspace.taskChildrenCursors.isEmpty)
    }

    @Test func inventoryReplacementInvalidatesTheLoadedChildrenCache() async throws {
        let probe = HierarchyOutlineProbe()
        let (workspace, connection, parent) = try fixture(probe)
        await workspace.loadTaskChildren(parent, connection: connection)
        workspace.tasks = [parent]
        await workspace.loadTaskChildren(parent, connection: connection)
        #expect(await probe.count == 2)
        #expect(workspace.tasks.map(\.id) == [parent.id, "logical:child1"])
    }

    @Test func expiredCursorRetriesFromFirstPage() async throws {
        let probe = HierarchyOutlineProbe()
        let (workspace, connection, parent) = try fixture(probe)
        await workspace.loadTaskChildren(parent, connection: connection)
        #expect(workspace.taskChildrenCursors[parent.id] == "next")
        await probe.expireCursor()
        await workspace.loadTaskChildren(parent, connection: connection, more: true)
        #expect(workspace.taskChildrenErrors[parent.id]?.contains("分页") == true)
        #expect(workspace.taskChildrenCursors[parent.id] == nil)
        #expect(workspace.shortcutTaskByID["logical:child1"] != nil)
        await workspace.loadTaskChildren(parent, connection: connection, force: true)
        #expect(workspace.taskChildrenCursors[parent.id] == "next")
        #expect(workspace.taskChildrenErrors[parent.id] == nil)
    }

    @Test func reopeningAnUnchangedParentDoesNotRepeatTheFirstPage() async throws {
        let probe = HierarchyOutlineProbe()
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1:1234")!),
            data: { request in try await probe.read(request) }, bytes: { _ in throw URLError(.unsupportedURL) })
        let connection = PadConnection(transportOverride: transport)
        connection.serverID = "server"
        let workspace = PadWorkspace()
        let parent = try task()
        workspace.tasks = [parent]
        await workspace.loadTaskChildren(parent, connection: connection)
        await workspace.loadTaskChildren(parent, connection: connection)
        #expect(await probe.count == 1)
        #expect(workspace.tasks.map(\.id) == [parent.id, "logical:child1"])
        await workspace.loadTaskChildren(parent, connection: connection, more: true)
        #expect(await probe.count == 2)
        #expect(workspace.tasks.map(\.id) == [parent.id, "logical:child1", "logical:child2"])
        #expect(workspace.taskChildrenCursors[parent.id] == nil)
    }
}

private actor HierarchyOutlineProbe {
    private(set) var count = 0
    private var expired = false
    func expireCursor() { expired = true }
    private var shouldFail = false
    private var held = false
    private var readWaiter: CheckedContinuation<Void, Never>?
    private var startWaiter: CheckedContinuation<Void, Never>?
    func failNext() { shouldFail = true }
    func hold() { held = true }
    func waitForRead() async {
        if count > 0 { return }
        await withCheckedContinuation { startWaiter = $0 }
    }
    func release() { held = false; readWaiter?.resume(); readWaiter = nil }
    func read(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        count += 1
        startWaiter?.resume(); startWaiter = nil
        if held { await withCheckedContinuation { readWaiter = $0 } }
        if shouldFail { shouldFail = false; throw ClientConnectionError.httpStatus(503) }
        let more = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems?
            .contains { $0.name == "cursor" } == true
        if expired && more {
            expired = false
            throw ClientServiceFailure(statusCode: 400, code: "INVALID_SESSION_CURSOR")
        }
        let child = more ? "child2" : "child1"
        let cursor = more ? "null" : "\"next\""
        let body = """
        {"schemaVersion":1,"scope":{"projectId":"project","mode":"children","parentLogicalSessionId":"logical:parent","queryHash":"q"},
        "workerSessions":[{"id":"logical:\(child)","title":"\(child)","parentWorkerSessionId":"logical:parent","logicalSessionId":"logical:\(child)","projectId":"project",
        "lifecycleState":"in_progress","executionStatus":"completed","updatedAt":"now"}],
        "ancestors":[{"id":"logical:parent","logicalSessionId":"logical:parent","title":"parent","projectId":"project",
        "lifecycleState":"in_progress","executionStatus":"completed","updatedAt":"now","resourceVersion":1}],"hasMore":\(!more),"nextCursor":\(cursor)}
        """
        return (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
    }
}
