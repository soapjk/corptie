import Foundation
import Testing
import CorptieClientCore
import CorptieConversation
@testable import CorptieMobileState

@MainActor
struct PadReplyNavigationTests {
    private func receipts(_ ids: [String]) throws -> ClientMessagePage {
        let items: [[String: Any]] = ids.enumerated().map { index, id in
            ["id": id, "turnId": id, "type": "automationEvent", "text": "", "automationName": "same",
             "automationId": String(index / 2), "automationEventType": "ScheduledSessionTaskCreated"]
        }
        let value: [String: Any] = ["schemaVersion": 2, "sessionId": "s", "revision": 1,
                                    "items": items, "hasEarlier": false]
        return try JSONDecoder().decode(ClientMessagePage.self, from: JSONSerialization.data(withJSONObject: value))
    }

    @Test func automationGapsFollowTheVisibleRowsAndStopAtTheGroupBoundary() throws {
        let workspace = PadWorkspace(defaults: UserDefaults(suiteName: "group-spacing-\(UUID())")!)
        workspace.selection = "s"
        workspace.messages = try receipts(["a", "b"]).items
        let header = "message:a", item = "automation-item:a"
        func row(_ id: String) throws -> PadAutomationRows.Child {
            try #require(workspace.automationRows.byID[id])
        }
        #expect(try row(header).spacingAfter == nil)
        workspace.toggleAutomation(header)
        #expect(try row(header).spacingAfter == 0)
        #expect(try row(header).guide == .header)
        #expect(try row(item).guide == .lastNote)
        #expect(try row(item).spacingAfter == nil)
        workspace.toggleAutomation(item)
        #expect(try row(item).spacingAfter == 0)
        #expect(try row("automation-record:b").spacingAfter == 6)
        #expect(try row("automation-record:a").spacingAfter == nil)
        workspace.toggleAutomation(item)
        #expect(try row(item).spacingAfter == nil)
        workspace.messages = try receipts(["a", "b", "c", "d"]).items
        #expect(try row(item).guide == .throughNote)
        #expect(try row(item).spacingAfter == 0)
        #expect(try row("automation-item:c").spacingAfter == nil)
        workspace.toggleAutomation(header)
        #expect(try row(header).spacingAfter == nil)
        #expect(try row(header).guide == nil)
    }

    @Test func groupedReceiptsStayBoundToTheSessionAndNavigationRevealsTheOriginal() throws {
        let workspace = PadWorkspace(defaults: UserDefaults(suiteName: "groups-\(UUID().uuidString)")!)
        workspace.selection = "s"
        let records = try receipts(["a", "b", "c", "d", "e", "f"])
        workspace.messages = records.items
        #expect(workspace.displayEntries.map(\.id) == ["message:a"])
        #expect(workspace.resolveTimelineRowID("message:f") == "message:a")
        #expect(workspace.automationRows.ids["message:a"] == ["message:a"])
        workspace.toggleAutomation("message:a")
        #expect(workspace.automationRows.ids["message:a"]?.count == 4)
        workspace.toggleAutomation("automation-item:c")
        #expect(workspace.automationRows.byID["automation-record:d"]?.row.expanded == true)
        workspace.selection = "other"
        workspace.messages = records.items
        #expect(workspace.automationRows.ids["message:a"] == ["message:a"])
        workspace.selection = "s"
        #expect(workspace.automationRows.byID["automation-record:d"]?.row.expanded == true)
        workspace.toggleAutomation("message:a")
        #expect(workspace.resolveTimelineRowID("automation-record:d") == "message:a")
        let target = workspace.showNavigationWindow(records, target: "f")
        #expect(target == "automation-record:f")
        #expect(workspace.automationRows.byID["automation-record:f"]?.row.expanded == true)
        #expect(workspace.messages == records.items)
    }

