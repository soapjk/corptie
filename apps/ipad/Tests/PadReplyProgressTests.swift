import Foundation
import Testing
import CorptieClientCore
import CorptieConversation
@testable import CorptieMobileState

@MainActor struct PadReplyProgressTests {
    @Test func subagentActivityUpdatesOneMobileCardWithoutLosingMetadata() throws {
        let workspace = PadWorkspace(defaults: UserDefaults(suiteName: "child:\(UUID())")!)
        workspace.selection = "session:a"
        func activity(_ id: String, child: String, event: String, status: String) throws -> ClientMessage {
            let value: [String: Any] = ["id": id, "turnId": "turn", "type": "subAgentActivity",
                "text": "", "turnStatus": "inProgress", "subagentActivity": ["schemaVersion": 1,
                    "activityId": id, "childId": child, "name": "布局检查",
                    "event": event, "status": status]]
            return try JSONDecoder().decode(ClientMessage.self, from: JSONSerialization.data(withJSONObject: value))
        }
        let started = try activity("a:1", child: "a", event: "started", status: "running")
        let done = try activity("a:2", child: "a", event: "completed", status: "completed")
        let followup = try activity("a:3", child: "a", event: "interacted", status: "unknown")
        let other = try activity("b:1", child: "b", event: "started", status: "running")
        workspace.messages = [started]
        let processID = try #require(workspace.displayEntries.last?.id)
        #expect(processID == "process:run:a:1")
        #expect(workspace.activeProcessEntryID == "process:turn")
        #expect(workspace.processRows[processID]?.steps.first?.state == .running)
        workspace.messages = [started, other, done, done]
        let steps = try #require(workspace.processRows[processID]?.steps)
        #expect(steps.map(\.id) == ["subagent:a", "subagent:b"])
        #expect(steps.first?.subagent?.activities.count == 2)
        #expect(steps.first?.state == .completed)
        #expect(workspace.processPresentations[processID]?.subagentCount == 2)
        workspace.messages = [started, other, done, followup]
        #expect(workspace.displayEntries.last?.id == processID)
        #expect(workspace.processRows[processID]?.steps.first?.id == "subagent:a")
        #expect(workspace.processRows[processID]?.steps.first?.state == .unknown)
        #expect(workspace.processRows[processID]?.steps.first?.subagent?.latest.event == "interacted")
        workspace.selection = "session:b"
        #expect(workspace.processRows.isEmpty)
    }

    private func message(_ id: String, type: String = "agentMessage", role: String? = "commentary",
                         status: String = "running", date: String = "2026-10-31T00:00:01Z") throws -> ClientMessage {
        var value: [String: Any] = ["id": id, "turnId": "turn", "type": type,
            "text": String(repeating: id + "\n", count: 100), "turnStatus": status, "createdAt": date]
        value["presentationRole"] = role
        return try JSONDecoder().decode(ClientMessage.self, from: JSONSerialization.data(withJSONObject: value))
    }

    @Test func liveProcessUsesTheSameColumnAndVerticalRhythmAsTheArchive() throws {
        let workspace = PadWorkspace(defaults: UserDefaults(suiteName: "reply:\(UUID())")!)
        workspace.selection = "session:a"
        workspace.messages = try [message("user", type: "userMessage", role: nil), message("first"),
                                  message("a", type: "webSearch", role: nil),
                                  message("b", type: "commandExecution", role: nil)]
        let first = "message:first", tools = "process:run:a"
        #expect(workspace.progressRows["message:user"] == nil)
        #expect(workspace.progressRows["process:turn"]?.bottomInset(expanded: false) == 4)
        #expect(workspace.progressRows[first]?.guide == .lastNote)
        #expect(workspace.progressRows[first]?.spacingAfter == 0)
        #expect(workspace.progressRows[tools]?.spacingAfter == nil)
        #expect(workspace.progressRows[tools]?.guide == nil)

        workspace.messages.append(try message("second"))
        let group = try #require(workspace.progressRows[tools])
        #expect(workspace.progressRows[first]?.guide == .throughNote)
        #expect(group.guide == .through)
        #expect(group.spacingAfter == 0)
        #expect(group.bottomInset(expanded: false) == 0)
        #expect(group.bottomInset(expanded: true) == 12)
        #expect(workspace.progressRows["message:second"]?.guide == .lastNote)
        workspace.messages.append(try message("third"))
        #expect(workspace.progressRows["message:second"]?.bottomInset(expanded: false) == 12)
        #expect(workspace.progressRows["message:third"]?.guide == .lastNote)

        workspace.messages.append(try message("answer", role: "final_answer", status: "completed"))
        #expect(workspace.progressRows.isEmpty)
        #expect(workspace.processRows["process:turn"]?.steps.map(\.id) == ["first", "a", "b", "second", "third"])
        #expect(PadTimelineLayoutMetrics.noteWidth(lane: PadTimelineLayoutMetrics.laneWidth(viewportWidth: 393)) == 321)
        #expect(PadTimelineLayoutMetrics.noteWidth(lane: 900) == MessageBubbleWidthPolicy.maximumProcessWidth - 24)
    }

