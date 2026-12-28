import XCTest
import CryptoKit
import CorptieClientSecurity
@testable import CorptieClientCore
@testable import CorptieMac

@MainActor
final class SessionTimelineLocalOverlayTests: XCTestCase {
    func testOldCheckpointCannotMakeTheSameStoppedCoordinationTurnFailAgain() throws {
        var session = ChatPerformanceFixture.make(configuration: .init(
            turnCount: 1, rawItemCount: 3, longMessageCharacters: 32)).session
        session.shadowOwnerSessionId = "parent"
        session.executionStatus = "cancelled"
        session.executionTurn = .init(turnId: "coordination:old", bindingId: "binding",
                                      status: "cancelled", startedAt: nil, endedAt: nil)
        let state = SessionTimelineState(sessionID: session.id)
        var update = SessionViewUpdate(sessionID: session.id)
        for (index, id) in ["coordination:old", "coordination:new"].enumerated() {
            update.turns[id] = .init(turnID: id, status: "failed", outcomeSummary: nil,
                error: .init(code: "PROVIDER_TURN_FAILED", message: "failure", retryable: true), finalMessageIDs: [])
            update.latestFinishedTurnID = id
            let page = try SessionSyncPagePresentation(update)
            XCTAssertTrue(state.acceptSyncPage(page, revision: String(index + 1)))
            XCTAssertEqual(state.presenting(session).executionStatus, index == 0 ? "cancelled" : "failed")
        }
    }

    func testUnconfirmedReceiptUsesOriginalTimestampAndRecoveryRemovesOnlyItsOwnError() throws {
        let fixture = ChatPerformanceFixture.make(configuration: .init(turnCount: 1, rawItemCount: 3, longMessageCharacters: 32))
        let overlay = SessionTimelineLocalOverlay()
        let date = "2026-12-07T06:10:59Z"
        let original = overlay.acknowledge("private", messageID: "message:1", deliveryID: "d",
            to: fixture.session, residentDetail: nil, now: date, failed: true, outcomeUnknown: true)
        let unknown = overlay.recordFailure("lost ACK", for: fixture.session, detail: original, messageID: "message:1",
            createdAt: date, outcomeUnknown: true)
        let records = ConversationErrorProjection(items: unknown.items).records
        XCTAssertEqual(records.map(\.text), ["lost ACK"])
        XCTAssertEqual(records.first?.createdAt, date)
        XCTAssertEqual(records.first?.outcomeUnknown, true)
        let both = overlay.recordFailure("other", for: fixture.session, detail: unknown, messageID: "message:2")
        let clean = try XCTUnwrap(overlay.removeSubmission(messageID: "message:1", sessionID: fixture.session.id, from: both))
        let refreshed = overlay.applyingFailures(to: clean, sessionID: fixture.session.id)
        XCTAssertEqual(ConversationErrorProjection(items: refreshed.items).records.map(\.text), ["other"])
    }

    func testAttachmentFailureBeforeOutboxCreationStillHasLocationAndTrace() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let base = URL(string: "http://127.0.0.1")!
        let session = ChatPerformanceFixture.make(configuration: .init(
            turnCount: 1, rawItemCount: 3, longMessageCharacters: 32)).session
        let outbox = ReliableMessageOutbox(directory: directory, key: SymmetricKey(size: .bits256))
        let sender = LoopbackMessageSender(outbox: outbox, transport: { _ in
            XCTFail("No request should be sent when local attachment access fails")
            throw CancellationError()
        })
        var current: SessionTimelineSnapshot?
        let controller = SessionMessageController(baseURL: base, commands: SessionCommandController(),
            timelineLocalOverlay: SessionTimelineLocalOverlay(), currentSession: { nil },
            currentDetail: { current }, activeSessions: { [session] }, cachedDetail: { _ in current },
            storeDetail: { value, _ in current = value }, publishReplacement: { _ in }, selectSession: { _ in },
            loadWorkspaceRecoveryStatus: { _ in }, currentError: { nil }, reportError: { _ in }, messageSender: sender)
        let url = directory.appendingPathComponent("private-name.png")
        let image = ComposerDraftImage(local: .init(id: UUID(), fileURL: url, thumbnailURL: url, byteLength: 1))
        var failed = false
        XCTAssertTrue(controller.sendText("private-input", images: [], localImages: [image], to: session,
            reloadDetail: false, isChoiceSelection: false, onSuccess: { XCTFail() }, onFailure: { unknown in XCTAssertFalse(unknown); failed = true }))
        for _ in 0..<100 where !failed { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(failed)
        let rows = ConversationErrorProjection(items: try XCTUnwrap(current).items).records
        let error = try XCTUnwrap(rows.first?.text)
        XCTAssertTrue(error.contains("读取本机附件") && error.contains("SessionMessageController.swift:"))
        XCTAssertTrue(error.contains("NSCocoaErrorDomain") && error.contains("\nID "))
        XCTAssertFalse(error.contains("private-"))
        let saved = try await outbox.all()
        XCTAssertTrue(saved.isEmpty)
    }

