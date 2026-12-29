import Foundation
import Testing
import CorptieClientCore
@testable import CorptieMobileState

@MainActor
struct PadProjectActivityTests {
    @Test func workTitleFollowsInventorySnapshotAndSessionOnlyDeltas() throws {
        let key = "pad-work-title-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: key)!
        defer { defaults.removePersistentDomain(forName: key) }
        let workspace = PadWorkspace(defaults: defaults)
        let decoder = JSONDecoder()
        func worker(_ id: String, _ status: String) -> String {
            """
            {"id":"session:\(id)","logicalSessionId":"logical:\(id)","title":"Worker \(id)",
             "sessionKind":"worker","workerSessionId":"task:\(id)","projectId":"work:\(id == "c" ? "2" : "1")",
             "executionStatus":"\(status)","updatedAt":"now"}
            """
        }
        let snapshot = try decoder.decode(ClientStateSnapshot.self, from: Data("""
        {"schemaVersion":2,"revision":1,"projects":[
          {"id":"work:1","name":"One","status":"active","updatedAt":"now"},
          {"id":"work:2","name":"Two","status":"active","updatedAt":"now"}],
         "workerSessions":[
          {"id":"task:a","title":"A","projectId":"work:1","currentSessionId":"session:a","lifecycleState":"in_progress","executionStatus":"running","updatedAt":"now"},
          {"id":"task:b","title":"B","projectId":"work:1","logicalSessionId":"logical:b","lifecycleState":"in_progress","executionStatus":"idle","updatedAt":"now"},
          {"id":"task:c","title":"C","projectId":"work:2","currentSessionId":"session:c","lifecycleState":"in_progress","executionStatus":"idle","updatedAt":"now"}],
         "sessions":[\(worker("a", "running")),\(worker("b", "running")),\(worker("c", "completed"))]}
        """.utf8))
        workspace.applyRealtimeState(snapshot)
        #expect(workspace.processingProjectIDs == ["work:1"])
        #expect(workspace.sessionIDByWorkerSessionID["task:a"] == nil)
        #expect(workspace.sessionIDByWorkerSessionID["task:b"] == "session:b")
        func change(_ id: String, _ status: String) throws {
            let revision = workspace.realtimeStateRevision
            let delta = try decoder.decode(ClientInventoryDelta.self, from: Data("""
            {"baseRevision":\(revision),"revision":\(revision + 1),"reset":false,
             "upserts":{"projects":[],"workerSessions":[],"sessions":[\(worker(id, status))]},
             "deletes":{"projects":[],"workerSessions":[],"sessions":[]}}
            """.utf8))
            try workspace.applyInventory(delta)
        }
        try change("c", "running")
        #expect(workspace.processingProjectIDs == ["work:1", "work:2"])
        try change("a", "completed")
        #expect(workspace.processingProjectIDs == ["work:1", "work:2"])
        try change("b", "failed")
        #expect(workspace.processingProjectIDs == ["work:2"])
        workspace.rebuildGroups()
        #expect(workspace.processingProjectIDs == ["work:2"])
        try change("c", "cancelled")
        #expect(workspace.processingProjectIDs.isEmpty)
        try change("a", "running")
        #expect(workspace.processingProjectIDs == ["work:1"])
        try change("a", "completed")
        #expect(workspace.processingProjectIDs.isEmpty)
        #expect(!workspace.applyRealtimeState(snapshot)) // an old snapshot cannot resurrect a finished turn
        #expect(workspace.processingProjectIDs.isEmpty)
    }

