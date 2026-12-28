import Foundation
import CryptoKit
import Testing
@testable import CorptieClientCore
import CorptieClientSecurity
@testable import CorptieConversation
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
        connection.connected = true
        return connection
    }

    @Test(arguments: [false, true])
    func imageOnlySendClearsAnUntypedDraftOnlyAfterOutboxSave(saveFails: Bool) async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        if saveFails { try Data().write(to: directory) }
        let name = "image-only-\(UUID())"
        let defaults = try #require(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        let outbox = ReliableMessageOutbox(directory: directory, key: SymmetricKey(size: .bits256))
        let workspace = PadWorkspace(defaults: defaults, messageOutbox: outbox)
        workspace.messageDeliveryLifetime.setActive(false)
        let connection = try deletionConnection()
        connection.connected = true
        try workspace.installCommandSession()
        workspace.capabilities = try JSONDecoder().decode(ClientSessionCapabilities.self, from: Data("""
        {"schemaVersion":1,"sessionId":"session:a","readMessages":true,"send":{"available":true},
         "stop":{"available":false},"sendImages":true,
         "reliableMessages":{"version":1,"maximumAgeSeconds":604800,"messageIdentityVersion":2}}
        """.utf8))
        let image = ClientDraftImage(fileName: "photo.png", data: Data([1, 2, 3]))
        workspace.draftImages["session:a"] = [image]
        #expect(workspace.drafts["session:a"] == nil)

        await workspace.command(connection, expectedSessionID: "session:a")

        if saveFails {
            #expect(workspace.unsavedOutgoingMessages.count == 1)
            #expect(workspace.draftImages["session:a"]?.first?.id == image.id)
            return
        }
        #expect(workspace.draftImages["session:a"]?.isEmpty == true)
        #expect(workspace.drafts["session:a"] == "")
        // A second tap on the now-empty composer must not enqueue the same photo again.
        await workspace.command(connection, expectedSessionID: "session:a")
        let records = try await outbox.all()
        #expect(records.count == 1)
        #expect(records.first?.text == "")
        #expect(records.first?.images.map(\.data) == [image.data])
    }

    @Test func savingAnImageOnlySubmissionPreservesAReselectedPhoto() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let outbox = ReliableMessageOutbox(directory: directory, key: SymmetricKey(size: .bits256))
        let workspace = PadWorkspace(messageOutbox: outbox)
        workspace.messageDeliveryLifetime.setActive(false)
        let connection = try deletionConnection()
        let submitted = ClientDraftImage(fileName: "photo.png", data: Data([1]))
        let replacement = ClientDraftImage(fileName: submitted.fileName, data: submitted.data)
        workspace.draftImages["session"] = [replacement]

        await workspace.enqueueReliableMessage(connection, sessionID: "logical:session",
            displaySessionID: "session", text: "", images: [submitted], mentions: [], clearsDraft: true)

        #expect(try await outbox.all().count == 1)
        #expect(workspace.draftImages["session"]?.first?.id == replacement.id)
    }

    @Test func recordingsStayInTheirDraftUntilOneCombinedMessageIsSaved() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let name = "voice-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        let outbox = ReliableMessageOutbox(directory: directory, key: SymmetricKey(size: .bits256))
        let workspace = PadWorkspace(defaults: defaults, messageOutbox: outbox)
        let connection = try deletionConnection()
        workspace.selection = "session"
        workspace.drafts["session"] = "unfinished"
        let clip = try #require(ClientVoiceClip(pcm16: Data(count: 48_000), model: "voice"))
        let draft = workspace.voiceDraft(connection, sessionID: "session")
        draft.restore([await ComposerVoiceDraft.Entry.prepare(clip), await ComposerVoiceDraft.Entry.prepare(clip)])
        let other = workspace.voiceDraft(connection, sessionID: "old")
        #expect(other.isEmpty)
        await workspace.command(connection, expectedSessionID: "old")
        #expect(draft.entries.count == 2)
        #expect(workspace.drafts["session"] == "unfinished")
        let saved = await workspace.enqueueReliableMessage(connection, sessionID: "logical:session",
            displaySessionID: "session", text: "unfinished", images: [], mentions: [], clearsDraft: true, voiceDraft: draft)
        #expect(saved)
        #expect(workspace.drafts["session"] == "")
        #expect(draft.isEmpty)
        let records = try await outbox.all()
        #expect(records.count == 1)
        #expect(records.first?.sessionID == "logical:session")
        #expect(records.first?.text == "unfinished")
        #expect(records.first?.voices == [clip, clip])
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
        if !timelineFirst { #expect(workspace.visibleMessages.isEmpty) }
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

    @Test func receiptDoesNotInsertPendingMessageOrAffectOtherRows() {
        let workspace = PadWorkspace()
        workspace.selection = "session"
        workspace.outgoingMessages["session"] = [.init(id: "client:first-local", text: "first"), .init(id: "client:second", text: "second")]
        workspace.acknowledgeOutgoing(localID: "client:first-local", messageID: "client:first-server", sessionID: "session")
        #expect(workspace.visibleMessages.map(\.id) == ["client:second"])
        workspace.acknowledgeOutgoing(localID: "client:first-server", messageID: "client:first-server", sessionID: "session")
        #expect(workspace.visibleMessages.map(\.id) == ["client:second"])
    }

    @Test(arguments: [false, true])
    func wrongRelayIdentityOrUnsupportedProtocolBlocksDelivery(update: Bool) async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let outbox = ReliableMessageOutbox(directory: directory, key: SymmetricKey(size: .bits256))
        let record = ReliableOutgoingMessage(serverID: "server", deviceID: "device", sessionID: "session",
            displaySessionID: "session", text: "keep me")
        try await outbox.save(record)
        let harness = MigrationHarness(wrongIdentity: true)
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: { request in
                if update && request.httpMethod == "GET" {
                    let data = Data(#"{"code":"UPDATE_REQUIRED","target":"backend","feature":"sessions.send","required":2}"#.utf8)
                    return (data, HTTPURLResponse(url: request.url!, statusCode: 409, httpVersion: nil, headerFields: nil)!)
                }
                return try await harness.handle(request)
            }, bytes: { _ in throw URLError(.cancelled) })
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
        #expect(workspace.outgoingStates[record.messageID] == "发送失败")
        if update {
            await workspace.runMessageDelivery(connection)
            let retained = try #require(try await outbox.all().first)
            #expect(retained.id == record.id)
            #expect(retained.deliveryFailureReason.contains("请更新目标后端"))
            #expect(await harness.posts == 0)
        }
    }

    @Test func unsupportedBackendDoesNotSilentlyFallBackToUnreliableSend() async throws {
        let workspace = PadWorkspace()
        workspace.selection = "session"
        workspace.sessionsByID["session"] = try JSONDecoder().decode(ClientSession.self, from: Data(
            #"{"id":"session","logicalSessionId":"logical:session","title":"Session","executionStatus":"idle","updatedAt":"now"}"#.utf8))
        workspace.logicalSessionAliases["logical:session"] = "session"
        workspace.drafts["session"] = "keep draft"
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: { _ in Issue.record("No request should be dispatched"); throw URLError(.cancelled) },
            bytes: { _ in throw URLError(.cancelled) })
        let connection = PadConnection(transportOverride: transport)
        connection.connected = true
        workspace.capabilities = try JSONDecoder().decode(ClientSessionCapabilities.self, from: Data(
            #"{"schemaVersion":1,"sessionId":"session","readMessages":true,"send":{"available":true},"stop":{"available":false}}"#.utf8))
        await workspace.command(connection)
        #expect(workspace.drafts["session"] == "keep draft")
        #expect(workspace.status.contains("身份一致"))
        #expect(workspace.pending == nil)
    }
    @Test(arguments: [0, 1, 2])
    func restartShowsFailureUntilManualConfirmation(scenario: Int) async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let loseAcknowledgement = scenario == 1
        let harness = DeliveryHarness(loseAcknowledgement: loseAcknowledgement, alwaysDrop: scenario == 2)
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1:4311")!)
        let transport = BackendTransport(endpoint: endpoint, data: { request in try await harness.handle(request) },
            bytes: { _ in throw URLError(.notConnectedToInternet) },
            sessionSyncSocket: { DeliverySocket(harness: harness) })
        let connection = PadConnection(transportOverride: transport, credentials: .init(serverId: "server", deviceId: "device",
            accessToken: "test", refreshToken: "test", accessExpiresAt: .greatestFiniteMagnitude, refreshExpiresAt: .greatestFiniteMagnitude))
        connection.serverID = "server"; connection.connected = true
        let key = SymmetricKey(size: .bits256)
        let outbox = ReliableMessageOutbox(directory: directory, key: key)
        let name = "delivery-tests-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        let workspace = PadWorkspace(defaults: defaults, messageOutbox: ReliableMessageOutbox(directory: directory, key: key))
        workspace.selection = "session"
        var record = ReliableOutgoingMessage(serverID: "server", deviceID: "device", sessionID: "session",
            displaySessionID: "session", text: "hello")
        record.sessionSyncVersion = 1
        try await outbox.save(record)
        if loseAcknowledgement { await harness.accept(record.id) }
        await workspace.runMessageDelivery(connection)
        #expect(await harness.requestIDs.isEmpty)
        #expect(await harness.receiptReads.isEmpty)
        #expect(workspace.outgoingStates[record.messageID] == "发送失败")
        // A missing receipt after submission requires explicit confirmation
        // before sending again, with the same immutable identity each time.
        let attempts = loseAcknowledgement ? 1 : scenario == 2 ? 3 : 2
        for attempt in 1...attempts {
            await workspace.retryFailedMessage(connection, sessionID: "session", messageID: record.messageID)
            await workspace.messageDeliveryLifetime.waitForCurrentWorker()
            if !loseAcknowledgement {
                let sent = await harness.requestIDs
                #expect(sent == Array(repeating: record.id, count: attempt))
            }
            if attempt < attempts {
                #expect(try await workspace.messageOutbox.all().first?.state == .rejected)
                #expect(workspace.visibleMessages.filter { $0.id == record.messageID }.count == 1)
            }
        }
        if scenario == 2 {
            #expect(await harness.requestIDs == Array(repeating: record.id, count: 3))
            #expect(workspace.outgoingStates[record.messageID] == "发送失败")
            return
        }
        #expect(try await workspace.messageOutbox.all().isEmpty)
        #expect(workspace.visibleMessages.isEmpty)
        if loseAcknowledgement {
            #expect(await harness.receiptReads == [record.id])
            #expect(await harness.requestIDs.isEmpty)
        } else {
            #expect(await harness.requestIDs == [record.id, record.id])
        }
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
    }

    @Test func localStopRetainsUnsubmittedPayloadAndRequiresConfirmationOnlyForThisSession() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let key = SymmetricKey(size: .bits256)
        let outbox = ReliableMessageOutbox(directory: directory, key: key)
        let connection = try deletionConnection()
        connection.connected = false
        let workspace = PadWorkspace(messageOutbox: outbox)
        let first = ReliableOutgoingMessage(serverID: "server", deviceID: "device", sessionID: "logical",
            displaySessionID: "current", text: "B-private")
        var unknown = ReliableOutgoingMessage(serverID: "server", deviceID: "device", sessionID: "logical",
            displaySessionID: "current", text: "C-private")
        unknown.sessionSyncVersion = 1
        let other = ReliableOutgoingMessage(serverID: "server", deviceID: "device", sessionID: "another",
            displaySessionID: "another", text: "B-private")
        try await outbox.save(first)
        try await outbox.save(unknown)
        unknown.submissionStartedAt = Date(timeIntervalSince1970: 123456789)
        try await outbox.save(unknown)
        try await outbox.save(other)
        let payload = directory.appendingPathComponent(first.id + ".sealed")
        let original = try Data(contentsOf: payload)
        workspace.selection = "current"
        workspace.stoppingSessions.insert("current")
        #expect(workspace.stopSubmissionInFlight)
        workspace.selection = "another"
        #expect(!workspace.stopSubmissionInFlight)
        await workspace.runMessageDelivery(connection)
        #expect(workspace.deferredStopDeliveries == ["current"])
        #expect(workspace.outgoingStates[other.messageID] == "已保存，等待发送")
        #expect(workspace.outgoingStates[first.messageID] == nil)
        workspace.messageDeliveryLifetime.setActive(false)
        await workspace.finishStopDelivery(connection, sessionID: "current",
            scope: connection.automationNotificationScope, paused: false)
        let records = try await outbox.all()
        #expect(records.first(where: { $0.id == first.id })?.state == .rejected)
        #expect(records.first(where: { $0.id == unknown.id })?.state == .rejected)
        #expect(records.first(where: { $0.id == other.id })?.state == .waiting)
        #expect(try Data(contentsOf: payload) == original)
        #expect(original.range(of: Data(first.text.utf8)) == nil)
        let restored = ReliableMessageOutbox(directory: directory, key: key)
        let held = try await restored.all().first(where: { $0.id == first.id })
        #expect(held?.state == .rejected)
        #expect(held?.errorCode == "QUEUE_PAUSE_UNCONFIRMED")
        #expect(held?.messageID == first.messageID)
        #expect(held?.submissionStartedAt == nil)
        let ambiguous = try await restored.all().first(where: { $0.id == unknown.id })
        #expect(ambiguous?.errorCode == "COMMAND_OUTCOME_UNCERTAIN")
        #expect(ambiguous?.submissionStartedAt == unknown.submissionStartedAt)
    }

    @Test(arguments: ["draft", "quick", "running", "failed"])
    func resumeFollowsOnlyAnAcceptedSendWithAnObservedPause(_ scenario: String) async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let harness = DeliveryHarness(loseAcknowledgement: false, acceptFirst: scenario != "failed")
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1:4311")!),
            data: { request in try await harness.handle(request) }, bytes: { _ in throw URLError(.cancelled) },
            sessionSyncSocket: { DeliverySocket(harness: harness) })
        let connection = PadConnection(transportOverride: transport, credentials: .init(serverId: "server", deviceId: "device",
            accessToken: "test", refreshToken: "test", accessExpiresAt: .greatestFiniteMagnitude, refreshExpiresAt: .greatestFiniteMagnitude))
        connection.serverID = "server"
        connection.connected = true
        let outbox = ReliableMessageOutbox(directory: directory, key: SymmetricKey(size: .bits256))
        let name = "paused-send-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        let workspace = PadWorkspace(defaults: defaults, messageOutbox: outbox)
        workspace.selection = "session"
        workspace.sessionsByID["session"] = try JSONDecoder().decode(ClientSession.self, from: Data(
            #"{"id":"session","logicalSessionId":"logical:session","title":"Session","executionStatus":"idle","updatedAt":"now"}"#.utf8))
        workspace.logicalSessionAliases["logical:session"] = "session"
        workspace.capabilities = try await ClientSessionAPI(transport: transport).capabilities(sessionId: "session")
        var update = SessionViewUpdate(sessionID: "session")
        update.status = .live
        update.messageQueue = .init(schemaVersion: 1, revision: 5, generation: 3, count: 2, paused: scenario != "running")
        workspace.messageQueue.receive(update)
        workspace.drafts["session"] = "D"
        if scenario == "quick" {
            await workspace.sendSuggestedReply(connection, sessionID: "session", text: "quick")
            #expect(workspace.drafts["session"] == "D")
        } else {
            await workspace.command(connection, expectedSessionID: "session")
        }
        await workspace.messageDeliveryLifetime.waitForCurrentWorker()
        let submitted = await harness.texts
        #expect(submitted == [scenario == "quick" ? "quick" : "D"], "Delivery status: \(workspace.status)")
        let resumes = await harness.resumes
        if scenario == "running" || scenario == "failed" {
            #expect(resumes.isEmpty)
        } else {
            #expect(resumes == [3])
            #expect(workspace.messageQueue.summary?.generation == 4)
            #expect(workspace.messageQueue.summary?.count == 3)
        }
        #expect(workspace.messageQueue.summary?.paused == (scenario == "failed"))
    }

    @Test func confirmedStopReconcilesLostReceiptBeforeTransferringUnsentMessagesToPausedHost() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let harness = DeliveryHarness(loseAcknowledgement: true)
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1:4311")!)
        let transport = BackendTransport(endpoint: endpoint, data: { request in try await harness.handle(request) },
            bytes: { _ in throw URLError(.notConnectedToInternet) },
            sessionSyncSocket: { DeliverySocket(harness: harness) })
        let connection = PadConnection(transportOverride: transport, credentials: .init(serverId: "server", deviceId: "device",
            accessToken: "test", refreshToken: "test", accessExpiresAt: .greatestFiniteMagnitude, refreshExpiresAt: .greatestFiniteMagnitude))
        connection.serverID = "server"
        connection.connected = true
        let outbox = ReliableMessageOutbox(directory: directory, key: SymmetricKey(size: .bits256))
        let name = "delivery-tests-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        let workspace = PadWorkspace(defaults: defaults, messageOutbox: outbox)
        workspace.selection = "session"
        workspace.messageDeliveryLifetime.setActive(false)
        var update = SessionViewUpdate(sessionID: "session")
        update.status = .live
        update.messageQueue = .init(schemaVersion: 1, revision: 1, generation: 1, count: 0, paused: true)
        workspace.messageQueue.receive(update)
        var b = ReliableOutgoingMessage(serverID: "server", deviceID: "device", sessionID: "session",
            displaySessionID: "session", text: "B")
        b.sessionSyncVersion = 1
        try await outbox.save(b)
        b.submissionStartedAt = Date()
        try await outbox.save(b)
        #expect(await harness.synchronizedSend(id: b.id, text: b.text) == false)
        var c = ReliableOutgoingMessage(serverID: "server", deviceID: "device", sessionID: "session",
            displaySessionID: "session", text: "C")
        c.sessionSyncVersion = 1
        try await outbox.save(c)
        workspace.stoppingSessions.insert("session")
        await workspace.runMessageDelivery(connection)
        #expect(await harness.requestIDs == [b.id])
        #expect(await harness.receiptReads.isEmpty)
        #expect(workspace.visibleMessages.isEmpty)
        await workspace.finishStopDelivery(connection, sessionID: "session",
            scope: connection.automationNotificationScope, paused: true)
        await workspace.runMessageDelivery(connection)
        connection.connected = false
        await workspace.runMessageDelivery(connection)
        connection.connected = true
        await workspace.runMessageDelivery(connection)
        #expect(await harness.receiptReads == [b.id])
        #expect(await harness.requestIDs == [b.id, c.id])
        #expect(await harness.resumes.isEmpty)
        #expect(try await outbox.all().isEmpty)
        #expect(try await Set(outbox.acceptedIdentities().map(\.requestID)) == Set([b.id, c.id]))
        #expect(workspace.visibleMessages.isEmpty)
    }

    @Test func reconnectDoesNotSubstituteTheDisplayRowForALegacyTaskKey() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let outbox = ReliableMessageOutbox(directory: directory, key: SymmetricKey(size: .bits256))
        let message = ReliableOutgoingMessage(serverID: "server", deviceID: "device", sessionID: "task:old",
            displaySessionID: "session:other", text: "keep locally")
        try await outbox.save(message)
        let workspace = PadWorkspace(messageOutbox: outbox)
        workspace.selection = message.displaySessionID
        let probe = FailedDeliveryProbe()
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: { _ in try await probe.fail() }, bytes: { _ in throw URLError(.cancelled) })
        let connection = PadConnection(transportOverride: transport, credentials: .init(serverId: "server",
            deviceId: "device", accessToken: "test", refreshToken: "test",
            accessExpiresAt: .greatestFiniteMagnitude, refreshExpiresAt: .greatestFiniteMagnitude))
        connection.serverID = "server"
        connection.connected = true
        await workspace.runMessageDelivery(connection)
        let retained = try #require(try await outbox.all().first)
        #expect(retained.id == message.id && retained.sessionID == "task:old")
        #expect(retained.text == message.text && retained.submissionStartedAt == nil)
        #expect(workspace.outgoingStates[message.messageID] == "无法确认目标会话，消息已留在本机")
        #expect(await probe.count == 0)
    }

    @Test(arguments: [false, true])
    func offlineDeliveryWaitsWithoutConsumingAnyAttempt(interrupted: Bool) async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let outbox = ReliableMessageOutbox(directory: directory, key: SymmetricKey(size: .bits256))
        let record = ReliableOutgoingMessage(serverID: "server", deviceID: "device", sessionID: "session",
            displaySessionID: "session", text: "hello")
        try await outbox.save(record)
        let workspace = PadWorkspace(messageOutbox: outbox)
        let probe = FailedDeliveryProbe()
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: { _ in try await probe.fail() }, bytes: { _ in throw URLError(.cancelled) })
        let connection = PadConnection(transportOverride: transport, credentials: .init(serverId: "server",
            deviceId: "device", accessToken: "test", refreshToken: "test",
            accessExpiresAt: .greatestFiniteMagnitude, refreshExpiresAt: .greatestFiniteMagnitude))
        connection.serverID = "server"
        connection.connected = interrupted
        connection.streamInterrupted = interrupted
        await workspace.runMessageDelivery(connection)
        let waiting = try #require(try await outbox.all().first)
        #expect(waiting.state == .waiting)
        #expect(await probe.count == 0)
        #expect(workspace.outgoingStates[record.messageID] == "已保存，等待发送")
        #expect(workspace.visibleMessages.isEmpty)
    }

    @Test func failedMessageIsNotSubmittedAgain() async throws {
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
        #expect(try await outbox.all().first?.state == .rejected)
        let restored = try #require(workspace.outgoingMessages["session"]?.first)
        let recordText = try #require(ConversationErrorProjection(items: [restored]).records.first?.text)
        #expect(recordText.contains("LOCAL_BACKEND_UNAVAILABLE") && recordText.contains(record.id))
        #expect(!recordText.contains("hello"))
        #expect(await harness.requestIDs.isEmpty)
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
            response = ["type": .string("ready"), "version":.number(1), "interactionVersion":.number(1), "connectionId": .string("delivery-test"),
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
    var receiptReads: [String] = []
    func accept(_ id: String) { accepted.insert(id) }
    var accepted = Set<String>()
    var admissions: Int { accepted.count }
    let alwaysDrop: Bool
    let acceptFirst: Bool
    var resumes: [Int] = []
    init(loseAcknowledgement: Bool, alwaysDrop: Bool = false, acceptFirst: Bool = false) {
        self.loseAcknowledgement = loseAcknowledgement
        self.alwaysDrop = alwaysDrop
        self.acceptFirst = acceptFirst
    }
    func synchronizedSend(id: String, text: String) -> Bool {
        requestIDs.append(id)
        texts.append(text)
        if alwaysDrop { return false }
        if acceptFirst || loseAcknowledgement || requestIDs.count > 1 { accepted.insert(id) }
        return acceptFirst || requestIDs.count > 1
    }
    func handle(_ request: URLRequest) throws -> (Data, HTTPURLResponse) {
        let path = request.url!.path
        var response: [String: Any]
        if path.hasSuffix("/me") {
            response = ["deviceId": "device", "serverId": "server"]
        } else if path.hasSuffix("/sessions/session/message-queue") {
            #expect(!accepted.isEmpty && request.httpMethod == "POST")
            let body = try JSONSerialization.jsonObject(with: #require(request.httpBody)) as! [String: Any]
            #expect(body["paused"] as? Bool == false)
            resumes.append(try #require(body["generation"] as? Int))
            response = ["schemaVersion": 1, "revision": 7, "generation": 4, "paused": false, "count": 3]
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
            receiptReads.append(id)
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

private actor FailedDeliveryProbe {
    var count = 0
    func fail() throws -> (Data, HTTPURLResponse) {
        count += 1
        throw URLError(.timedOut)
    }
}
