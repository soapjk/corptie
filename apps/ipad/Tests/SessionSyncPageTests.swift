import Foundation
import Testing
import CorptieClientCore
#if canImport(CorptieMac)
@testable import CorptieMac
#else
@testable import CorptieMobileState
#endif

/// Both application packages compile this suite. Use the public socket seam
/// and the page's actual observation task, including its cancellation path.
@Suite(.serialized) @MainActor
struct SessionSyncPageTests {
    #if !canImport(CorptieMac)
    @Test(.timeLimit(.minutes(1)))
    func onlyCaughtUpEmptyPageCanShowNoMessages() async throws {
        let id = "empty-\(UUID().uuidString)"
        let socket = PageSocket(fixture: .object(["empty": .bool(true)]))
        let client = SessionSyncClient(connect: { socket }, history: { _, _ in throw CancellationError() })
        let defaults = try #require(UserDefaults(suiteName: id))
        defer { defaults.removePersistentDomain(forName: id) }
        let workspace = PadWorkspace(defaults: defaults)
        workspace.selection = id
        let connection = PadConnection()
        connection.connected = true
        let observation = Task { await workspace.observeSessionPage(connection, id: id, client: client) }
        defer { observation.cancel() }
        var entries = socket.subscriptions.stream.makeAsyncIterator()
        let next = await entries.next()
        let subscription = try #require(next)
        for _ in 0..<200 where workspace.syncPageRevision == nil {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(workspace.syncPageRevision == "0")
        #expect(workspace.emptyTimelinePresentation(connected: true).title == "正在同步消息…")
        try socket.caughtUp(subscription, revision: "0")
        for _ in 0..<200 where workspace.syncStatus != .live {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(workspace.emptyTimelinePresentation(connected: true).title == "暂无消息")
        await client.shutdown()
    }
    #endif

    @Test(.timeLimit(.minutes(1)))
    func incompatibleHostEndsLoadingWithoutAnEmptyPage() async throws {
        let id = "incompatible-\(UUID().uuidString)"
        let socket = PageSocket(fixture: .object(["missingInteractionVersion": .bool(true)]))
        let client = SessionSyncClient(connect: { socket }, history: { _, _ in throw CancellationError() })
        let reason = try #require(SessionSyncStatus.protocolUnsupported.pageLoadError)
        #if canImport(CorptieMac)
        let store = AppStateStore()
        let backend = BackendClient(appState: store)
        let session = TaskSession(id: id, title: "Sync", agent: "Fixture", roleId: nil, status: .running,
            progress: 0, summary: "", suggestedOptions: nil, suggestedPrompt: nil, activityStatus: nil,
            updatedAt: "2026-11-30T00:00:00Z", accent: .cyan, archived: false, pinned: false,
            sortOrder: nil, capabilities: nil, external: nil)
        store.acceptCreatedSession(session)
        let state = SessionTimelineRepository.shared.state(for: id)
        defer { SessionTimelineRepository.shared.remove(id) }
        await backend.observeSessionPage(session, client: client)
        #expect(state.loadError == reason)
        #expect(state.syncRevision == nil)
        #else
        let defaults = try #require(UserDefaults(suiteName: id))
        defer { defaults.removePersistentDomain(forName: id) }
        let workspace = PadWorkspace(defaults: defaults)
        let connection = PadConnection()
        connection.connected = true
        workspace.selection = id
        #expect(workspace.emptyTimelinePresentation(connected: true).title == "正在同步消息…")
        await workspace.observeSessionPage(connection, id: id, client: client)
        #expect(!workspace.selectedTimelineReady)
        #expect(!workspace.isLoadingDetail)
        #expect(workspace.emptyTimelinePresentation(connected: true).title == reason)
        workspace.selection = "another"
        #expect(workspace.emptyTimelinePresentation(connected: true).title == "正在同步消息…")
        #endif
        await client.shutdown()
    }

    #if canImport(CorptieMac)
    @Test func syncMessageRetainsHandlersAndReplyAssociation() throws {
        let data = Data(#"{"id":"message","type":"userMessage","text":"work","clientMessageId":"client","messageHandlers":[{"id":"child","title":"Worker","state":"running"}],"replyAssociation":{"replyToMessageId":"original"}}"#.utf8)
        let message = try JSONDecoder().decode(ClientMessage.self, from: data)
        let item = CodexThreadItem(syncMessage: message)
        #expect(item.clientMessageId == "client")
        #expect(item.messageHandlers == message.messageHandlers)
        #expect(item.messageHandlers?.first?.id == "child")
        #expect(item.renderedReplyAssociation == message.replyAssociation)
        #expect(item.renderedReplyAssociation != nil)
    }
    #endif

    @Test(.timeLimit(.minutes(1)))
    func cancellationOvertakesHistoryAndOnlyStartedMessagesRefreshThePage() async throws {
        let id = "queue-\(UUID().uuidString)"
        let socket = PageSocket(fixture: .object([
            "initial": .object(["sessionId": .string(id), "revision": .string("1"),
                                "activeTurnId": .string("t7"), "nextBefore": .string("prompt-t7")]),
            "expect": .object(["revision": .string("1")])
        ]))
        let loading = AsyncStream<Void>.makeStream()
        let release = AsyncStream<Void>.makeStream()
        defer { release.continuation.finish() }
        let client = SessionSyncClient(connect: { socket }, history: { session, cursor in
            #expect(session == id && cursor == "prompt-t7")
            loading.continuation.finish()
            for await _ in release.stream {}
            let data = Data(#"""
            {"schemaVersion":1,"sessionId":"\#(id)","hasEarlier":false,"items":[
              {"id":"older","type":"userMessage","text":"old"},
              {"id":"B","type":"userMessage","text":"retry","status":"failed"}]}
            """#.utf8)
            return try JSONDecoder().decode(ClientMessagePage.self, from: data)
        })
        #if canImport(CorptieMac)
        let store = AppStateStore()
        let backend = BackendClient(appState: store)
        let session = TaskSession(id: id, title: "Queue", agent: "Fixture", roleId: nil, status: .running,
            progress: 0, summary: "", suggestedOptions: nil, suggestedPrompt: nil, activityStatus: nil,
            updatedAt: "2026-11-30T00:00:00Z", accent: .cyan, archived: false, pinned: false,
            sortOrder: nil, capabilities: nil, external: nil)
        store.acceptCreatedSession(session)
        let state = SessionTimelineRepository.shared.state(for: id)
        defer { SessionTimelineRepository.shared.remove(id) }
        let observation = Task { await backend.observeSessionPage(session, client: client) }
        let queue = state.messageQueue
        let revision = { state.syncRevision }
        let listRevision = { state.presentationRevision }
        let rows = { state.detail?.items.map(\.id) ?? [] }
        #else
        let name = "page-tests-\(id)"
        let defaults = try #require(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        let workspace = PadWorkspace(defaults: defaults)
        workspace.selection = id
        let connection = PadConnection()
        connection.connected = true
        let observation = Task { await workspace.observeSessionPage(connection, id: id, client: client) }
        let queue = workspace.messageQueue
        let revision = { workspace.syncPageRevision }
        let listRevision = { workspace.messageRevision }
        let rows = { workspace.visibleMessages.map(\.id) }
        #endif
        defer { observation.cancel() }
        func waitForPage(_ expected: String, _ ids: [String]) async throws {
            for _ in 0..<200 where !queue.live || revision() != expected || rows() != ids {
                try await Task.sleep(for: .milliseconds(10))
            }
            try #require(queue.live && revision() == expected)
            #expect(rows() == ids)
        }
        try await waitForPage("1", ["prompt-t7"])
        var subscriptions = socket.subscriptions.stream.makeAsyncIterator()
        let subscription = try #require(await subscriptions.next())
        #if canImport(CorptieMac)
        let handle = try #require(state.historyHandles.values.first)
        #else
        let handle = try #require(workspace.syncHandle)
        let tail = workspace.tailDisplayRevision
        #endif
        let history = Task { try await handle.loadEarlier(before: "prompt-t7") }
        for await _ in loading.stream {}
        let original = listRevision()
        for (r, count, paused) in [(2, 2, false), (3, 2, true), (4, 1, true)] {
            try socket.delta(subscription, revision: r, ops: #"""
            {"op":"queue.update","hiddenItemId":"B","messageQueue":{"schemaVersion":1,
             "revision":\#(r),"generation":\#(paused ? 1 : 0),"count":\#(count),"paused":\#(paused)}}
            """#)
            try await waitForPage(String(r), ["prompt-t7"])
            #expect(queue.summary?.count == count && queue.summary?.paused == paused)
            #expect(listRevision() == original)
        }
        #if !canImport(CorptieMac)
        #expect(workspace.tailDisplayRevision == tail)
        #endif
        release.continuation.finish()
        _ = try await history.value
        try await waitForPage("4", ["older", "prompt-t7"])
        let start = #"{"op":"message.upsert","messageId":"C","turnId":"t8","role":"user","phase":"final","text":"retry"}"#
        try socket.delta(subscription, revision: 5, ops: #"""
        {"op":"turn.finish","turnId":"t7","outcome":"stopped","finalMessageIds":[]},
        {"op":"queue.update","messageQueue":{"schemaVersion":1,"revision":5,"generation":2,"count":0,"paused":false}},
        \#(start)
        """#)
        try await waitForPage("5", ["older", "prompt-t7", "C"])
        try socket.delta(subscription, revision: 6, ops: start)
        try await waitForPage("6", ["older", "prompt-t7", "C"])
        #expect(queue.summary?.isVisible == false)
        #if canImport(CorptieMac)
        let other = SessionTimelineRepository.shared.state(for: id + "-other")
        defer { SessionTimelineRepository.shared.remove(id + "-other") }
        #expect(other.messageQueue.summary == nil && other.detail == nil)
        #else
        #expect(workspace.displayEntries.filter { $0.id == "message:C" }.count == 1)
        workspace.selection = id + "-other"
        #expect(workspace.messageQueue.summary == nil && workspace.visibleMessages.isEmpty)
        #endif
        observation.cancel()
        await observation.value
        await client.shutdown()
    }

    #if !canImport(CorptieMac)
    private func waitUntil(_ ready: () -> Bool) async throws {
        for _ in 0..<200 where !ready() {
            try await Task.sleep(for: .milliseconds(10))
        }
        let reached = ready()
        try #require(reached)
    }

    @Test(.timeLimit(.minutes(1)))
    func catchUpShowsBatchedRepliesBeforeReadyWithoutRestartingComposerReads() async throws {
        let id = "catch-up-\(UUID().uuidString)"
        let socket = PageSocket(session: id)
        let client = SessionSyncClient(connect: { socket }, history: { _, _ in
            Issue.record("Opening the tail must not fetch history")
            throw CancellationError()
        })
        let workspace = PadWorkspace()
        workspace.selection = id
        let connection = PadConnection()
        connection.connected = true
        let observation = Task { await workspace.observeSessionPage(connection, id: id, client: client) }
        defer { observation.cancel() }
        var subscriptions = socket.subscriptions.stream.makeAsyncIterator()
        let subscription = try #require(await subscriptions.next())
        try await waitUntil { workspace.syncPageRevision == "1" }
        try #require(workspace.messages.map(\.id) == ["prompt-t7"])
        let first = workspace.messageRevision
        let key = workspace.presentationReadKey(connection)
        let usage = workspace.usageReadKey(connection)
        for revision in 2...49 {
            try socket.delta(subscription, revision: revision, ops: #"""
            {"op":"message.upsert","messageId":"m\#(revision)","turnId":"t7","role":"assistant","phase":"final","text":"row \#(revision)"},
            {"op":"queue.update","messageQueue":{"schemaVersion":1,"revision":\#(revision),"generation":1,"count":1,"paused":false}}
            """#)
            // Prove that the observer has consumed each burst. Neither the
            // reply nor subsequent changes may depend on a final caughtUp.
            if revision % 8 == 1 {
                try await waitUntil { workspace.messageQueue.summary?.revision == revision }
            }
            if revision == 2 || revision == 25 || revision == 49 {
                try await waitUntil { workspace.syncPageRevision == String(revision) }
                #expect(workspace.displayEntryByID["message:m\(revision)"]?.messageItems.first?.text == "row \(revision)")
                #expect(workspace.syncStatus == .synchronizing)
                #expect(workspace.syncExecutionStatus == "running")
                #expect(!workspace.messageQueue.live)
                #expect(!workspace.selectedTimelineIsAuthoritative(connection))
            }
        }
        #expect(workspace.messageRevision - first < 48)
        #expect(workspace.messages.map(\.id) == ["prompt-t7"] + (2...49).map { "m\($0)" })
        #expect(workspace.presentationReadKey(connection) == key)
        #expect(workspace.usageReadKey(connection) == usage)
        try socket.delta(subscription, revision: 50, ops:
            #"{"op":"turn.finish","turnId":"t7","outcome":"succeeded","finalMessageIds":["m49"]}"#)
        try await waitUntil { workspace.syncPageRevision == "50" }
        #expect(workspace.syncActiveTurnID == nil)
        #expect(workspace.syncExecutionStatus == "completed")
        #expect(workspace.messages.first?.userMessageStatus == "consumed")
        #expect(workspace.activeProcessEntryID == nil)
        #expect(workspace.displayEntries.last?.id == "message:m49")
        #expect(workspace.usageReadKey(connection) != usage)
        #expect(workspace.presentationReadKey(connection) == key)
        let rendered = workspace.messageRevision
        try socket.caughtUp(subscription, revision: "50")
        try await waitUntil { workspace.syncStatus == .live }
        #expect(workspace.messageQueue.live)
        #expect(workspace.selectedTimelineIsAuthoritative(connection))
        #expect(workspace.messageRevision == rendered)
        await client.shutdown()
    }

    @Test(.timeLimit(.minutes(1)))
    func returningToCachedTurnIgnoresOldObserverAndOlderCheckpoint() async throws {
        let id = "resident-\(UUID().uuidString)"
        let first = PageSocket(session: id, revision: "10")
        let original = SessionSyncClient(connect: { first }, history: { _, _ in throw CancellationError() })
        let connection = PadConnection()
        connection.connected = true
        let workspace = PadWorkspace()
        workspace.selection = id
        let old = Task { await workspace.observeSessionPage(connection, id: id, client: original) }
        defer { old.cancel() }
        var initial = first.subscriptions.stream.makeAsyncIterator()
        let slot = try #require(await initial.next())
        try await waitUntil { workspace.syncPageRevision == "10" }
        let turn = try #require(workspace.syncTurn)
        workspace.selection = "other"
        #expect(workspace.syncExecutionStatus == nil && workspace.displayEntries.isEmpty)
        workspace.selection = id
        #expect(workspace.syncExecutionStatus == "running")
        #expect(workspace.syncTurn == turn)
        #expect(workspace.messages.first?.userMessageStatus == "processing")
        #expect(!workspace.stopControlEnabled(connection))
        #expect(!workspace.messageQueue.live)
        try first.delta(slot, revision: 11, ops:
            #"{"op":"message.upsert","messageId":"stale","turnId":"t7","role":"assistant","phase":"partial","text":"old observer"}"#)
        await old.value
        #expect(workspace.syncPageRevision == "10")
        await original.shutdown()

        let socket = PageSocket(session: id, revision: "8")
        let client = SessionSyncClient(connect: { socket }, history: { _, _ in throw CancellationError() })
        let observation = Task { await workspace.observeSessionPage(connection, id: id, client: client) }
        defer { observation.cancel() }
        var subscriptions = socket.subscriptions.stream.makeAsyncIterator()
        let subscription = try #require(await subscriptions.next())
        try socket.delta(subscription, revision: 9, ops: #"""
            {"op":"message.upsert","messageId":"obsolete","turnId":"t7","role":"assistant","phase":"partial","text":"older"},
            {"op":"queue.update","messageQueue":{"schemaVersion":1,"revision":9,"generation":1,"count":0,"paused":false}}
            """#)
        try await waitUntil { workspace.messageQueue.summary?.revision == 9 }
        #expect(workspace.syncPageRevision == "10")
        #expect(workspace.messages.map(\.id) == ["prompt-t7"])
        try socket.delta(subscription, revision: 10, ops:
            #"{"op":"timeline.delete","itemId":"obsolete"}"#)
        try socket.delta(subscription, revision: 11, ops: #"""
            {"op":"message.upsert","messageId":"reply","turnId":"t7","role":"assistant","phase":"final","text":"ready"},
            {"op":"turn.finish","turnId":"t7","outcome":"succeeded","finalMessageIds":["reply"]}
            """#)
        try await waitUntil { workspace.syncPageRevision == "11" }
        #expect(workspace.syncStatus == .synchronizing)
        #expect(workspace.syncExecutionStatus == "completed")
        #expect(workspace.displayEntries.map(\.id) == ["message:prompt-t7", "message:reply"])
        #expect(workspace.displayEntryByID["message:reply"]?.messageItems.first?.text == "ready")
        await client.shutdown()
    }

    @Test(.timeLimit(.minutes(1)))
    func reconnectDisplaysCommittedTextWhileWaitingForCaughtUp() async throws {
        let id = "reconnect-\(UUID().uuidString)"
        let first = PageSocket(session: id, holdCatchUp: false)
        let second = PageSocket(session: id)
        let sockets = AsyncStream<PageSocket>.makeStream()
        sockets.continuation.yield(first)
        sockets.continuation.yield(second)
        sockets.continuation.finish()
        let client = SessionSyncClient(connect: {
            var iterator = sockets.stream.makeAsyncIterator()
            guard let socket = await iterator.next() else { throw CancellationError() }
            return socket
        }, history: { _, _ in throw CancellationError() })
        let connection = PadConnection()
        connection.connected = true
        let workspace = PadWorkspace()
        workspace.selection = id
        let observation = Task { await workspace.observeSessionPage(connection, id: id, client: client) }
        defer { observation.cancel() }
        try await waitUntil { workspace.syncStatus == .live }
        first.close()
        try await waitUntil { workspace.syncStatus == .reconnecting }
        await client.resume()
        var subscriptions = second.subscriptions.stream.makeAsyncIterator()
        let subscription = try #require(await subscriptions.next())
        try second.delta(subscription, revision: 2, ops:
            #"{"op":"message.upsert","messageId":"reply","turnId":"t7","role":"assistant","phase":"partial","text":"part"}"#)
        try await waitUntil { workspace.syncPageRevision == "2" }
        #expect(workspace.syncStatus == .reconnecting)
        #expect(!workspace.messageQueue.live)
        #expect(workspace.displayEntryByID["message:reply"]?.messageItems.first?.text == "part")
        try second.delta(subscription, revision: 3, ops: #"""
            {"op":"message.append","messageId":"reply","turnId":"t7","baseContentRevision":"2","contentRevision":"3","text":" two"},
            {"op":"queue.update","messageQueue":{"schemaVersion":1,"revision":3,"generation":1,"count":0,"paused":false}}
            """#)
        try await waitUntil { workspace.messageQueue.summary?.revision == 3 }
        try second.caughtUp(subscription, revision: "3")
        try await waitUntil { workspace.syncStatus == .live }
        #expect(workspace.displayEntryByID["message:reply"]?.messageItems.first?.text == "part two")
        try second.delta(subscription, revision: 4, ops:
            #"{"op":"message.append","messageId":"reply","turnId":"t7","baseContentRevision":"3","contentRevision":"4","text":" live"}"#)
        try await waitUntil { workspace.syncPageRevision == "4" }
        // A scheduled replay must never replace a newer live edit.
        try await Task.sleep(for: .milliseconds(100))
        #expect(workspace.displayEntryByID["message:reply"]?.messageItems.first?.text == "part two live")
        #expect(workspace.displayEntries.filter { $0.id == "message:reply" }.count == 1)
        await client.shutdown()
    }

    @Test(.timeLimit(.minutes(1)), arguments: ["SYNC_UNAVAILABLE", "ACCESS_REVOKED"])
    func pendingCatchUpRespectsSubscriptionFailureAndRevocation(code: String) async throws {
        let id = "failure-\(UUID().uuidString)"
        let socket = PageSocket(session: id)
        let client = SessionSyncClient(connect: { socket }, history: { _, _ in throw CancellationError() })
        let connection = PadConnection()
        connection.connected = true
        let workspace = PadWorkspace()
        workspace.selection = id
        let observation = Task { await workspace.observeSessionPage(connection, id: id, client: client) }
        defer { observation.cancel() }
        var subscriptions = socket.subscriptions.stream.makeAsyncIterator()
        let subscription = try #require(await subscriptions.next())
        try await waitUntil { workspace.syncPageRevision == "1" }
        try socket.delta(subscription, revision: 2, ops: #"""
            {"op":"message.upsert","messageId":"reply","turnId":"t7","role":"assistant","phase":"partial","text":"committed"},
            {"op":"queue.update","messageQueue":{"schemaVersion":1,"revision":2,"generation":1,"count":0,"paused":false}}
            """#)
        try await waitUntil { workspace.messageQueue.summary?.revision == 2 }
        try socket.fail(subscription, code: code)
        await observation.value
        #expect(!workspace.messageQueue.live)
        if code == "ACCESS_REVOKED" {
            #expect(workspace.syncPageRevision == nil && workspace.syncExecutionStatus == nil)
            #expect(workspace.messages.isEmpty && workspace.displayEntries.isEmpty)
        } else {
            #expect(workspace.syncStatus == .failed(code))
            #expect(workspace.syncPageRevision == "2")
            #expect(workspace.displayEntryByID["message:reply"]?.messageItems.first?.text == "committed")
        }
        await client.shutdown()
    }
    #endif

    @Test(arguments: ["final-body-and-terminal", "old-terminal-preserves-active-turn", "quota-error-without-text"])
    func pageCommitsBodyAndExecutionTogether(name: String) async throws {
        let fixture = try PageSocket.fixture(name)
        let socket = PageSocket(fixture: fixture)
        let client = SessionSyncClient(connect: { socket }, history: { _, _ in
            Issue.record("A live commit requested a history page")
            throw CancellationError()
        })
        let id = try #require(fixture["initial"]["sessionId"].text)
        #if canImport(CorptieMac)
        let store = AppStateStore()
        let backend = BackendClient(appState: store)
        let session = TaskSession(id: id, title: "Fixture", agent: "Fixture", roleId: nil, status: .running,
            progress: 0, summary: "", suggestedOptions: nil, suggestedPrompt: nil, activityStatus: nil,
            updatedAt: "2026-11-30T00:00:00Z", accent: .cyan, archived: false, pinned: false,
            sortOrder: nil, capabilities: nil, external: nil)
        store.acceptCreatedSession(session)
        let state = SessionTimelineRepository.shared.state(for: id)
        defer { SessionTimelineRepository.shared.remove(id) }
        let observation = Task { await backend.observeSessionPage(session, client: client) }
        let revision = { state.syncRevision }
        let activity = { state.syncActivity }
        #else
        let workspace = PadWorkspace()
        workspace.selection = id
        let connection = PadConnection()
        connection.connected = true
        let observation = Task { await workspace.observeSessionPage(connection, id: id, client: client) }
        let revision = { workspace.syncPageRevision }
        let activity = { workspace.syncActivity }
        #endif
        defer { observation.cancel() }

        let visibleError = fixture["expect"]["visibleError"]["message"].text
        for _ in 0..<200 where revision() != fixture["expect"]["revision"].text
            || (visibleError != nil && activity() != visibleError) {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(revision() == fixture["expect"]["revision"].text)
        #if canImport(CorptieMac)
        let rows = state.detail?.items ?? []
        let running = state.presenting(session).executionTaskStatus == .running
        let turn = state.presenting(session).executionTurn
        #else
        let rows = workspace.messages
        let running = workspace.selectedSessionIsRunning
        let turn = workspace.syncTurn
        #endif
        #expect(running == (fixture["expect"]["activeTurnId"].text != nil))
        if let active = fixture["expect"]["activeTurnId"].text { #expect(turn?.turnId == active) }
        for id in fixture["expect"]["finalMessageIds"].items.compactMap(\.text) {
            #expect(rows.filter { $0.id == id && $0.text == "完成" }.count == 1)
        }
        if let reason = visibleError {
            // The composer and original prompt both receive the failure.
            // A failed turn with no reply must not append a synthetic message.
            #expect(activity() == reason)
            #expect(rows.first { $0.id == "prompt-t7" }?.processingError == reason)
            #expect(rows.filter { $0.turnId == "t7" }.map(\.id) == ["prompt-t7"])
        }
        let expected = ["succeeded": "completed", "failed": "failed", "stopped": "cancelled"]
        #expect(rows.first { $0.id == "prompt-t7" }?.executionTurn?.status
            == fixture["expect"]["outcomeByTurn"]["t7"].text.flatMap { expected[$0] })
        observation.cancel()
        await observation.value
        await client.shutdown()
    }
}

private final class PageSocket: SessionSyncSocket {
    let fixture: ClientInspectorValue
    let subscriptions = AsyncStream<String>.makeStream()
    private let input = AsyncStream<Data>.makeStream()
    init(fixture: ClientInspectorValue) { self.fixture = fixture }

    convenience init(session: String, revision: String = "1", holdCatchUp: Bool = true) {
        self.init(fixture: .object([
            "initial": .object(["sessionId": .string(session), "revision": .string(revision), "activeTurnId": .string("t7")]),
            "expect": .object(["revision": .string(revision)]),
            "holdCatchUp": .bool(holdCatchUp)
        ]))
    }

    func fail(_ subscription: String, code: String) throws {
        try push(["type": .string("error"), "subscriptionId": .string(subscription),
                  "error": .object(["code": .string(code), "message": .string(code), "retryable": .bool(false)])])
    }

    static func fixture(_ name: String) throws -> ClientInspectorValue {
        var root = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        while root.path != "/" {
            let file = root.appendingPathComponent("apps/backend/tests/fixtures/session-sync-v1.json")
            if FileManager.default.fileExists(atPath: file.path) {
                let cases = try JSONDecoder().decode([ClientInspectorValue].self, from: Data(contentsOf: file))
                return try #require(cases.first { $0["name"].text == name })
            }
            root.deleteLastPathComponent()
        }
        throw CocoaError(.fileNoSuchFile)
    }

    func send(_ text: String) async throws {
        let frame = try JSONDecoder().decode(ClientInspectorValue.self, from: Data(text.utf8))
        switch frame["type"].text {
        case "hello":
            if fixture["missingInteractionVersion"].flag {
                try push(["type": .string("ready"), "version": .number(1), "connectionId": .string("old"),
                          "heartbeatMs": .number(15000), "maxFrameBytes": .number(262144)])
                return
            }
            try push(["type": .string("ready"), "version":.number(1), "interactionVersion":.number(1), "connectionId": .string("page-test"),
                      "heartbeatMs": .number(15000), "maxFrameBytes": .number(262144)])
        case "subscribe":
            #expect(frame["messageQueue"].flag)
            let subscription = try #require(frame["subscriptionId"].text)
            defer { subscriptions.continuation.yield(subscription) }
            if fixture["empty"].flag {
                try push(["type": .string("page"), "sessionId": frame["sessionId"],
                          "subscriptionId": frame["subscriptionId"], "revision": .string("0"),
                          "page": .object(["items": .array([]), "execution": .object(["turns": .array([])])])])
                return
            }
            let initial = fixture["initial"]
            let active = initial["activeTurnId"]
            try push(["type": .string("snapshot"), "sessionId": initial["sessionId"],
                      "subscriptionId": frame["subscriptionId"], "revision": initial["revision"],
                      "snapshot": .object(["nextBefore": initial["nextBefore"],
                          "items": .array([.object(["id": .string("prompt-t7"),
                          "type": .string("userMessage"), "text": .string("开始"), "turnId": .string("t7")])]),
                          "execution": .object(["activeTurnId": active, "turns": .array([
                              .object(["turnId": active, "status": .string("running")])
                          ])])])])
            for delta in fixture["frames"].items {
                var fields = delta.fields
                fields["subscriptionId"] = frame["subscriptionId"]
                try push(fields)
            }
            if fixture["holdCatchUp"].flag { return }
            try push(["type": .string("caughtUp"), "subscriptionId": frame["subscriptionId"],
                      "revision": fixture["expect"]["revision"]])
        default: break
        }
    }

    func caughtUp(_ subscription: String, revision: String) throws {
        try push(["type": .string("caughtUp"), "subscriptionId": .string(subscription), "revision": .string(revision)])
    }

    func delta(_ subscription: String, revision: Int, ops: String) throws {
        let operations = try JSONDecoder().decode([ClientInspectorValue].self, from: Data("[\(ops)]".utf8))
        let current = ClientInspectorValue.string(String(revision))
        try push(["type": .string("delta"), "sessionId": fixture["initial"]["sessionId"],
                  "subscriptionId": .string(subscription), "baseRevision": .string(String(revision - 1)),
                  "revision": current, "changes": .array([.object(["revision": current, "ops": .array(operations)])])])
    }

    private func push(_ frame: [String: ClientInspectorValue]) throws {
        input.continuation.yield(try JSONEncoder().encode(frame))
    }

    func receive() async throws -> Data {
        var iterator = input.stream.makeAsyncIterator()
        guard let bytes = await iterator.next() else { throw CancellationError() }
        return bytes
    }

    func close() { input.continuation.finish() }
}