    @Test func reservedWorkerWaitsForItsOwnProjectionAndIgnoresShadowActivity() throws {
        let workspace = PadWorkspace()
        let decoder = JSONDecoder()
        workspace.tasks = try decoder.decode([ClientWorkerSession].self, from: Data("""
        [{"id":"session:owner","title":"Worker","projectId":"w","lifecycleState":"active",
          "executionStatus":"idle","updatedAt":"now"}]
        """.utf8))
        workspace.sessions = try decoder.decode([ClientSession].self, from: Data("""
        [{"id":"session:shadow-row","workerSessionId":"session:owner","logicalSessionId":"session:shadow",
          "shadowOwnerSessionId":"session:owner","sessionKind":"worker","title":"Shadow","projectId":"w",
          "executionStatus":"running","lastAgentMessageSequence":9,"lastMessageAt":"2026-12-22","sortAt":"2026-12-22","updatedAt":"now"}]
        """.utf8))
        workspace.rebuildGroups()
        #expect(workspace.tasksByProject["w"]?.first?.id == "session:owner")
        #expect(workspace.sessionIDByWorkerSessionID["session:owner"] == nil)
        #expect(workspace.activityByWorkerSessionID["session:owner"] == .noSession)
        #expect(workspace.processingProjectIDs.isEmpty)
        #expect(workspace.unreadProjectIDs.isEmpty)
        #expect(workspace.latestSessionActivityByProject["w"] == nil)

        workspace.sessions.append(try decoder.decode(ClientSession.self, from: Data("""
        {"id":"session:public-row","workerSessionId":"session:owner","sessionKind":"worker",
         "title":"Worker","projectId":"w","executionStatus":"running","lastMessageAt":"2026-12-21","sortAt":"2026-12-21","updatedAt":"now"}
        """.utf8)))
        workspace.rebuildGroups()
        #expect(workspace.sessionIDByWorkerSessionID["session:owner"] == "session:public-row")
        #expect(workspace.processingProjectIDs == ["w"])
        #expect(workspace.latestSessionActivityByProject["w"] == "2026-12-21")
    }

    @Test func inventoryWaitsForTheCurrentRowAndDropsItOnArchive() throws {
        let workspace = PadWorkspace()
        let decoder = JSONDecoder()
        func delta(_ revision: Int, ids: [String], removed: [String] = []) throws {
            var task = ["id":"t", "title":"T", "projectId":"w", "lifecycleState":"active",
                        "executionStatus":"running", "updatedAt":"now"]
            if removed.isEmpty { task["currentSessionId"] = "live" }
            let rows = ids.map { ["id":$0, "title":$0, "workerSessionId":"t", "projectId":"w",
                                  "executionStatus":"running", "updatedAt":"now"] }
            let payload: [String: Any] = [
                "baseRevision": revision - 1, "revision": revision, "reset": revision == 1,
                "upserts": ["projects": [], "workerSessions": [task], "sessions": rows],
                "deletes": ["projects": [], "workerSessions": [], "sessions": removed]
            ]
            let data = try JSONSerialization.data(withJSONObject: payload)
            try workspace.applyInventory(decoder.decode(ClientInventoryDelta.self, from: data))
        }
        try delta(1, ids: ["old"])
        #expect(workspace.processingProjectIDs.isEmpty)
        try delta(2, ids: ["live"])
        #expect(workspace.processingProjectIDs == ["w"])
        try delta(3, ids: [], removed: ["live"])
        #expect(workspace.processingProjectIDs.isEmpty)
    }

