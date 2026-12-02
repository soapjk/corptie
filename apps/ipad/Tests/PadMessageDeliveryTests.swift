import Foundation
import CryptoKit
import Testing
import CorptieClientCore
import CorptieClientSecurity
import CorptieClientSecurity
@testable import CorptieMobileState

@MainActor
struct PadMessageDeliveryTests {
    private func deletionConnection() throws -> PadConnection {
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: { _ in throw URLError(.cancelled) }, bytes: { _ in throw URLError(.cancelled) })
        let connection = PadConnection(transportOverride: transport,
            credentials: DeviceCredentials(serverId: "server", deviceId: "device",
                accessToken: "test", refreshToken: "test", accessExpiresAt: .greatestFiniteMagnitude,
                refreshExpiresAt: .greatestFiniteMagnitude))
        connection.serverID = "server"
        return connection
    }
    @Test func rejectedLocalMessageDeletionRemovesDurablePayloadAndCard() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let name = "delete-message-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        let outbox = ReliableMessageOutbox(directory: directory, key: SymmetricKey(size: .bits256))
        let workspace = PadWorkspace(defaults: defaults, messageOutbox: outbox)
        let connection = try deletionConnection()
        workspace.selection = "session"
        var record = ReliableOutgoingMessage(serverID: "server", deviceID: "device", sessionID: "session",
            displaySessionID: "session", text: "failed")
        record.state = .rejected
        try await outbox.save(record)
        workspace.outgoingMessages["session"] = [ClientMessage(id: record.messageID, text: "failed")]
        workspace.outgoingStates[record.messageID] = "发送失败：INVALID_MESSAGE"
        await workspace.deleteUnreceivedMessage(connection, sessionID: "session", messageID: record.messageID)
        #expect(workspace.visibleMessages.isEmpty)
        #expect(try await outbox.all().isEmpty)
        #expect(workspace.outgoingStates[record.messageID] == nil)
    }

    @Test func terminalTimelineStatusAloneDoesNotAuthorizeLocalDeletion() async throws {
        let name = "delete-message-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        let connection = try deletionConnection()
        let data = Data(#"{"id":"cancelled","type":"userMessage","text":"body","userMessageStatus":"cancelled"}"#.utf8)
        let message = try JSONDecoder().decode(ClientMessage.self, from: data)
        let workspace = PadWorkspace(defaults: defaults)
        workspace.selection = "session"; workspace.messages = [message]
        #expect(!workspace.canDeleteUnreceivedMessage(message))
        await workspace.deleteUnreceivedMessage(connection, sessionID: "session", messageID: message.id)
        #expect(workspace.visibleMessages.map(\.id) == [message.id])
        let restored = PadWorkspace(defaults: defaults)
        restored.prepareDeletedMessageScope(connection)
        restored.selection = "session"; restored.messages = [message]
        #expect(restored.visibleMessages.map(\.id) == [message.id])
        let allowed = try JSONDecoder().decode(ClientMessage.self, from: Data(
            #"{"id":"cancelled","type":"userMessage","text":"body","userMessageStatus":"cancelled","deletionAvailable":true}"#.utf8))
        #expect(workspace.canDeleteUnreceivedMessage(allowed))
        workspace.messages = [allowed]
        // Even an individually deletable message requires the negotiated backend capability.
        await workspace.deleteUnreceivedMessage(connection, sessionID: "session", messageID: allowed.id)
        #expect(workspace.visibleMessages.map(\.id) == [allowed.id])
    }

    @Test func activeAndUnconfirmedLocalCardsCannotBeDeleted() {
        let workspace = PadWorkspace()
        let message = ClientMessage(id: "local", text: "body")
        for state in ["Sending", "Sent", "送达状态未确认", "等待重试，将自动发送", "等待恢复连接授权"] {
            workspace.outgoingStates[message.id] = state
            #expect(!workspace.canDeleteUnreceivedMessage(message))
        }
        workspace.outgoingStates[message.id] = "已停止重试；不代表撤回"
        #expect(workspace.canDeleteUnreceivedMessage(message))
    }
    @Test(arguments: [false, true])
    func authoritativeAndReceiptArrivalOrderLeavesOneCard(timelineFirst: Bool) throws {
        let name = "identity-tests-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        let workspace = PadWorkspace(defaults: defaults)
        workspace.selection = "session"
        workspace.outgoingMessages["session"] = [.init(id: "client:local", text: "same instruction")]
        workspace.outgoingStates["client:local"] = "Sending"
        let authoritative = try JSONDecoder().decode(ClientMessage.self, from: Data(
            #"{"id":"client:server","type":"userMessage","text":"same instruction","userMessageStatus":"processing"}"#.utf8))
        if timelineFirst { workspace.applyLatestWindow([authoritative], cursor: nil, revision: 1) }
        workspace.acknowledgeOutgoing(localID: "client:local", messageID: "client:server", sessionID: "session")
        if !timelineFirst { workspace.applyLatestWindow([authoritative], cursor: nil, revision: 1) }
        #expect(workspace.visibleMessages.map(\.id) == ["client:server"])
        #expect(workspace.outgoingMessages["session"]?.isEmpty == true)
        #expect(workspace.outgoingStates.isEmpty)
        let status = UserMessageStatusPresentation(authoritativeStatus: workspace.visibleMessages[0].userMessageStatus,
            legacyStatus: nil, localDeliveryState: "Sent")
        #expect(status?.kind == .processing)
        // A late/duplicate receipt cannot recreate or downgrade the card.
        workspace.acknowledgeOutgoing(localID: "client:local", messageID: "client:server", sessionID: "session")
        #expect(workspace.visibleMessages.count == 1)
        #expect(workspace.outgoingStates.isEmpty)
    }

    @Test func identicalTextDoesNotMergeDistinctRequestsOrOtherSessions() throws {
        let name = "identity-tests-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        let workspace = PadWorkspace(defaults: defaults)
        workspace.selection = "session"
        workspace.outgoingMessages["session"] = [.init(id: "client:one", text: "继续"), .init(id: "client:two", text: "继续")]
        workspace.outgoingMessages["other"] = [.init(id: "client:other", text: "继续")]
        let authoritative = ClientMessage(id: "client:one", text: "继续")
        workspace.applyLatestWindow([authoritative], cursor: nil, revision: 1)
        #expect(workspace.visibleMessages.map(\.id) == ["client:one", "client:two"])
        #expect(workspace.outgoingMessages["other"]?.count == 1)
    }

    @Test func receiptIdentityReplacementPreservesLocalInstructionOrder() {
        let workspace = PadWorkspace()
        workspace.selection = "session"
        workspace.outgoingMessages["session"] = [.init(id: "client:first-local", text: "first"), .init(id: "client:second", text: "second")]
        workspace.acknowledgeOutgoing(localID: "client:first-local", messageID: "client:first-server", sessionID: "session")
        #expect(workspace.visibleMessages.map(\.id) == ["client:first-server", "client:second"])
        workspace.acknowledgeOutgoing(localID: "client:first-server", messageID: "client:first-server", sessionID: "session")
        #expect(workspace.visibleMessages.map(\.id) == ["client:first-server", "client:second"])
    }

    @Test(arguments: [false, true])
    func oldAmbiguousRecordOrWrongRelayIdentityNeverReplays(wrongIdentity: Bool) async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let outbox = ReliableMessageOutbox(directory: directory, key: SymmetricKey(size: .bits256))
        let record = ReliableOutgoingMessage(serverID: "server", deviceID: "device", sessionID: "session",
            displaySessionID: "session", text: "keep me", messageIdentityVersion: wrongIdentity ? 2 : nil)
        try await outbox.save(record)
        let harness = MigrationHarness(wrongIdentity: wrongIdentity)
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: { request in try await harness.handle(request) }, bytes: { _ in throw URLError(.cancelled) })
        let connection = PadConnection(transportOverride: transport, credentials: .init(serverId: "server", deviceId: "device",
            accessToken: "test", refreshToken: "test", accessExpiresAt: .greatestFiniteMagnitude, refreshExpiresAt: .greatestFiniteMagnitude))
        connection.serverID = "server"; connection.connected = true
        let name = "migration-tests-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        let workspace = PadWorkspace(defaults: defaults, messageOutbox: outbox)
        workspace.selection = "session"
        await workspace.runMessageDelivery(connection)
        #expect(await harness.posts == 0)
        #expect(try await outbox.all().first?.state == .blocked)
        #expect(try await outbox.all().first?.text == "keep me")
        #expect(workspace.deliveryIssues["session"] == record.id)
    }

    @Test func unsupportedBackendDoesNotSilentlyFallBackToUnreliableSend() async throws {
        let workspace = PadWorkspace()
        workspace.selection = "session"
        workspace.drafts["session"] = "keep draft"
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: { _ in Issue.record("No request should be dispatched"); throw URLError(.cancelled) },
            bytes: { _ in throw URLError(.cancelled) })
        let connection = PadConnection(transportOverride: transport)
        connection.connected = true
        workspace.capabilities = try JSONDecoder().decode(ClientSessionCapabilities.self, from: Data(
            #"{"schemaVersion":1,"sessionId":"session","readMessages":true,"send":{"available":true},"stop":{"available":false}}"#.utf8))
        await workspace.command(connection, stop: false)
        #expect(workspace.drafts["session"] == "keep draft")
        #expect(workspace.status.contains("身份一致"))
        #expect(workspace.pending == nil)
    }
    @Test(arguments: [false, true])
    func networkLossBeforeOrAfterReceptionRetriesTheSameMessage(loseAcknowledgement: Bool) async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let harness = DeliveryHarness(loseAcknowledgement: loseAcknowledgement)
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1:4311")!)
        let transport = BackendTransport(endpoint: endpoint, data: { request in try await harness.handle(request) },
            bytes: { _ in throw URLError(.notConnectedToInternet) },
            sessionSyncSocket: { DeliverySocket(harness: harness) })
        let connection = PadConnection(transportOverride: transport, credentials: .init(serverId: "server", deviceId: "device",
            accessToken: "test", refreshToken: "test", accessExpiresAt: .greatestFiniteMagnitude, refreshExpiresAt: .greatestFiniteMagnitude))
        connection.serverID = "server"; connection.connected = false
        let outbox = ReliableMessageOutbox(directory: directory, key: SymmetricKey(size: .bits256))
        let name = "delivery-tests-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        let workspace = PadWorkspace(defaults: defaults, messageOutbox: outbox)
        workspace.selection = "session"
        workspace.drafts["session"] = "hello"
        await workspace.enqueueReliableMessage(connection, sessionID: "session", displaySessionID: "session",
            text: "hello", images: [], mentions: [], clearsDraft: true)
        #expect(workspace.drafts["session"] == "")
        #expect(workspace.pending == nil)
        let id = try #require(await outbox.all().first?.id)
        await workspace.enqueueReliableMessage(connection, sessionID: "session", displaySessionID: "session",
            text: "second instruction", images: [], mentions: [], clearsDraft: false)
        let secondID = try #require(await outbox.all().last?.id)
        // Submission remains owned by the app even after leaving the scene.
        connection.connected = true
        workspace.scheduleMessageDelivery(connection)
        workspace.messageDeliverySceneChanged(active: false, connection: connection)
        for _ in 0..<400 {
            if try await outbox.all().isEmpty { break }
            try await Task.sleep(for: .milliseconds(10))
        }
        guard try await outbox.all().isEmpty else {
            connection.disconnect()
            Issue.record("Timed out waiting for both synchronized sends")
            return
        }
        await workspace.messageDeliveryLifetime.waitForCurrentWorker()
        workspace.refreshWorker?.cancel()
        #expect(try await outbox.all().isEmpty)
        #expect(workspace.outgoingStates[ClientSessionAPI.messageID(deviceID: "device", requestID: id)] == "后端已接收")
        #expect(await harness.admissions == 2)
        // Both pre-admission loss and lost acknowledgements retry the same
        // idempotent text request, while the backend admits it exactly once.
        #expect(await harness.requestIDs == [id, id, secondID])
        #expect(await harness.texts == ["hello", "hello", "second instruction"])
    }

    @Test func durableQueueIsIsolatedFromOtherServerAndDevice() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let outbox = ReliableMessageOutbox(directory: directory, key: SymmetricKey(size: .bits256))
        let record = ReliableOutgoingMessage(serverID: "other", deviceID: "other", sessionID: "session", displaySessionID: "session", text: "do not send")
        try await outbox.save(record)
        let harness = DeliveryHarness(loseAcknowledgement: false)
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: { request in try await harness.handle(request) }, bytes: { _ in throw URLError(.notConnectedToInternet) })
        let connection = PadConnection(transportOverride: transport, credentials: .init(serverId: "server", deviceId: "device",
            accessToken: "test", refreshToken: "test", accessExpiresAt: 1, refreshExpiresAt: 1))
        connection.serverID = "server"; connection.connected = true
        let workspace = PadWorkspace(messageOutbox: outbox)
        await workspace.runMessageDelivery(connection)
        #expect(await harness.requestIDs.isEmpty)
        #expect(workspace.outgoingMessages.isEmpty)
        #expect(try await outbox.all().count == 1)
    }

    @Test func retryPolicyDistinguishesTemporaryFaultsFromRejections() {
        #expect(!PadWorkspace.deliveryFailureIsPermanent(URLError(.timedOut)))
        #expect(!PadWorkspace.deliveryFailureIsPermanent(ClientServiceFailure(statusCode: 503, code: "SESSION_BUSY")))
        #expect(!PadWorkspace.deliveryFailureIsPermanent(ClientServiceFailure(statusCode: 409, code: "SESSION_NOT_READY")))
        #expect(!PadWorkspace.deliveryFailureIsPermanent(ClientServiceFailure(statusCode: 404, code: "LOCAL_BACKEND_UNAVAILABLE")))
        #expect(PadWorkspace.deliveryFailureIsPermanent(ClientServiceFailure(statusCode: 404, code: "SESSION_NOT_AVAILABLE")))
        #expect(PadWorkspace.deliveryFailureIsPermanent(ClientServiceFailure(statusCode: 410, code: "MESSAGE_EXPIRED")))
        #expect(PadWorkspace.deliveryFailureIsPermanent(CloudRelayTransportError.responseTooLarge))
        #expect(!PadWorkspace.deliveryFailureIsPermanent(CloudRelayTransportError.disconnected))
        #expect(PadWorkspace.retryInterval(attempt: 1, jitter: 1) == 1)
        #expect(PadWorkspace.retryInterval(attempt: 100, jitter: 1) == 30)
    }

    @Test func previouslyMisclassifiedRelayFailureRecoversTheOriginalMessageIdentity() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let outbox = ReliableMessageOutbox(directory: directory, key: SymmetricKey(size: .bits256))
        var record = ReliableOutgoingMessage(serverID: "server", deviceID: "device", sessionID: "session",
            displaySessionID: "session", text: "hello")
        record.state = .rejected
        record.errorCode = "LOCAL_BACKEND_UNAVAILABLE"
        try await outbox.save(record)
        let harness = DeliveryHarness(loseAcknowledgement: false)
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: { request in try await harness.handle(request) }, bytes: { _ in throw URLError(.cancelled) })
        let connection = PadConnection(transportOverride: transport, credentials: .init(serverId: "server", deviceId: "device",
            accessToken: "test", refreshToken: "test", accessExpiresAt: .greatestFiniteMagnitude, refreshExpiresAt: .greatestFiniteMagnitude))
        connection.serverID = "server"; connection.connected = true
        let workspace = PadWorkspace(messageOutbox: outbox)
        await workspace.runMessageDelivery(connection)
        #expect(try await outbox.all().isEmpty)
        #expect(await harness.admissions == 1)
        #expect(await harness.requestIDs == [record.id, record.id])
    }

    @Test func rebuiltTransportCannotReuseAnOldSendingIdentityValidation() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let outbox = ReliableMessageOutbox(directory: directory, key: SymmetricKey(size: .bits256))
        let record = ReliableOutgoingMessage(serverID: "server", deviceID: "device", sessionID: "session",
            displaySessionID: "session", text: "must stay local")
        try await outbox.save(record)
        let harness = MigrationHarness(wrongIdentity: true)
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: { request in try await harness.handle(request) }, bytes: { _ in throw URLError(.cancelled) })
        let connection = PadConnection(transportOverride: transport, credentials: .init(serverId: "server", deviceId: "device",
            accessToken: "test", refreshToken: "test", accessExpiresAt: 1, refreshExpiresAt: 1))
        connection.serverID = "server"; connection.connected = true
        let workspace = PadWorkspace(messageOutbox: outbox)
        workspace.validatedDeliveryIdentityScope = "server|device|\(connection.deliveryTransportGeneration)"
        connection.invalidateRealtimeTransport()
        await workspace.runMessageDelivery(connection)
        #expect(await harness.posts == 0)
        #expect(try await outbox.all().first?.state == .blocked)
        #expect(try await outbox.all().first?.text == "must stay local")
    }
}

