import XCTest
import CryptoKit
import CorptieClientSecurity
@testable import CorptieMac

@MainActor
final class SessionTimelineLocalOverlayTests: XCTestCase {
    func testImageOnlyLocalSubmissionKeepsItsPreviewWithoutServerReferences() throws {
        let fixture = ChatPerformanceFixture.make(configuration: .init(turnCount: 1, rawItemCount: 3, longMessageCharacters: 32))
        let overlay = SessionTimelineLocalOverlay()
        let image = ComposerDraftImage(local: .init(id: UUID(), fileURL: URL(fileURLWithPath: "/tmp/local-draft.png"),
            thumbnailURL: URL(fileURLWithPath: "/tmp/local-preview.png"), sha256: "test", byteLength: 10))
        let detail = overlay.acknowledge("", localImages: [image], messageID: "local-image", deliveryID: "local-delivery",
            to: fixture.session, residentDetail: fixture.detail, now: fixture.detail.updatedAt, submitting: true)
        let item = try XCTUnwrap(detail.items.first { $0.id == "local-image" })
        XCTAssertTrue(item.timelineHasImages)
        XCTAssertTrue(item.images?.isEmpty == true)
        XCTAssertEqual(item.localDraftImages, [image])
        XCTAssertEqual(overlay.reconcile(fixture.detail, for: fixture.session.id).items.last?.localDraftImages, [image])
    }

    func testBusyOrUnacknowledgedSessionKeepsSubmissionCardThroughAcknowledgement() {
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
            XCTAssertEqual(queuedEntries.last?.processReplyState, .sending)
            let accepted = overlay.acknowledge("second", messageID: "second", deliveryID: "second",
                to: session, residentDetail: second, now: fixture.detail.updatedAt)
            let confirmed = makeChatDisplayEntries(from: accepted.items.filter { $0.id == "second" })
            XCTAssertEqual(confirmed.last?.processReplyState, .waiting)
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
        XCTAssertTrue(projected.last?.isProcessGroup == true)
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

    func testSendPublishesProcessingSynchronouslyAndRejectionRemovesOnlyTheLocalRow() async throws {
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
            let sender = LoopbackMessageSender(outbox: outbox, transport: { request in
                guard rejected else { throw URLError(.cannotConnectToHost) }
                let status = request.httpMethod == "POST" ? 403 : 404
                let object = status == 403 ? ["error": "Submission rejected"] : ["code": "MESSAGE_NOT_RECEIVED"]
                return (try JSONSerialization.data(withJSONObject: object), HTTPURLResponse(url: request.url!,
                    statusCode: status, httpVersion: "HTTP/1.1", headerFields: nil)!)
            })
            let fixture = ChatPerformanceFixture.make(configuration: .init(turnCount: 1, rawItemCount: 3, longMessageCharacters: 32))
            let commands = SessionCommandController()
            var current = fixture.detail
            var callbacks: [String] = []
            let controller = SessionMessageController(baseURL: URL(string: "http://fixture.local")!, commands: commands,
                timelineLocalOverlay: SessionTimelineLocalOverlay(), currentSession: { reloadDetail ? fixture.session : nil },
                currentDetail: { current }, activeSessions: { [fixture.session] }, cachedDetail: { _ in current },
                storeDetail: { value, _ in current = value }, publishReplacement: { _ in }, selectSession: { _ in },
                loadWorkspaceRecoveryStatus: { _ in }, currentError: { nil }, reportError: { _ in }, messageSender: sender)
            XCTAssertTrue(controller.sendText("instant request", images: [],
                onPersisted: { callbacks.append("persisted") }, to: fixture.session, reloadDetail: reloadDetail,
                isChoiceSelection: false, onSuccess: { callbacks.append("retained") }, onFailure: { callbacks.append("rejected") }))
            XCTAssertEqual(current.items.last?.text, "instant request", "Publication must happen before sendText returns")
            XCTAssertEqual(current.items.last?.sourceType, "local_submission")
            for _ in 0..<500 where callbacks.count < 2 { try await Task.sleep(for: .milliseconds(10)) }
            await sender.stopRecovery()
            XCTAssertEqual(callbacks, ["persisted", rejected ? "rejected" : "retained"])
            XCTAssertEqual(current.items.contains { $0.sourceType == "local_submission" }, !rejected)
            XCTAssertEqual(commands.sendFailures[fixture.session.id] != nil, rejected)
            let records = try await outbox.all()
            XCTAssertEqual(records.count, 1)
            XCTAssertEqual(records.first?.state, rejected ? .rejected : .waiting)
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