    @Test func logicalActivityNeverUsesACollidingRowOrAnAmbiguousOwner() throws {
        let workspace = PadWorkspace()
        let decoder = JSONDecoder()
        workspace.tasks = try decoder.decode([ClientWorkerSession].self, from: Data("""
        [{"id":"t","title":"T","projectId":"w","lifecycleState":"active","executionStatus":"running",
          "logicalSessionId":"logical:owner","currentSessionId":"old","updatedAt":"now"}]
        """.utf8))
        func row(_ id: String, _ owner: String, _ status: String, archived: Bool = false) throws -> ClientSession {
            try decoder.decode(ClientSession.self, from: Data("""
            {"id":"\(id)","logicalSessionId":"\(owner)","projectId":"w","workerSessionId":"t","sessionKind":"worker",
             "title":"T","executionStatus":"\(status)","archived":\(archived),"updatedAt":"now"}
            """.utf8))
        }
        workspace.sessions = try [row("old", "logical:old", "running"),
                                  row("logical:owner", "logical:other", "running")]
        workspace.rebuildGroups()
        #expect(workspace.processingProjectIDs.isEmpty)
        #expect(workspace.sessionIDByWorkerSessionID["t"] == nil)
        workspace.sessions.append(try row("new", "logical:owner", "running"))
        workspace.rebuildGroups()
        #expect(workspace.processingProjectIDs == ["w"])
        #expect(workspace.sessionIDByWorkerSessionID["t"] == "new")
        workspace.sessions.append(try row("duplicate", "logical:owner", "running"))
        workspace.rebuildGroups()
        #expect(workspace.processingProjectIDs.isEmpty)
        #expect(workspace.sessionIDByWorkerSessionID["t"] == nil)
        workspace.sessions = [try row("new", "logical:owner", "running", archived: true)]
        workspace.rebuildGroups()
        #expect(workspace.processingProjectIDs.isEmpty)
    }