private actor MigrationHarness {
    let wrongIdentity: Bool
    var posts = 0
    init(wrongIdentity: Bool) { self.wrongIdentity = wrongIdentity }
    func handle(_ request: URLRequest) throws -> (Data, HTTPURLResponse) {
        if request.httpMethod == "POST" { posts += 1; throw URLError(.cancelled) }
        if request.url!.path.hasSuffix("/me") {
            let data = try JSONSerialization.data(withJSONObject: [
                "deviceId": wrongIdentity ? "cloud-relay-connector" : "device", "serverId": "server"
            ])
            return (data, HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
        throw ClientServiceFailure(statusCode: 404, code: "COMMAND_NOT_FOUND")
    }
}

private final class DeliverySocket: SessionSyncSocket {
    let harness: DeliveryHarness
    private let input = AsyncStream<Data>.makeStream()

    init(harness: DeliveryHarness) { self.harness = harness }

    func send(_ text: String) async throws {
        let frame = try JSONDecoder().decode(ClientInspectorValue.self, from: Data(text.utf8))
        let response: [String: ClientInspectorValue]
        switch frame["type"].text {
        case "hello":
            response = ["type": .string("ready"), "connectionId": .string("delivery-test"),
                        "maxFrameBytes": .number(262144), "heartbeatMs": .number(15000)]
        case "command":
            let id = try #require(frame["commandId"].text)
            let body = try #require(frame["params"]["text"].text)
            guard await harness.synchronizedSend(id: id, text: body) else { close(); return }
            response = ["type": .string("receipt"), "commandId": .string(id), "status": .string("accepted"),
                        "sessionId": frame["sessionId"], "messageId": frame["params"]["clientMessageId"]]
        default: return
        }
        input.continuation.yield(try JSONEncoder().encode(response))
    }

    func receive() async throws -> Data {
        var iterator = input.stream.makeAsyncIterator()
        guard let data = await iterator.next() else { throw URLError(.networkConnectionLost) }
        return data
    }

    func close() { input.continuation.finish() }
}

private actor DeliveryHarness {
    let loseAcknowledgement: Bool
    var requestIDs: [String] = []
    var texts: [String] = []
    var accepted = Set<String>()
    var admissions: Int { accepted.count }
    init(loseAcknowledgement: Bool) { self.loseAcknowledgement = loseAcknowledgement }
    func synchronizedSend(id: String, text: String) -> Bool {
        requestIDs.append(id)
        texts.append(text)
        if loseAcknowledgement || requestIDs.count > 1 { accepted.insert(id) }
        return requestIDs.count > 1
    }
    func handle(_ request: URLRequest) throws -> (Data, HTTPURLResponse) {
        let path = request.url!.path
        var response: [String: Any]
        if path.hasSuffix("/me") {
            response = ["deviceId": "device", "serverId": "server"]
        } else if path.hasSuffix("capabilities") {
            response = ["schemaVersion": 1, "sessionId": "session", "readMessages": true,
                "send": ["available": true], "stop": ["available": true],
                "reliableMessages": ["version": 1, "maximumAgeSeconds": 604800, "messageIdentityVersion": 2]]
        } else if path.hasSuffix("message-deliveries") {
            let body = try JSONSerialization.jsonObject(with: request.httpBody!) as! [String: Any]
            let id = body["requestId"] as! String
            requestIDs.append(id); texts.append(body["text"] as! String)
            if requestIDs.count == 1 && !loseAcknowledgement { throw URLError(.networkConnectionLost) }
            accepted.insert(id)
            if requestIDs.count == 1 { throw URLError(.networkConnectionLost) }
            response = ["schemaVersion": 1, "sessionId": "session", "requestId": id,
                "kind": "send", "status": "accepted", "updatedAt": "now",
                "messageId": ClientSessionAPI.messageID(deviceID: "device", requestID: id)]
        } else if path.contains("/commands/") {
            let id = request.url!.lastPathComponent
            guard accepted.contains(id) else { throw ClientServiceFailure(statusCode: 404, code: "COMMAND_NOT_FOUND") }
            response = ["schemaVersion": 1, "sessionId": "session", "requestId": id,
                "kind": "send", "status": "accepted", "updatedAt": "now",
                "messageId": ClientSessionAPI.messageID(deviceID: "device", requestID: id)]
        } else if path.hasSuffix("messages") {
            response = ["schemaVersion": 1, "sessionId": "session", "items": [], "hasEarlier": false]
        } else { throw URLError(.cancelled) }
        return (try JSONSerialization.data(withJSONObject: response), HTTPURLResponse(url: request.url!,
            statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!)
    }
}
