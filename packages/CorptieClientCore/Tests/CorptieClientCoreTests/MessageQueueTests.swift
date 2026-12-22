import Foundation
import Testing
@testable import CorptieClientCore

struct MessageQueueTests {
    private func value(_ json: String) throws -> SyncValue {
        try JSONDecoder().decode(SyncValue.self, from: Data(json.utf8))
    }

    @MainActor @Test func resumeUsesTheObservedPauseAcrossAdmissionAndRejectsANewerStop() async throws {
        let queue = ClientMessageQueueState(sessionID: "session")
        var update = SessionViewUpdate(sessionID: queue.sessionID)
        update.messageQueue = .init(schemaVersion: 1, revision: 1, generation: 1, count: 0, paused: true)
        queue.receive(update)
        #expect(queue.pausedGeneration == nil) // A cached page cannot authorize a resume.
        update.status = .live
        queue.receive(update)
        let pause = try #require(queue.pausedGeneration)
        queue.accept(.init(schemaVersion: 1, revision: 2, generation: 1, count: 1, paused: true))
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1")!)
        let unused = ClientSessionAPI(transport: BackendTransport(endpoint: endpoint, data: { _ in
            Issue.record("A superseded pause must not issue a request")
            throw CancellationError()
        }, bytes: { _ in throw CancellationError() }))
        var preparations = 0
        try await queue.resume(generation: pause) {
            preparations += 1
            #expect(queue.isResuming)
            try await queue.resume(generation: pause) {
                Issue.record("Concurrent resume should be coalesced")
                return unused
            }
            queue.accept(.init(schemaVersion: 1, revision: 3, generation: 2, count: 1, paused: true))
            return unused
        }
        try await queue.resume(generation: pause) { preparations += 1; return unused }
        #expect(preparations == 1)
        #expect(!queue.isResuming && queue.pausedGeneration == 2)
        do {
            try await queue.resume(generation: 2) { throw URLError(.notConnectedToInternet) }
            Issue.record("The caller must be able to report an unconfirmed resume")
        } catch is URLError {}
        #expect(queue.resumeUnconfirmed && !queue.isResuming && queue.pausedGeneration == 2)
        queue.accept(.init(schemaVersion: 1, revision: 4, generation: 3, count: 1, paused: false))
        #expect(!queue.resumeUnconfirmed && queue.pausedGeneration == nil)
    }

