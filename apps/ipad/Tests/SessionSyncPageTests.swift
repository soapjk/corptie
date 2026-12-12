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
    private let input = AsyncStream<Data>.makeStream()
    init(fixture: ClientInspectorValue) { self.fixture = fixture }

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
            try push(["type": .string("ready"), "connectionId": .string("page-test"),
                      "heartbeatMs": .number(15000), "maxFrameBytes": .number(262144)])
        case "subscribe":
            let initial = fixture["initial"]
            let active = initial["activeTurnId"]
            try push(["type": .string("snapshot"), "sessionId": initial["sessionId"],
                      "subscriptionId": frame["subscriptionId"], "revision": initial["revision"],
                      "snapshot": .object(["items": .array([.object(["id": .string("prompt-t7"),
                          "type": .string("userMessage"), "text": .string("开始"), "turnId": .string("t7")])]),
                          "execution": .object(["activeTurnId": active, "turns": .array([
                              .object(["turnId": active, "status": .string("running")])
                          ])])])])
            for delta in fixture["frames"].items {
                var fields = delta.fields
                fields["subscriptionId"] = frame["subscriptionId"]
                try push(fields)
            }
            try push(["type": .string("caughtUp"), "subscriptionId": frame["subscriptionId"],
                      "revision": fixture["expect"]["revision"]])
        default: break
        }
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