    @Test func groupingHappensBeforeMobileHistoryWindowingAndTailUpdates() throws {
        let workspace = PadWorkspace(defaults: UserDefaults(suiteName: "groups-\(UUID().uuidString)")!)
        workspace.selection = "s"
        let records = try receipts((0..<100).map { "a\($0)" }).items
        workspace.messages = try page(["body"]).items + records
        #expect(workspace.displayEntries.map(\.id) == ["message:body", "message:a0"])
        #expect(!workspace.hasHiddenDisplayHistory)
        #expect(workspace.automationRows.byID.count == 1)
        let revision = workspace.tailDisplayRevision
        var updated = workspace.messages
        updated[2].automationRunStatus = "failed"
        workspace.messages = updated
        #expect(workspace.tailDisplayRevision > revision)
        #expect(workspace.automationRows.byID["message:a0"]?.row.alerts.count == 1)
        workspace.toggleAutomation("message:a0")
        workspace.toggleAutomation("automation-item:a0")
        let opened = workspace.automationRows.ids
        workspace.messages = updated + [ClientMessage(id: "tail", text: "new body")]
        #expect(workspace.automationRows.ids == opened)
        #expect(workspace.automationRows.byID["automation-record:a1"]?.row.expanded == true)
        updated[2].automationRunStatus = "completed"
        workspace.messages = updated + [ClientMessage(id: "tail", text: "longer body")]
        #expect(workspace.automationRows.byID["message:a0"]?.row.alerts.isEmpty == true)
        workspace.messages = Array(updated.prefix(2))
        #expect(workspace.automationRows.ids.isEmpty)
        #expect(workspace.automationRows.byID.isEmpty)
    }

    private func page(_ ids: [String], cursor: String? = nil) throws -> ClientMessagePage {
        var value: [String: Any] = ["schemaVersion": 2, "sessionId": "s", "revision": 10,
            "items": ids.map { ["id": $0, "type": "userMessage", "text": $0] }, "hasEarlier": cursor != nil]
        if let cursor { value["nextBefore"] = cursor }
        return try JSONDecoder().decode(ClientMessagePage.self, from: JSONSerialization.data(withJSONObject: value))
    }

    @Test func aroundWindowDoesNotMergeAcrossGapOrOverwriteLiveRevision() throws {
        let defaults = UserDefaults(suiteName: "navigation-\(UUID().uuidString)")!
        let workspace = PadWorkspace(defaults: defaults)
        workspace.selection = "s"
        workspace.messages = try page(["live:1", "live:2"]).items
        workspace.before = "live:cursor"
        workspace.lastTimelineRevision = 50
        #expect(workspace.showNavigationWindow(try page(["old:1", "q", "old:2"], cursor: "old:cursor"), target: "q") == "message:q")
        #expect(workspace.visibleMessages.map(\.id) == ["old:1", "q", "old:2"])
        #expect(workspace.messages.map(\.id) == ["live:1", "live:2"])
        #expect(workspace.lastTimelineRevision == 50)
        #expect(workspace.historyRequestCursor == "old:cursor")
        // Live stream/snapshot changes remain resident without moving history.
        workspace.applyLatestWindow(try page(["live:1", "live:2", "stream:fixed"]).items,
            cursor: "live:new-cursor", revision: 51)
        #expect(workspace.visibleMessages.map(\.id) == ["old:1", "q", "old:2"])
        workspace.returnToLatestMessages()
        #expect(workspace.visibleMessages.map(\.id) == ["live:1", "live:2", "stream:fixed"])
        #expect(workspace.historyRequestCursor == "live:new-cursor")
        #expect(workspace.lastTimelineRevision == 51)
    }

    @Test func invalidWindowDoesNotReplaceHistoryAndSessionSwitchClearsIt() throws {
        let workspace = PadWorkspace(defaults: UserDefaults(suiteName: "navigation-\(UUID().uuidString)")!)
        workspace.selection = "s"
        #expect(workspace.showNavigationWindow(try page(["q"]), target: "q") != nil)
        #expect(workspace.showNavigationWindow(try page(["other"]), target: "q") == nil)
        #expect(workspace.visibleMessages.map(\.id) == ["q"])
        workspace.clearSelectionState()
        #expect(workspace.displayEntries.isEmpty)
        #expect(workspace.showNavigationWindow(try page(["q"]), target: "q") != nil)
        workspace.selection = "s2"
        #expect(!workspace.isNavigatingHistory)
        #expect(workspace.navigationMessages == nil)
    }
}