    @Test func sharedQueueRequestsPageByIdentityAndResumeAnEmptyQueue() async throws {
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1:4311")!)
        let api = ClientSessionAPI(transport: BackendTransport(endpoint: endpoint, data: { request in
            let url = try #require(request.url)
            #expect(url.path.hasPrefix("/client/v1/sessions/session/"))
            let result: String
            switch (request.httpMethod, url.lastPathComponent) {
            case ("GET", "message-queue"):
                let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
                if query.isEmpty {
                    result = #"{"schemaVersion":1,"revision":2,"generation":0,"count":2,"paused":false,"items":[{"operationId":"b:1","text":"B","createdAt":"now","imageCount":0}],"next":"b:1"}"#
                } else {
                    #expect(query == [URLQueryItem(name: "after", value: "b:1")])
                    result = #"{"schemaVersion":1,"revision":2,"generation":0,"count":2,"paused":false,"items":[{"operationId":"c:2","text":"C","createdAt":"now","imageCount":1}]}"#
                }
            case ("POST", "cancel-queued-message"):
                let body = try JSONDecoder().decode([String: String].self, from: #require(request.httpBody))
                #expect(body == ["operationId": "b:1"])
                result = #"{"schemaVersion":1,"status":"cancelled"}"#
            case ("POST", "message-queue"):
                let body = try JSONDecoder().decode(SyncValue.self, from: #require(request.httpBody))
                let pause = body["paused"].flag
                #expect(body.fields == ["paused": .bool(pause), "generation": .number(pause ? 0 : 1)])
                result = pause
                    ? #"{"schemaVersion":1,"revision":3,"generation":1,"count":2,"paused":true}"#
                    : #"{"schemaVersion":1,"revision":6,"generation":2,"count":0,"paused":false}"#
            default: throw ClientConnectionError.invalidResponse
            }
            let response = try #require(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil,
                headerFields: ["Content-Type": "application/json"]))
            return (Data(result.utf8), response)
        }, bytes: { _ in throw CancellationError() }))
        let first = try await api.messageQueue(sessionId: "session")
        let rest = try await api.messageQueue(sessionId: "session", after: first.next)
        #expect((first.items + rest.items).map(\.id) == ["b:1", "c:2"])
        #expect(rest.next == nil)
        let paused = try await api.setMessageQueuePaused(sessionId: "session", paused: true, generation: first.summary.generation)
        try await api.cancelQueuedMessage(sessionId: "session", operationId: "b:1")
        // The peer cancels C while we still hold the same pause generation.
        let resumed = try await api.setMessageQueuePaused(sessionId: "session", paused: false, generation: paused.generation)
        #expect(!resumed.isVisible && resumed.generation == 2)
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
        {"type":"page","revision":"1","page":{"nextBefore":"failed","items":[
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
        #expect(projection.view.before == "other")
    }

    @Test func queueOnlyChangesKeepTheHistoryBufferAndPaginationCursor() throws {
        var projection = SessionSyncProjection(id: "session")
        projection.view.status = .live
        let rows = (0..<1000).map { #"{"id":"\#($0)","text":"history","type":"userMessage"}"# }.joined(separator: ",")
        let page = try value(#"{"type":"page","revision":"0","page":{"nextBefore":"first","items":[\#(rows)]}}"#)
        _ = try projection.apply(page, scope: "session")
        let prior = projection.view.messages
        let clock = ContinuousClock()
        var queueTime = Duration.zero
        for i in 1...200 {
            let delta = try value(#"""
            {"type":"delta","baseRevision":"\#(i-1)","revision":"\#(i)","changes":[{"revision":"\#(i)","ops":[
              {"op":"queue.update","messageQueue":{"schemaVersion":1,"revision":\#(i),"generation":1,"count":\#(i),"paused":true}}
            ]}]}
            """#)
            let started = clock.now
            _ = try projection.apply(delta, scope: "session")
            queueTime += started.duration(to: clock.now)
            #expect(projection.view.onlyQueueChanged(after: String(i-1)))
        }
        #expect(projection.view.before == "first")
        let reused = prior.withUnsafeBufferPointer { old in
            projection.view.messages.withUnsafeBufferPointer { $0.baseAddress == old.baseAddress }
        }
        #expect(reused)
        var messageTime = Duration.zero
        for i in 201...400 {
            let delta = try value(#"""
            {"type":"delta","baseRevision":"\#(i-1)","revision":"\#(i)","changes":[{"revision":"\#(i)","ops":[
              {"op":"message.upsert","messageId":"999","turnId":"t","text":"\#(i)","role":"user","phase":"final"}
            ]}]}
            """#)
            let started = clock.now
            _ = try projection.apply(delta, scope: "session")
            messageTime += started.duration(to: clock.now)
            #expect(!projection.view.onlyQueueChanged(after: String(i-1)))
        }
        #expect(projection.view.messages.count == 1000 && projection.view.messages.last?.text == "400")
        print("Projection 1000 rows, 200 updates each, excluding frame parsing: queue \(queueTime), upsert \(messageTime)")
    }

    @Test func previewPageValidatesIdentityVersionAndImageOnlyMessages() throws {
        let json = #"{"schemaVersion":1,"revision":8,"generation":1,"paused":true,"count":2,"items":[{"operationId":"b","text":"","createdAt":"now","imageCount":1},{"operationId":"c","text":"text","createdAt":"now","imageCount":0}]}"#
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