    func testRestoreKeepsMissingReceiptVisibleUntilTheMatchingConfirmationArrives() async throws {
        actor Receipts {
            var attempts = 0
            func get(_ message: ReliableOutgoingMessage) throws -> ClientCommandReceipt {
                attempts += 1
                if attempts == 1 { throw ClientServiceFailure(statusCode: 404, code: "COMMAND_NOT_FOUND") }
                let receipt: [String: Any] = ["schemaVersion": 1, "sessionId": message.sessionID, "requestId": message.id,
                    "kind": "send", "status": "accepted", "updatedAt": "now", "messageId": "client:confirmed"]
                return try JSONDecoder().decode(ClientCommandReceipt.self, from: JSONSerialization.data(withJSONObject: receipt))
            }
        }
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let base = URL(string: "http://127.0.0.1")!
        let key = SymmetricKey(size: .bits256)
        let fixture = ChatPerformanceFixture.make(configuration: .init(turnCount: 1, rawItemCount: 3, longMessageCharacters: 32))
        let session = fixture.session
        let sender = LoopbackMessageSender(outbox: ReliableMessageOutbox(directory: directory, key: key),
            synchronizedSend: { _, _, _ in throw ClientServiceFailure(statusCode: 503, code: "COMMAND_OUTCOME_UNCERTAIN") })
        let id = UUID().uuidString
        do {
            _ = try await sender.submitMessage(baseURL: base, sessionID: session.id, messageID: "message:" + id,
                deliveryID: "d", text: "private", managedImages: [], images: [])
            XCTFail("Expected a lost receipt")
        } catch is ClientServiceFailure {}
        let receipts = Receipts()
        let recovery = LoopbackMessageSender(outbox: ReliableMessageOutbox(directory: directory, key: key),
            synchronizedReceipt: { try await receipts.get($0) })
        var current: SessionTimelineSnapshot?
        let controller = SessionMessageController(baseURL: base, commands: SessionCommandController(),
            timelineLocalOverlay: SessionTimelineLocalOverlay(), currentSession: { session },
            currentDetail: { current }, activeSessions: { [session] }, cachedDetail: { _ in current },
            storeDetail: { value, _ in current = value }, publishReplacement: { _ in }, selectSession: { _ in },
            loadWorkspaceRecoveryStatus: { _ in }, currentError: { nil }, reportError: { _ in }, messageSender: recovery)
        await controller.restoreFailedMessages(for: session)
        let records = ConversationErrorProjection(items: try XCTUnwrap(current).items).records
        XCTAssertEqual(records.count, 1)
        let error = try XCTUnwrap(records.first)
        XCTAssertTrue(error.outcomeUnknown && error.text.contains(id) && error.text.contains("COMMAND_NOT_FOUND"))
        XCTAssertFalse(error.text.contains("private"))
        await controller.restoreFailedMessages(for: session)
        XCTAssertTrue(try XCTUnwrap(current).items.isEmpty)
    }