    @Test func boundSessionWinsAndDiscussionDoesNotMakeTasksLookRunning() throws {
        let key = "pad-project-activity-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: key)!
        defer { defaults.removePersistentDomain(forName: key) }
        let workspace = PadWorkspace(defaults: defaults)
        let decoder = JSONDecoder()
        workspace.tasks = try decoder.decode([ClientWorkerSession].self, from: Data(#"[{"id":"t","title":"Task","projectId":"w","lifecycleState":"active","executionStatus":"running","currentSessionId":"s","updatedAt":"now"},{"id":"unbound","title":"Task","projectId":"w2","lifecycleState":"active","executionStatus":"running","updatedAt":"now"}]"#.utf8))
        func sessions(_ status: String) throws -> [ClientSession] {
            try decoder.decode([ClientSession].self, from: Data("""
            [{"id":"s","title":"Task session","workerSessionId":"t","projectId":"w","executionStatus":"\(status)","updatedAt":"now"},
             {"id":"chat","title":"Discussion","projectId":"w","sessionKind":"projectChat","executionStatus":"running","updatedAt":"now"}]
            """.utf8))
        }
        workspace.sessions = try sessions("failed")
        workspace.rebuildGroups()
        #expect(workspace.processingProjectIDs.isEmpty)
        #expect(workspace.executionByWorkerSessionID["t"] == "failed")
        #expect(workspace.activityByWorkerSessionID["t"] == .failed)
        #expect(workspace.activityByWorkerSessionID["unbound"] == .noSession)
        #expect(workspace.sessionIDByWorkerSessionID["t"] == nil)
        #expect(workspace.discussionsByProject["w"]?.first?.id == "chat")
        workspace.sessions = try sessions("running")
        workspace.rebuildGroups()
        #expect(workspace.processingProjectIDs == ["w"])
        #expect(workspace.activityByWorkerSessionID["t"] == .processing)
        workspace.sessions = try sessions("completed")
        workspace.rebuildGroups()
        #expect(workspace.processingProjectIDs.isEmpty)
        #expect(workspace.executionByWorkerSessionID["t"] == "completed")
        #expect(workspace.activityByWorkerSessionID["t"] == .idle)
        workspace.sessions += try decoder.decode([ClientSession].self, from: Data(#"[{"id":"older","title":"Old","workerSessionId":"unbound","executionStatus":"failed","updatedAt":"2026-09-18"},{"id":"latest","title":"Latest","workerSessionId":"unbound","executionStatus":"running","updatedAt":"2026-09-19"}]"#.utf8))
        workspace.rebuildGroups()
        #expect(workspace.activityByWorkerSessionID["unbound"] == .noSession)
        #expect(workspace.sessionIDByWorkerSessionID["unbound"] == nil)
        #expect(workspace.processingProjectIDs.isEmpty)
        workspace.tasks = []
        workspace.rebuildGroups()
        #expect(workspace.executionByWorkerSessionID.isEmpty)
        #expect(workspace.activityByWorkerSessionID.isEmpty)
        #expect(workspace.sessionIDByWorkerSessionID.isEmpty)
    }

    @Test func onlyFormalTimelineMessagesUpdateActivityWithoutServerInventory() throws {
        let key = "pad-project-activity-delta-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: key)!
        defer { defaults.removePersistentDomain(forName: key) }
        let workspace = PadWorkspace(defaults: defaults)
        let decoder = JSONDecoder()

        workspace.projects = try decoder.decode([ClientProject].self, from: Data("""
        [{"id":"w1","name":"Project 1","status":"active","updatedAt":"2026-09-01"},
         {"id":"w2","name":"Project 2","status":"active","updatedAt":"2026-09-02"}]
        """.utf8))

        workspace.tasks = try decoder.decode([ClientWorkerSession].self, from: Data("""
        [{"id":"t1","title":"Task 1","projectId":"w1","lifecycleState":"active","executionStatus":"running","currentSessionId":"s1","updatedAt":"2026-09-01"},
         {"id":"t2","title":"Task 2","projectId":"w2","lifecycleState":"active","executionStatus":"running","currentSessionId":"s2","updatedAt":"2026-09-02"}]
        """.utf8))

        workspace.sessions = try decoder.decode([ClientSession].self, from: Data("""
        [{"id":"s1","title":"Task 1 Session","projectId":"w1","workerSessionId":"t1","executionStatus":"running","lastMessageAt":"2026-09-01","sortAt":"2026-09-01","updatedAt":"2026-09-01"},
         {"id":"s2","title":"Task 2 Session","projectId":"w2","workerSessionId":"t2","executionStatus":"running","lastMessageAt":"2026-09-02","sortAt":"2026-09-02","updatedAt":"2026-09-02"},
         {"id":"chat1","title":"Chat 1","executionStatus":"complete","lastMessageAt":"2026-09-01","sortAt":"2026-09-01","updatedAt":"2026-09-01"},
         {"id":"chat2","title":"Chat 2","executionStatus":"complete","lastMessageAt":"2026-09-02","sortAt":"2026-09-02","updatedAt":"2026-09-02"}]
        """.utf8))

        workspace.rebuildGroups()
        #expect(workspace.independentSessions.map(\.id) == ["chat2", "chat1"])
        #expect(PadOutlineSort.updated.projects(workspace.projects, latestSessionActivity: workspace.latestSessionActivityByProject).map(\.id) == ["w2", "w1"])

        // Receive pushed timeline delta for independent chat1 with newer message
        let deltaChat1JSON = """
        {
            "schemaVersion": 2,
            "kind": "delta",
            "sessionId": "chat1",
            "snapshotRequired": false,
            "baseRevision": 1,
            "revision": 2,
            "currentRevision": 2,
            "hasMore": false,
            "changes": [
                {
                    "revision": 2,
                    "itemId": "msg:c1",
                    "operation": "append",
                    "item": {
                        "id": "msg:c1",
                        "type": "userMessage",
                        "text": "Hello in chat 1",
                        "createdAt": "2026-10-02T10:00:00Z"
                    }
                }
            ]
        }
        """
        let deltaChat1 = try decoder.decode(ClientTimelineDelta.self, from: Data(deltaChat1JSON.utf8))
        let beforeChat = workspace.outlineRevision
        _ = workspace.applyBackgroundTimeline(deltaChat1)

        #expect(workspace.outlineRevision > beforeChat)
        #expect(workspace.effectiveRecordedFormalMessageActivity(for: "chat1") == "2026-10-02T10:00:00Z")
        #expect(workspace.independentSessions.map(\.id) == ["chat1", "chat2"])

        // Commentary is process output, not a formal message, so it cannot reorder Project.
        let commentaryS1JSON = """
        {
            "schemaVersion": 2,
            "kind": "delta",
            "sessionId": "s1",
            "snapshotRequired": false,
            "baseRevision": 1,
            "revision": 2,
            "currentRevision": 2,
            "hasMore": false,
            "changes": [
                {
                    "revision": 2,
                    "itemId": "commentary:s1",
                    "operation": "append",
                    "item": {
                        "id": "commentary:s1",
                        "type": "agentMessage",
                        "presentationRole": "commentary",
                        "text": "Still working",
                        "createdAt": "2026-10-03T12:00:00Z"
                    }
                }
            ]
        }
        """
        let commentaryS1 = try decoder.decode(ClientTimelineDelta.self, from: Data(commentaryS1JSON.utf8))
        let beforeCommentary = workspace.outlineRevision
        _ = workspace.applyBackgroundTimeline(commentaryS1)

        #expect(workspace.outlineRevision == beforeCommentary)
        #expect(workspace.effectiveRecordedFormalMessageActivity(for: "s1").isEmpty)
        #expect(workspace.latestSessionActivityByTask["t1"] == "2026-09-01")
        #expect(workspace.latestSessionActivityByProject["w1"] == "2026-09-01")
        #expect(PadOutlineSort.updated.projects(workspace.projects, latestSessionActivity: workspace.latestSessionActivityByProject).map(\.id) == ["w2", "w1"])

        // A final model reply is formal and may advance ordering immediately.
        let finalS1JSON = """
        {
            "schemaVersion": 2,
            "kind": "delta",
            "sessionId": "s1",
            "snapshotRequired": false,
            "baseRevision": 2,
            "revision": 3,
            "currentRevision": 3,
            "hasMore": false,
            "changes": [
                {
                    "revision": 3,
                    "itemId": "final:s1",
                    "operation": "append",
                    "item": {
                        "id": "final:s1",
                        "type": "agentMessage",
                        "presentationRole": "final_answer",
                        "text": "Task complete",
                        "createdAt": "2026-10-03T12:05:00Z"
                    }
                }
            ]
        }
        """
        let finalS1 = try decoder.decode(ClientTimelineDelta.self, from: Data(finalS1JSON.utf8))
        _ = workspace.applyBackgroundTimeline(finalS1)

        #expect(workspace.effectiveRecordedFormalMessageActivity(for: "s1") == "2026-10-03T12:05:00Z")
        #expect(workspace.latestSessionActivityByTask["t1"] == "2026-10-03T12:05:00Z")
        #expect(workspace.latestSessionActivityByProject["w1"] == "2026-10-03T12:05:00Z")
        #expect(PadOutlineSort.updated.projects(workspace.projects, latestSessionActivity: workspace.latestSessionActivityByProject).map(\.id) == ["w1", "w2"])

        // Rebuilding groups with existing inventory does not regress client-recorded activity
        workspace.rebuildGroups()
        #expect(workspace.latestSessionActivityByTask["t1"] == "2026-10-03T12:05:00Z")
        #expect(workspace.latestSessionActivityByProject["w1"] == "2026-10-03T12:05:00Z")
        #expect(workspace.independentSessions.map(\.id) == ["chat1", "chat2"])
        #expect(PadOutlineSort.updated.tasks(workspace.tasks, latestSessionActivity: workspace.latestSessionActivityByTask).map(\.id) == ["t1", "t2"])

        // A logical worker without a historical workerSessionId still contributes formal message activity.
        let unboundTask = try decoder.decode(ClientWorkerSession.self, from: Data("""
        {"id":"t3","title":"Task 3","projectId":"w1","lifecycleState":"active","executionStatus":"running","logicalSessionId":"logical:three","currentSessionId":"s3","updatedAt":"2026-09-01"}
        """.utf8))
        let workerSession = try decoder.decode(ClientSession.self, from: Data("""
        {"id":"s3","logicalSessionId":"logical:three","sessionKind":"worker","title":"Task 3 Session","projectId":"w1","executionStatus":"running","lastMessageAt":"2026-10-04T15:00:00Z","sortAt":"2026-10-04T15:00:00Z","updatedAt":"2026-10-04T15:00:00Z"}
        """.utf8))
        workspace.tasks.append(unboundTask)
        workspace.sessions.append(workerSession)
        workspace.rebuildGroups()
        #expect(workspace.latestSessionActivityByTask["t3"] == "2026-10-04T15:00:00Z")
        #expect(PadOutlineSort.updated.tasks(workspace.tasks, latestSessionActivity: workspace.latestSessionActivityByTask).map(\.id) == ["t3", "t1", "t2"])
    }
}

extension PadProjectActivityTests {
    @Test func projectWorkerAndBotOrderFollowFormalMessagesOnTheSameRefresh() throws {
        let workspace = PadWorkspace()
        let decoder = JSONDecoder()
        workspace.projects = try decoder.decode([ClientProject].self, from: Data("""
        [{"id":"a","name":"Alpha","status":"active","updatedAt":"2099"},
         {"id":"b","name":"Beta","status":"active","updatedAt":"2025"}]
        """.utf8))
        func inventory(_ changed: Bool) throws {
            let time = changed ? "2028" : "2025"
            let status = changed ? "running" : "idle"
            let extra = changed ? "new" : "removed"
            workspace.sessions = try decoder.decode([ClientSession].self, from: Data("""
            [{"id":"first","title":"First","projectId":"b","sessionKind":"worker","executionStatus":"idle","sortAt":"2026","updatedAt":"2026"},
             {"id":"second","title":"Second","projectId":"b","sessionKind":"worker","executionStatus":"\(status)","sortAt":"\(time)","updatedAt":"\(time)"},
             {"id":"\(extra)","title":"Extra","projectId":"b","sessionKind":"worker","executionStatus":"idle","sortAt":"2024","updatedAt":"2024"},
             {"id":"chat1","title":"Chat A","sessionKind":"assistantChat","executionStatus":"idle","sortAt":"2026","updatedAt":"2026"},
             {"id":"chat2","title":"Chat B","sessionKind":"assistantChat","executionStatus":"\(status)","sortAt":"\(time)","updatedAt":"\(time)"},
             {"id":"discussion","title":"Discussion","projectId":"a","sessionKind":"projectChat","executionStatus":"idle","updatedAt":"2099"}]
            """.utf8))
            workspace.rebuildGroups()
        }
        func rows() -> PadDeviceRows {
            PadDeviceRows(workspace: workspace, sort: .updated, searchText: "", showingArchived: false,
                          archivedSessions: [], focusedProject: nil, expandedParentIDs: [])
        }
        func projectIDs(_ rows: PadDeviceRows) -> [String] {
            PadProjectOrder().ordered(rows.orderedProjects, by: .updated, project: { $0 },
                                      activity: { rows.projectActivity[$0.id] }).map(\.id)
        }
        try inventory(false)
        let start = rows()
        #expect(projectIDs(start) == ["b", "a"])
        #expect(start.projectSessions.map(\.id) == ["first", "second", "removed", "discussion"])
        #expect(start.visibleChats.map(\.id) == ["chat1", "chat2"])
        try inventory(true)
        let beforeDiscussion = workspace.outlineRevision
        workspace.recordFormalMessageActivity(sessionID: "discussion", timestamp: "2029")
        #expect(workspace.outlineRevision > beforeDiscussion)
        let latest = rows()
        #expect(projectIDs(latest) == ["a", "b"])
        #expect(latest.projectSessions.map(\.id) == ["discussion", "second", "first", "new"])
        #expect(latest.sessionsByProject["b"]?.items.map(\.id)
            == ["second", "first", "new"])
        #expect(latest.visibleChats.map(\.id) == ["chat2", "chat1"])
        #expect(latest.visibleChats.first?.executionStatus == "running")
        workspace.recordFormalMessageActivity(sessionID: "first", timestamp: "2030")
        let direct = rows()
        #expect(projectIDs(direct) == ["b", "a"])
        #expect(direct.projectSessions.first?.id == "first")
        #expect(direct.projectSessions.map(direct.sessionSortTime) == ["2030", "2029", "2028", "2024"])
        #expect(latest.projectSessions.map(latest.sessionSortTime) == ["2029", "2028", "2026", "2024"])
    }

    @Test func newestRunningWorkerLeadsFullGroupAndKeepsItsPlaceThroughProgress() throws {
        let workspace = PadWorkspace()
        func worker(_ id: String, _ status: String, _ time: String) -> [String: String] {
            ["id": id, "sessionKind": "worker", "workerSessionId": "task:\(id)", "projectId": "p",
             "title": id, "executionStatus": status, "sortAt": time, "updatedAt": time]
        }
        func apply(_ revision: Int, _ sessions: [[String: String]], reset: Bool = false) throws {
            let projects = reset ? [["id":"p", "name":"Project", "status":"active", "updatedAt":"now"]] : []
            let payload: [String: Any] = ["reset": reset, "baseRevision": revision - 1, "revision": revision,
                "upserts": ["projects": projects, "workerSessions": [], "sessions": sessions],
                "deletes": ["projects": [], "workerSessions": [], "sessions": []]]
            try workspace.applyInventory(JSONDecoder().decode(ClientInventoryDelta.self,
                from: JSONSerialization.data(withJSONObject: payload)))
        }
        func orderedIDs(_ sort: PadOutlineSort = .initial) -> [String]? {
            let rows = PadDeviceRows(workspace: workspace, sort: sort, searchText: "", showingArchived: false,
                archivedSessions: [], focusedProject: nil, expandedParentIDs: [])
            return rows.sessionsByProject["p"]?.items.map(\.id)
        }
        var old = (0..<8).map { worker("row\($0)", "completed", "2026-12-19T08:00:0\($0)Z") }
        for i in old.indices { old[i]["lastMessageAt"] = old[i]["sortAt"] }
        try apply(1, old, reset: true)
        let new = worker("new", "running", "2026-12-19T09:00:00Z")
        try apply(2, [new])
        #expect(orderedIDs() == ["new", "row7", "row6", "row5", "row4", "row3", "row2", "row1", "row0"])
        #expect(orderedIDs(.standard) == ["new", "row0", "row1", "row2", "row3", "row4", "row5", "row6", "row7"])
        let version = workspace.outlineRevision
        old[0]["updatedAt"] = "2026-12-19T10:00:00Z"
        old[0]["lastMessageAt"] = "2026-12-19T10:00:00Z"
        try apply(3, [old[0]])
        #expect(workspace.outlineRevision == version)
        #expect(workspace.sessionsByID["row0"]?.lastMessageAt == "2026-12-19T10:00:00Z")
        #expect(orderedIDs()?.first == "new")
        old[0]["executionStatus"] = "running"
        old[0]["sortAt"] = "2026-12-19T10:01:00Z"
        try apply(4, [old[0]])
        #expect(orderedIDs() == ["row0", "new", "row7", "row6", "row5", "row4", "row3", "row2", "row1"])
        #expect(orderedIDs(.standard) == ["new", "row0", "row1", "row2", "row3", "row4", "row5", "row6", "row7"])
        try apply(5, old + [new], reset: true)
        #expect(orderedIDs()?.first == "row0")
    }

    @Test(arguments: [PadOutlineSort.standard, .updated])
    func discussionAndTasksBeyondFirstPageRemainSearchable(sort: PadOutlineSort) throws {
        let workspace = PadWorkspace()
        let rows = (0..<1000).map { i in
            ["id":"row\(i)", "sessionKind":"worker", "workerSessionId":"task:\(i)", "projectId":"p",
             "title":"Task-\(i)", "executionStatus":"completed", "updatedAt":"now"]
        }
        let discussion = ["id":"discussion", "title":"Discussion", "projectId":"p",
                          "sessionKind":"projectChat", "executionStatus":"idle", "updatedAt":"now"]
        let chat = ["id":"personal", "title":"Personal", "sessionKind":"assistantChat",
                    "executionStatus":"completed", "updatedAt":"now"]
        let initial: [String: Any] = ["reset":true, "revision":3,
            "upserts":["projects":[["id":"p","name":"Project","status":"active","updatedAt":"now"]],
                       "workerSessions":[], "sessions":rows + [discussion, chat]],
            "deletes":["projects":[], "workerSessions":[], "sessions":[]]]
        try workspace.applyInventory(JSONDecoder().decode(ClientInventoryDelta.self,
            from: JSONSerialization.data(withJSONObject: initial)))
        func visible(_ query: String) -> PadDeviceRows {
            PadDeviceRows(workspace: workspace, sort: sort, searchText: query, showingArchived: false,
                          archivedSessions: [], focusedProject: nil, expandedParentIDs: [])
        }
        let all = visible("")
        #expect(all.sessionsByProject["p"]?.count == 1001)
        #expect(visible("Discussion").projectSessions.map(\.id) == ["discussion"])
        #expect(all.visibleChats.first?.id == "personal")
        #expect(visible("Task-999").projectSessions.map(\.id) == ["row999"])
        #expect(workspace.discussionsByProject["p"]?.first?.id == "discussion")
        let version = workspace.outlineRevision
        try workspace.applyInventory(JSONDecoder().decode(ClientInventoryDelta.self, from: Data("""
        {"reset":false,"baseRevision":3,"revision":4,
         "upserts":{"projects":[],"workerSessions":[],"sessions":[{"id":"discussion","title":"Discussion","projectId":"p",
         "sessionKind":"projectChat","executionStatus":"completed","lastAgentMessageSequence":3,"updatedAt":"now"}]},
         "deletes":{"projects":[],"workerSessions":[],"sessions":[]}}
        """.utf8)))
        #expect(workspace.unreadProjectIDs == ["p"])
        #expect(workspace.outlineRevision == version)
        #expect(workspace.discussionsByProject["p"]?.first?.executionStatus == "completed")
        try workspace.applyInventory(JSONDecoder().decode(ClientInventoryDelta.self, from: Data("""
        {"reset":false,"baseRevision":4,"revision":5,
         "upserts":{"projects":[],"workerSessions":[],"sessions":[{"id":"personal","title":"Personal",
         "sessionKind":"assistantChat","executionStatus":"completed","lastAgentMessageSequence":2,
         "lastMessageAt":"2026-12-19T10:00:00Z","replyPreview":"Updated","updatedAt":"now"}]},
         "deletes":{"projects":[],"workerSessions":[],"sessions":[]}}
        """.utf8)))
        #expect(workspace.outlineRevision == version)
        #expect(workspace.hasUnreadIndependentSessions)
        #expect(workspace.independentSessions.first?.replyPreview == "Updated")
        #expect(workspace.sessionsByID["personal"]?.replyPreview == "Updated")
        try workspace.applyInventory(JSONDecoder().decode(ClientInventoryDelta.self, from: Data("""
        {"reset":false,"baseRevision":5,"revision":6,
         "upserts":{"projects":[],"workerSessions":[],"sessions":[{"id":"personal","title":"Personal",
         "sessionKind":"assistantChat","roleId":"new-bot","executionStatus":"idle","updatedAt":"now"}]},
         "deletes":{"projects":[],"workerSessions":[],"sessions":[]}}
        """.utf8)))
        #expect(workspace.outlineRevision > version)
        #expect(workspace.independentSessions.first?.roleId == "new-bot")
        #expect(!workspace.hasUnreadIndependentSessions)
    }
}
