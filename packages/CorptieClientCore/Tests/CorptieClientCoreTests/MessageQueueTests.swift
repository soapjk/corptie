import Foundation
import Testing
@testable import CorptieClientCore

struct MessageQueueTests {
    private func value(_ json: String) throws -> SyncValue {
        try JSONDecoder().decode(SyncValue.self, from: Data(json.utf8))
    }

    @MainActor @Test func revisionsSurviveReplayAndOnlyStartedRowsReachBothClients() throws {
        let initial = try value(#"""
        {"type":"page","revision":"1","page":{"nextBefore":"old","items":[
            {"id":"A","type":"userMessage","text":"A"},
            {"id":"approval","type":"approval","text":"pending"},
            {"id":"unknown","type":"userMessage","text":"old","userMessageStatus":"unknown"}],
            "messageQueue":{"schemaVersion":1,"revision":1,"generation":0,"count":2,"paused":false}}}
        """#)
        var projection = SessionSyncProjection(id: "session")
        projection.view.status = .live
        _ = try projection.apply(initial, scope: "session")
        let state = ClientMessageQueueState(sessionID: "session")
        let other = ClientMessageQueueState(sessionID: "other")
        state.receive(projection.view)
        other.receive(projection.view)
        #expect(other.summary == nil)
        #expect(state.summary?.count == 2)
        let before = try #require(state.summary)
        let pause = try value(#"""
        {"type":"delta","baseRevision":"1","revision":"2","changes":[{"revision":"2","ops":[
            {"op":"queue.update","hiddenItemId":"B","messageQueue":{"schemaVersion":1,"revision":4,"generation":1,"count":2,"paused":true}}
        ]}]}
        """#)
        _ = try projection.apply(pause, scope: "session")
        #expect(projection.view.onlyQueueChanged(after: "1"))
        #expect(!projection.view.onlyQueueChanged(after: "0"))
        state.receive(projection.view)
        state.accept(before)
        #expect(state.summary?.paused == true)
        var restored = try SessionSyncProjection(checkpoint: #require(projection.checkpoint))
        #expect(restored.view.messageQueue == state.summary)
        #expect(restored.view.before == "old")
        #expect(restored.view.messages.map(\.id) == ["A", "approval", "unknown"])
        let start = try value(#"""
        {"type":"delta","baseRevision":"2","revision":"3","changes":[{"revision":"3","ops":[
            {"op":"queue.update","messageQueue":{"schemaVersion":1,"revision":7,"generation":2,"count":0,"paused":false}},
            {"op":"message.upsert","messageId":"C","turnId":"c","text":"same","role":"user","phase":"final"},
            {"op":"message.upsert","messageId":"D","turnId":"d","text":"same","role":"user","phase":"final"}
        ]}]}
        """#)
        _ = try projection.apply(start, scope: "session")
        _ = try restored.apply(start, scope: "session")
        let duplicate = try restored.apply(start, scope: "session")
        #expect(!duplicate)
        #expect(!projection.view.onlyQueueChanged(after: "2"))
        #expect(projection.view.messages.map(\.id) == ["A", "approval", "unknown", "C", "D"])
        #expect(restored.view.messages.map(\.id) == projection.view.messages.map(\.id))
        state.receive(projection.view)
        #expect(state.summary?.isVisible == false)
        projection.view.status = .authenticationRequired
        state.receive(projection.view)
        #expect(!state.live && state.summary == nil)
    }

    @Test func visibleFailureReturnsToQueueOnlyWithExplicitIdentity() throws {
        var projection = SessionSyncProjection(id: "session")
        projection.view.status = .live
        let frame = try value(#"""
        {"type":"page","revision":"1","page":{"items":[
          {"id":"failed","type":"userMessage","text":"a","status":"failed"},
          {"id":"other","type":"userMessage","text":"a","status":"paused"}]}}
        """#)
        _ = try projection.apply(frame, scope: "session")
        let retry = try value(#"""
        {"type":"delta","baseRevision":"1","revision":"2","changes":[{"revision":"2","ops":[
          {"op":"queue.update","hiddenItemId":"failed","messageQueue":{"schemaVersion":1,"revision":1,"generation":1,"count":1,"paused":true}}
        ]}]}
        """#)
        _ = try projection.apply(retry, scope: "session")
        #expect(!projection.view.onlyQueueChanged(after: "1"))
        #expect(projection.view.messages.map(\.id) == ["other"])
    }

    @Test func queueOnlyChangesKeepTheHistoryBufferAndPaginationCursor() throws {
        var projection = SessionSyncProjection(id: "session")
        projection.view.status = .live
        let rows = (0..<1000).map { #"{"id":"\#($0)","text":"history","type":"userMessage"}"# }.joined(separator: ",")
        let page = try value(#"{"type":"page","revision":"0","page":{"nextBefore":"first","items":[\#(rows)]}}"#)
        _ = try projection.apply(page, scope: "session")
        let prior = projection.view.messages
        for i in 1...200 {
            let delta = try value(#"""
            {"type":"delta","baseRevision":"\#(i-1)","revision":"\#(i)","changes":[{"revision":"\#(i)","ops":[
              {"op":"queue.update","messageQueue":{"schemaVersion":1,"revision":\#(i),"generation":1,"count":\#(i),"paused":true}}
            ]}]}
            """#)
            _ = try projection.apply(delta, scope: "session")
            #expect(projection.view.onlyQueueChanged(after: String(i-1)))
        }
        #expect(projection.view.before == "first")
        let reused = prior.withUnsafeBufferPointer { old in
            projection.view.messages.withUnsafeBufferPointer { $0.baseAddress == old.baseAddress }
        }
        #expect(reused)
    }

    @Test func previewPageValidatesIdentityVersionAndImageOnlyMessages() throws {
        let json = #"{"schemaVersion":1,"revision":8,"generation":1,"paused":true,"count":2,"items":[{"taskId":"b","text":"","createdAt":"now","imageCount":1},{"taskId":"c","text":"text","createdAt":"now","imageCount":0}]}"#
        let page = try value(json).decode(ClientMessageQueuePage.self)
        #expect(page.items.first?.imageCount == 1)
        #expect(page.items.first?.text == "")
        #expect(throws: ClientConnectionError.self) {
            try value(json.replacingOccurrences(of: #""c""#, with: #""b""#)).decode(ClientMessageQueuePage.self)
        }
        #expect(throws: ClientConnectionError.self) {
            try value(json.replacingOccurrences(of: "schemaVersion\":1", with: "schemaVersion\":2")).decode(ClientMessageQueuePage.self)
        }
        let empty = try value(#"{"schemaVersion":1,"revision":9,"generation":1,"count":0,"paused":true}"#)
        let summary = try empty.decode(ClientMessageQueueSummary.self)
        #expect(summary.isVisible)
    }
}