    func testRestoredFailurePrecedesNewerMessagesAndRetainsRetryOnServerEcho() throws {
        let fixture = ChatPerformanceFixture.make(configuration: .init(turnCount: 1, rawItemCount: 3, longMessageCharacters: 32))
        let overlay = SessionTimelineLocalOverlay()
        var snapshot = fixture.detail
        func message(_ id: String, at: String?) -> CodexThreadItem {
            CodexThreadItem(id: id, turnId: id, turnStatus: "", type: "userMessage", title: "", text: "same",
                options: nil, status: "failed", createdAt: at)
        }
        let sentAt = "2026-12-07T10:00:00Z"
        snapshot.items = [message("earlier", at: "2026-12-07T09:00:00Z"), message("undated", at: nil),
                          message("later", at: "2026-12-07T10:00:00.100Z")]
        let first = overlay.acknowledge("same", messageID: "original", deliveryID: "delivery",
            to: fixture.session, residentDetail: snapshot, now: sentAt, failed: true, failureReason: "specific reason")
        XCTAssertEqual(first.items.map(\.id), ["earlier", "undated", "original", "later"])
        var echo = message("server", at: sentAt)
        echo.clientMessageId = "original"
        snapshot.items.insert(echo, at: 2)
        for _ in 0..<2 {
            let result = overlay.reconcile(snapshot, for: fixture.session.id)
            XCTAssertEqual(result.items.map(\.id), ["earlier", "undated", "server", "later"])
            XCTAssertEqual(result.items[2].localRetryMessageID, "original")
            XCTAssertEqual(result.items[2].processingError, "specific reason")
        }
        snapshot.items[2].userMessageStatus = "consumed"
        XCTAssertNil(overlay.reconcile(snapshot, for: fixture.session.id).items[2].localRetryMessageID)
    }

    func testImageOnlyLocalSubmissionKeepsItsPreviewWithoutServerReferences() throws {
        let fixture = ChatPerformanceFixture.make(configuration: .init(turnCount: 1, rawItemCount: 3, longMessageCharacters: 32))
        let overlay = SessionTimelineLocalOverlay()
        let image = ComposerDraftImage(local: .init(id: UUID(), fileURL: URL(fileURLWithPath: "/tmp/local-draft.png"),
            thumbnailURL: URL(fileURLWithPath: "/tmp/local-preview.png"), byteLength: 10))
        let detail = overlay.acknowledge("", localImages: [image], messageID: "local-image", deliveryID: "local-delivery",
            to: fixture.session, residentDetail: fixture.detail, now: fixture.detail.updatedAt, submitting: true)
        let item = try XCTUnwrap(detail.items.first { $0.id == "local-image" })
        XCTAssertTrue(item.timelineHasImages)
        XCTAssertTrue(item.images?.isEmpty == true)
        XCTAssertEqual(item.localDraftImages, [image])
        XCTAssertEqual(overlay.reconcile(fixture.detail, for: fixture.session.id).items.last?.localDraftImages, [image])
    }

    func testBusyOrUnacknowledgedSessionKeepsUserMessageThroughAcknowledgement() {
        let fixture = ChatPerformanceFixture.make(configuration: .init(turnCount: 1, rawItemCount: 3, longMessageCharacters: 32))
        for busy in [false, true] {
            let overlay = SessionTimelineLocalOverlay()
            var session = fixture.session
            if busy { session.executionStatus = "running" }
            let first = overlay.acknowledge("first", messageID: "first", deliveryID: "first",
                to: session, residentDetail: fixture.detail, now: fixture.detail.updatedAt, submitting: true)
            XCTAssertEqual(first.items.last?.status, "queued")
            let second = overlay.acknowledge("second", messageID: "second", deliveryID: "second",
                to: session, residentDetail: first, now: fixture.detail.updatedAt, submitting: true)
            XCTAssertEqual(second.items.last?.status, "queued")
            let queuedEntries = makeChatDisplayEntries(from: second.items.filter { $0.id == "second" })
            XCTAssertEqual(queuedEntries.map(\.id), ["message:second"])
            let accepted = overlay.acknowledge("second", messageID: "second", deliveryID: "second",
                to: session, residentDetail: second, now: fixture.detail.updatedAt)
            let confirmed = makeChatDisplayEntries(from: accepted.items.filter { $0.id == "second" })
            XCTAssertEqual(confirmed.map(\.id), ["message:second"])
            XCTAssertEqual(confirmed.last?.id, queuedEntries.last?.id)
        }
    }

