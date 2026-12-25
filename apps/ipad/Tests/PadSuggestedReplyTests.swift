import Foundation
import Testing
import CryptoKit
import CorptieClientCore
import CorptieClientSecurity
@testable import CorptieMobileState

@MainActor
@Suite(.serialized)
struct PadSuggestedReplyTests {
    @Test func suggestedReplyUsesOrdinarySendWithoutConsumingTheDraft() async throws {

        let name = "corptie-suggested-reply-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        let socket = SuggestedReplySocket()
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "https://suggested.invalid")!),
            data: { request in
                guard request.url?.lastPathComponent == "me" else { throw URLError(.unsupportedURL) }
                let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
                return (Data(#"{"deviceId":"device","serverId":"server:a"}"#.utf8), response)
            }, bytes: { _ in throw URLError(.unsupportedURL) }, sessionSyncSocket: { socket })
        let connection = PadConnection(transportOverride: transport, credentials: .init(serverId: "server:a", deviceId: "device",
            accessToken: "fixture", refreshToken: "fixture", accessExpiresAt: .greatestFiniteMagnitude, refreshExpiresAt: .greatestFiniteMagnitude))
        connection.serverID = "server:a"
        connection.connected = true
        connection.address = "https://suggested.invalid"
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let outbox = ReliableMessageOutbox(directory: directory, key: SymmetricKey(size: .bits256))
        let recommendations = ClientQuickMessageCache(defaults: defaults)
        let workspace = PadWorkspace(defaults: defaults, messageOutbox: outbox, quickMessageCache: recommendations)
        defer { workspace.refreshWorker?.cancel() }
        try workspace.installCommandSession()
        workspace.capabilities = try JSONDecoder().decode(ClientSessionCapabilities.self, from: Data(
            #"{"schemaVersion":1,"sessionId":"session:a","readMessages":true,"send":{"available":true},"stop":{"available":true},"reliableMessages":{"version":1,"maximumAgeSeconds":604800,"messageIdentityVersion":2}}"#.utf8))
        workspace.drafts["session:a"] = "Unfinished user draft"
        workspace.draftImages["session:a"] = [ClientDraftImage(fileName: "draft.png", data: Data([1]))]

        await workspace.sendSuggestedReply(connection, sessionID: "session:a", text: "Continue")
        let scope = ClientQuickMessageCache.scope(host: connection.serverID, workerSessionID: nil, sessionID: "session:a")
        let beforeAcceptance = recommendations.revision(for: scope)
        #expect(beforeAcceptance == 0) // Saving a local intent is not delivery.
        #expect(try await outbox.all().first?.text == "Continue")
        // Enqueue already starts the application-owned sender. Wait for its
        // receipt instead of starting a second, concurrent delivery loop.
        await workspace.messageDeliveryLifetime.waitForCurrentWorker()
        #expect(recommendations.revision(for: scope) == beforeAcceptance + 1)

        let frame = try #require(await socket.lastCommand)
        let body = try JSONDecoder().decode(ClientInspectorValue.self, from: frame)
        guard case let .object(fields) = body, case let .object(params)? = fields["params"] else {
            Issue.record("Expected a message command"); return
        }
        #expect(fields["sessionId"] == .string("logical:a"))
        #expect(params["text"] == .string("Continue"))
        #expect(params["imageUploadIds"] == nil)
        #expect(params["mentions"] == nil)
        #expect(workspace.pending == nil)
        #expect(workspace.drafts["session:a"] == "Unfinished user draft")
        #expect(workspace.draftImages["session:a"]?.count == 1)


        workspace.selection = "session:b"
        await workspace.sendSuggestedReply(connection, sessionID: "session:a", text: "Stale option")
        #expect(await socket.submissions == 1)
    }
}

private actor SuggestedReplySocket: SessionSyncSocket {
    private var frames = [Data(#"{"type":"ready","version":1,"interactionVersion":1,"connectionId":"fixture","heartbeatMs":15000,"maxFrameBytes":262144}"#.utf8)]
    private var waiting: CheckedContinuation<Data, Error>?
    private(set) var lastCommand: Data?
    private(set) var submissions = 0

    func send(_ text: String) throws {
        let data = Data(text.utf8)
        guard let frame = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              frame["type"] as? String == "command", let id = frame["commandId"] as? String,
              let params = frame["params"] as? [String: Any], let message = params["clientMessageId"] as? String
        else { return }
        lastCommand = data
        submissions += 1
        let receipt = try JSONSerialization.data(withJSONObject: ["type":"receipt", "status":"accepted",
            "sessionId":"logical:a", "commandId":id, "messageId":message])
        if let waiting { self.waiting = nil; waiting.resume(returning: receipt) } else { frames.append(receipt) }
    }

    func receive() async throws -> Data {
        if !frames.isEmpty { return frames.removeFirst() }
        return try await withCheckedThrowingContinuation { waiting = $0 }
    }

    nonisolated func close() { Task { await self.finish() } }
    private func finish() { waiting?.resume(throwing: CancellationError()); waiting = nil }
}