    @Test func ordinaryMessagesBreakLiveSpacingAndAreNeverDecorated() throws {
        let items = try [message("one"), message("answer", role: "final_answer"), message("two")]
        let rows = PadProgressRow.layout(items.map { ConversationEntry(kind: .message($0)) })
        #expect(rows["message:one"]?.spacingAfter == nil)
        #expect(rows["message:one"]?.guide == .lastNote)
        #expect(rows["message:answer"] == nil)
        #expect(rows["message:two"]?.spacingAfter == nil)
    }

    @Test func finishingAnExpandedRunPreservesTheAnchorWithoutReopeningHistory() throws {
        let workspace = PadWorkspace(defaults: UserDefaults(suiteName: "reply:\(UUID())")!)
        workspace.selection = "session:a"
        workspace.messages = try [message("old"), message("first", type: "commandExecution", role: nil),
                                  message("latest"), message("second", type: "mcpToolCall", role: nil)]
        let run = "process:run:second"
        #expect(workspace.resolveProcessDisclosureRowID(run) == run)
        #expect(workspace.resolveTimelineRowID(run) == run)
        workspace.messages.append(try message("final", role: "final_answer", status: "completed"))
        #expect(workspace.resolveTimelineRowID(run) == "process:turn")
        #expect(workspace.resolveProcessDisclosureRowID(run) == nil)
        #expect(workspace.processRows["process:turn"]?.steps.map(\.id) == ["old", "first", "latest", "second"])
    }

    @Test func commentaryInvalidatesCachedAnalysisWithoutChangingItsSource() throws {
        let workspace = PadWorkspace(defaults: UserDefaults(suiteName: "reply:\(UUID())")!)
        workspace.selection = "session:a"
        let thought = try message("thought", type: "reasoning", role: nil)
        let id = "process:run:thought"
        workspace.messages = [thought]
        #expect(workspace.processRows[id]?.steps.first?.state == .running)
        workspace.messages.append(try message("note"))
        #expect(workspace.processRows[id]?.steps.first?.state == .completed)
        #expect(workspace.activeProcessEntryID == "process:turn")
        workspace.messages.append(try message("next", type: "reasoning", role: nil))
        #expect(workspace.processRows[id]?.steps.first?.state == .completed)
        #expect(workspace.processRows["process:run:next"]?.steps.first?.state == .running)
    }

    @Test func lifecycleMetadataRefreshesUnchangedProcessPayload() throws {
        let workspace = PadWorkspace(defaults: UserDefaults(suiteName: "reply:\(UUID())")!)
        workspace.selection = "session:a"
        let tool = try message("tool", type: "mcpToolCall", role: nil)
        let streaming = try message("answer", role: "final_answer", date: "2026-10-31T00:00:10Z")
        workspace.messages = [tool, streaming]
        #expect(workspace.processPresentations["process:turn"]?.state == .running)
        let revision = workspace.tailDisplayRevision
        for (status, expected) in [("completed", ConversationProcessState.completed), ("failed", .failed), ("interrupted", .cancelled)] {
            workspace.messages = [tool, try message("answer", role: "final_answer", status: status,
                date: "2026-10-31T00:00:10.234Z")]
            #expect(workspace.processPresentations["process:turn"]?.state == expected)
            #expect(workspace.processRows["process:turn"]?.steps.map(\.id) == ["tool"])
            #expect(workspace.activeProcessEntryID == nil)
            #expect(workspace.processPresentations["process:turn"]?.duration == "9s")
        }
        #expect(workspace.tailDisplayRevision > revision)
    }