    func testImmediateSubmissionCanFailWithoutDeletingAnAuthoritativeEcho() throws {
        let fixture = ChatPerformanceFixture.make(configuration: .init(turnCount: 1, rawItemCount: 3, longMessageCharacters: 32))
        let overlay = SessionTimelineLocalOverlay()
        let local = overlay.acknowledge("hello", messageID: "instant", deliveryID: "instant-delivery",
            to: fixture.session, residentDetail: fixture.detail, now: fixture.detail.updatedAt, submitting: true)
        XCTAssertEqual(local.items.last?.status, "queued")
        XCTAssertEqual(local.items.last?.sourceType, "local_submission")
        let projected = makeChatDisplayEntries(from: local.items)
        XCTAssertEqual(projected.last?.id, "message:instant")
        let failed = try XCTUnwrap(overlay.removeSubmission(messageID: "instant", sessionID: fixture.session.id, from: local))
        XCTAssertFalse(failed.items.contains { $0.id == "instant" })
        XCTAssertEqual(overlay.reconcile(fixture.detail, for: fixture.session.id), fixture.detail)
        let second = overlay.acknowledge("hello", messageID: "instant", deliveryID: "instant-delivery",
            to: fixture.session, residentDetail: fixture.detail, now: fixture.detail.updatedAt, submitting: true)
        let server = SessionTimelineLocalOverlay.detailReplacingItems(second) { item in
            var value = item
            if value.id == "instant" { value.sourceType = nil; value.userMessageStatus = "queued" }
            return value
        }
        let reconciled = overlay.reconcile(server, for: fixture.session.id)
        XCTAssertTrue(reconciled.items.contains { $0.id == "instant" && $0.userMessageStatus == "queued" })
        let retained = try XCTUnwrap(overlay.removeSubmission(messageID: "instant", sessionID: fixture.session.id, from: reconciled))
        XCTAssertEqual(retained, reconciled)
    }

    func testSessionFailureWithoutMessageProducesAnExecutionCard() {
        let fixture = ChatPerformanceFixture.make(configuration: .init(turnCount: 1, rawItemCount: 3, longMessageCharacters: 32))
        let overlay = SessionTimelineLocalOverlay()
        let detail = overlay.recordFailure("offline", for: fixture.session, detail: nil)
        let entries = ConversationTimeline.entriesForTurn(detail.items)
        XCTAssertEqual(entries.count, 1)
        XCTAssertTrue(entries.first?.isProcessGroup == true)
        XCTAssertEqual(detail.items.first?.text, "offline")
        XCTAssertEqual(overlay.applyingFailures(to: detail, sessionID: fixture.session.id).items, detail.items)
        XCTAssertEqual(overlay.applyingFailures(to: fixture.detail, sessionID: "other"), fixture.detail)
    }

    private func pausedQueue(for session: TaskSession) -> ClientMessageQueueState {
        let queue = SessionTimelineRepository.shared.state(for: session.id).messageQueue
        var update = SessionViewUpdate(sessionID: session.id)
        update.status = .live
        update.messageQueue = .init(schemaVersion: 1, revision: 4, generation: 2, count: 2, paused: true)
        queue.receive(update)
        return queue
    }

    func testAdmissionAcknowledgementAloneNeverPublishesAQueuedRow() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let outbox = ReliableMessageOutbox(directory: directory, key: SymmetricKey(size: .bits256))
        let sender = LoopbackMessageSender(outbox: outbox, synchronizedSend: { _, _, _ in "client:accepted" })
        let fixture = ChatPerformanceFixture.make(configuration: .init(turnCount: 1, rawItemCount: 3, longMessageCharacters: 32))
        var session = fixture.session
        session.logicalSessionId = "logical:queue-test"
        let queue = pausedQueue(for: session)
        defer { queue.clear() }
        let commands = SessionCommandController()
        var current = fixture.detail
        var acknowledged = false
        var resumes = 0
        let controller = SessionMessageController(baseURL: URL(string: "http://127.0.0.1")!, commands: commands,
            timelineLocalOverlay: SessionTimelineLocalOverlay(), currentSession: { session },
            currentDetail: { current }, activeSessions: { [session] }, cachedDetail: { _ in current },
            storeDetail: { value, _ in current = value }, publishReplacement: { _ in }, selectSession: { _ in },
            loadWorkspaceRecoveryStatus: { _ in }, currentError: { nil }, reportError: { _ in }, messageSender: sender,
            queueAPI: {
                XCTAssertTrue(acknowledged)
                resumes += 1
                throw URLError(.timedOut)
            })
        XCTAssertTrue(controller.sendText("pending", images: [], to: session, reloadDetail: true,
            isChoiceSelection: false, onSuccess: { acknowledged = true }, onFailure: { _ in XCTFail("Admission failed") }))
        XCTAssertEqual(current.items, fixture.detail.items)
        for _ in 0..<500 where commands.isSendingMessage(in: session.id) { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(acknowledged)
        XCTAssertEqual(resumes, 1)
        XCTAssertTrue(queue.resumeUnconfirmed)
        XCTAssertEqual(queue.pausedGeneration, 2)
        XCTAssertNil(commands.sendFailures[session.id])
        XCTAssertEqual(current.items, fixture.detail.items)
    }

    func testSubmissionWaitsForDispatchAndRejectionKeepsTheFailedRow() async throws {
        try await assertSubmissionOutcome(rejected: true)
    }

    func testUnknownDeliveryKeepsLocalSubmissionAndOutboxOwnership() async throws {
        try await assertSubmissionOutcome(rejected: false)
    }

    private func assertSubmissionOutcome(rejected: Bool) async throws {
        for reloadDetail in [true, false] {
            let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
            defer { try? FileManager.default.removeItem(at: directory) }
            let outbox = ReliableMessageOutbox(directory: directory, key: SymmetricKey(size: .bits256))
            let sender = LoopbackMessageSender(outbox: outbox, synchronizedSend: { _, _, _ in
                throw ClientServiceFailure(statusCode: rejected ? 409 : 503,
                    code: rejected ? "SESSION_BINDING_CHANGED" : "COMMAND_OUTCOME_UNCERTAIN")
            })
            let fixture = ChatPerformanceFixture.make(configuration: .init(turnCount: 1, rawItemCount: 3, longMessageCharacters: 32))
            var session = fixture.session
            session.logicalSessionId = "logical:queue-test"
            let queue = pausedQueue(for: session)
            defer { queue.clear() }
            let commands = SessionCommandController()
            var current = fixture.detail
            var callbacks: [String] = []
            let controller = SessionMessageController(baseURL: URL(string: "http://127.0.0.1")!, commands: commands,
                timelineLocalOverlay: SessionTimelineLocalOverlay(), currentSession: { reloadDetail ? session : nil },
                currentDetail: { current }, activeSessions: { [session] }, cachedDetail: { _ in current },
                storeDetail: { value, _ in current = value }, publishReplacement: { _ in }, selectSession: { _ in },
                loadWorkspaceRecoveryStatus: { _ in }, currentError: { nil }, reportError: { _ in }, messageSender: sender,
                queueAPI: { XCTFail("Rejected or unknown sends cannot resume the queue"); throw CancellationError() })
            XCTAssertTrue(controller.sendText("instant request", images: [],
                onPersisted: { callbacks.append("persisted") }, to: session, reloadDetail: reloadDetail,
                isChoiceSelection: false, onSuccess: { callbacks.append("retained") }, onFailure: { callbacks.append($0 ? "unconfirmed" : "rejected") }))
            XCTAssertEqual(current.items, fixture.detail.items)
            XCTAssertTrue(commands.isSendingMessage(in: session.id))
            for _ in 0..<500 where callbacks.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
            XCTAssertEqual(callbacks, [rejected ? "rejected" : "unconfirmed"])
            XCTAssertFalse(commands.isSendingMessage(in: session.id))
            XCTAssertEqual(queue.pausedGeneration, 2)
            let failed = current.items.filter { $0.sourceType == "local_delivery_failed" }
            XCTAssertEqual(failed.count, 1)
            XCTAssertEqual(failed.first?.status, rejected ? "failed" : "unknown")
            XCTAssertEqual(failed.first?.text, "instant request")
            if !rejected { XCTAssertTrue(current.items.contains { $0.sourceType == "local_session_error" }) }
            XCTAssertNotNil(commands.sendFailures[session.id])
            for _ in 0..<100 {
                if !(try await outbox.all()).isEmpty { break }
                try await Task.sleep(for: .milliseconds(10))
            }
            let records = try await outbox.all()
            XCTAssertEqual(records.count, 1)
            XCTAssertEqual(records.first?.state, .rejected)
        }
    }