    @Test func commentaryHasCompleteDetailAndBookmarkFollowsItsArchive() throws {
        let defaults = UserDefaults(suiteName: "reply:\(UUID())")!
        let workspace = PadWorkspace(defaults: defaults)
        workspace.selection = "session:a"
        let old = try message("old"), latest = try message("latest")
        workspace.messages = [old, latest]
        #expect(workspace.displayEntries.map(\.id) == ["process:commentary:old", "message:old", "message:latest"])
        workspace.saveReadingPosition(.init(followsLatest: false, entryID: "message:latest", minY: -12),
            serverID: "server", deviceID: "device", sessionID: "session:a")
        workspace.messages.append(try message("final", role: "final_answer", status: "completed"))
        let bookmark = try #require(workspace.readingPosition(serverID: "server", deviceID: "device", sessionID: "session:a"))
        #expect(bookmark.entryID == "process:commentary:old")
        #expect(bookmark.sourceMessageID == "latest")
        #expect(bookmark.minY == -12)
        #expect(workspace.processRows["process:commentary:old"]?.steps.filter(\.isCommentary).map(\.id) == ["old", "latest"])
        #expect(workspace.processRows["process:commentary:old"]?.steps.map(\.detail) == [old.text, latest.text])
        workspace.selection = "session:b"
        #expect(workspace.timelineRowAliases.isEmpty)
        #expect(workspace.processReplyBounds.isEmpty)
        #expect(workspace.processRows.values.allSatisfy { !$0.steps.contains(where: \.isCommentary) })
    }

    @Test func commentaryOnlyIdentityTransfersToExistingToolCard() throws {
        let workspace = PadWorkspace(defaults: UserDefaults(suiteName: "reply:\(UUID())")!)
        workspace.selection = "session:a"
        let old = try message("old"), latest = try message("latest")
        workspace.messages = [old, latest]
        workspace.messages.append(try message("tool", type: "mcpToolCall", role: nil))
        #expect(workspace.resolveTimelineRowID("process:commentary:old") == "process:turn")
        let bookmark = PadTimelineReadingPosition(followsLatest: false, entryID: "process:commentary:old", minY: -20)
        #expect(bookmark.resolvingRowID(workspace.resolveTimelineRowID).entryID == "process:turn")
        workspace.messages.append(try message("newest"))
        #expect(workspace.resolveTimelineRowID("process:commentary:old") == "process:turn")
        #expect(bookmark.resolvingRowID { workspace.timelineRowAliases[$0] }.entryID == "process:turn")
    }

    @Test func oldBookmarkDecodesAndMissingIdentityDoesNotInventTarget() throws {
        let original = PadTimelineReadingPosition(followsLatest: false, entryID: "message:old", minY: 8)
        let data = try JSONEncoder().encode(original)
        let decoded = try JSONDecoder().decode(PadTimelineReadingPosition.self, from: data)
        #expect(decoded == original)
        #expect(decoded.sourceMessageID == nil)
        #expect(decoded.resolvingRowID { _ in nil } == original)
    }

    @Test func archivedCommentaryDoesNotEvictFormalHistoryFromWindow() throws {
        let workspace = PadWorkspace(defaults: UserDefaults(suiteName: "reply:\(UUID())")!)
        workspace.selection = "session:a"
        let user = try message("user", type: "userMessage", role: nil)
        let comments = try (0..<100).map { try message("comment:\($0)") }
        let final = try message("final", role: "final_answer", status: "completed")
        workspace.messages = [user] + comments + [final]
        #expect(workspace.displayEntries.count == 3)
        #expect(workspace.displayEntries.first?.id == "message:user")
        #expect(!workspace.hasHiddenDisplayHistory)
        #expect(workspace.processRows.values.first?.steps.count == 100)
    }
}