    func testAcknowledgementSurvivesDelayedSnapshotAndClearsAfterServerEcho() {
        let fixture = ChatPerformanceFixture.make(configuration: .init(
            turnCount: 1, rawItemCount: 3, longMessageCharacters: 32
        ))
        let overlay = SessionTimelineLocalOverlay()
        let local = overlay.acknowledge(
            "hello", messageID: "delivery-message", deliveryID: "delivery",
            to: fixture.session, residentDetail: fixture.detail, now: fixture.detail.updatedAt
        )
        XCTAssertEqual(local.items.last?.id, "delivery-message")
        XCTAssertEqual(
            overlay.reconcile(fixture.detail, for: fixture.session.id).items.last?.id,
            "delivery-message"
        )
        XCTAssertEqual(overlay.reconcile(local, for: fixture.session.id), local)
        // A cache containing a local row is not an authoritative server echo.
        XCTAssertEqual(overlay.reconcile(fixture.detail, for: fixture.session.id).items.last?.id, "delivery-message")
        let serverEcho = SessionTimelineLocalOverlay.detailReplacingItems(local) { item in
            var value = item
            if value.id == "delivery-message" { value.sourceType = nil }
            return value
        }
        XCTAssertEqual(overlay.reconcile(serverEcho, for: fixture.session.id), serverEcho)
        // Once echoed, the local queue no longer resurrects an acknowledged row.
        XCTAssertEqual(overlay.reconcile(fixture.detail, for: fixture.session.id), fixture.detail)
    }

    func testLocalAcknowledgementsAreSessionScopedAndCanCreateColdDetail() {
        let fixture = ChatPerformanceFixture.make(configuration: .init(
            turnCount: 1, rawItemCount: 3, longMessageCharacters: 32
        ))
        let overlay = SessionTimelineLocalOverlay()
        let cold = overlay.acknowledge(
            "hello", messageID: "cold-message", deliveryID: "delivery",
            to: fixture.session, residentDetail: nil, now: fixture.detail.updatedAt
        )
        XCTAssertEqual(cold.items.map(\.id), ["cold-message"])
        XCTAssertEqual(cold.id, fixture.session.external?.threadId ?? fixture.session.id)
        XCTAssertEqual(overlay.reconcile(fixture.detail, for: "other-session"), fixture.detail)
        XCTAssertEqual(
            overlay.reconcile(fixture.detail, for: fixture.session.id).items.last?.id,
            "cold-message"
        )
    }

    func testHandledChoiceIsRememberedWithoutResidentDetail() {
        let fixture = ChatPerformanceFixture.make(configuration: .init(
            turnCount: 1, rawItemCount: 3, longMessageCharacters: 32
        ))
        let overlay = SessionTimelineLocalOverlay()
        let itemID = fixture.detail.items[0].id
        XCTAssertNil(overlay.markChoiceHandled(choiceId: itemID, selectedOptionId: "yes", in: nil))
        let choices = SessionTimelineLocalOverlay.detailReplacingItems(fixture.detail) { item in
            CodexThreadItem(
                id: item.id, turnId: item.turnId, turnStatus: item.turnStatus,
                type: "choice", title: item.title, text: item.text,
                options: nil, status: "pending", createdAt: item.createdAt
            )
        }
        let updated = overlay.applyingHandledChoices(to: choices)
        XCTAssertEqual(updated.items[0].status, "selected")
        XCTAssertEqual(updated.items[1].status, "pending")
        XCTAssertEqual(overlay.applyingHandledChoices(to: updated), updated)
    }
}
