import XCTest
import Foundation
import CryptoKit
import CorptieClientCore
@testable import CorptieClientSecurity

private actor LostAcknowledgementServer {
    var methods: [String] = []
    var posts = 0
    var savedBeforePost = false
    let messageID: String
    let outboxDirectory: URL

    init(_ messageID: String, outboxDirectory: URL) {
        self.messageID = messageID
        self.outboxDirectory = outboxDirectory
    }

    func respond(_ request: URLRequest) throws -> (Data, URLResponse) {
        methods.append(request.httpMethod ?? "GET")
        if request.httpMethod == "POST" {
            posts += 1
            let id = String(messageID.dropFirst("message:".count))
            savedBeforePost = FileManager.default.fileExists(atPath:
                outboxDirectory.appendingPathComponent(id + ".sealed").path)
            throw URLError(.networkConnectionLost)
        }
        let accepted = posts > 0
        let body: [String: Any] = accepted
            ? ["accepted": true, "messageId": messageID, "sessionId": "session"]
            : ["code": "MESSAGE_NOT_RECEIVED"]
        return (try JSONSerialization.data(withJSONObject: body), HTTPURLResponse(url: request.url!,
            statusCode: accepted ? 200 : 404, httpVersion: "HTTP/1.1", headerFields: nil)!)
    }
}
final class LoopbackMessageSenderTests: XCTestCase {
    func testChatFileBytesSurviveFailureAndCannotChangeUnderSameIdentity() async throws {
        let base = URL(string: "http://localhost")!
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let key = SymmetricKey(size: .bits256)
        let files = [ClientDraftFile(fileName: "计划.md", data: Data("# Hello".utf8)),
                     ClientDraftFile(fileName: "archive.bin", data: Data([0, 255]))]
        let sender = LoopbackMessageSender(outbox: ReliableMessageOutbox(directory: directory, key: key),
            synchronizedSend: { record, _, _ in
                XCTAssertEqual(record.files, files)
                XCTAssertTrue(record.images.isEmpty)
                throw URLError(.notConnectedToInternet)
            })
        do {
            let request = UUID().uuidString, id = "message:" + request
            do {
                _ = try await sender.submitMessage(baseURL: base, sessionID: "s", messageID: id,
                    deliveryID: "d", text: "", managedImages: [], images: [], files: files, freshlyAllocated: true)
                XCTFail("Expected offline failure")
            } catch let error as URLError { XCTAssertEqual(error.code, .notConnectedToInternet) }
            let record = try await ReliableMessageOutbox(directory: directory, key: key).record(id: request)
            XCTAssertEqual(record?.files, files)
            let failure = try await sender.failedSubmission(baseURL: base, sessionID: "s", messageID: id)
            XCTAssertTrue(failure?.text.contains("计划.md") == true)
            do {
                _ = try await sender.submitMessage(baseURL: base, sessionID: "s", messageID: id,
                    deliveryID: "d", text: "", managedImages: [], images: [],
                    files: [.init(fileName: "计划.md", data: Data([1])), files[1]])
                XCTFail("A retry cannot change attachment bytes")
            } catch ReliableOutboxError.invalidIdentity {}
        }
    }

    func testOutboxFailureBeforePersistenceHasAReadableCauseAndRequestID() {
        let id = UUID().uuidString
        let failure = MessageDeliveryFailure(ReliableOutboxError.full, stage: "保存本机发件箱", requestID: "message:" + id)
        XCTAssertTrue(failure.detail.contains("容量上限") && failure.detail.contains("\nID " + id))
        XCTAssertTrue(failure.detail.contains("LoopbackMessageSenderTests.swift:"))
    }

    func testHTTPRejectionPreservesOnlyTypedDetailsAcrossRestart() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let key = SymmetricKey(size: .bits256), id = "message:" + UUID().uuidString
        let base = URL(string: "http://localhost")!
        let outbox = ReliableMessageOutbox(directory: directory, key: key)
        let sender = LoopbackMessageSender(outbox: outbox, transport: { request in
            let body = #"{"code":"SESSION_BUSY","message":"Busy https://host/?token=secret","data":"private-response"}"#
            return (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: 409, httpVersion: nil, headerFields: nil)!)
        })
        _ = try await sender.submitMessage(baseURL: base, sessionID: "s", messageID: id, deliveryID: "d",
            text: "private-input", managedImages: [], images: [])
        let restored = LoopbackMessageSender(outbox: ReliableMessageOutbox(directory: directory, key: key))
        let failure = try await restored.failedSubmission(baseURL: base, sessionID: "s", messageID: id)
        let detail = try XCTUnwrap(failure?.failureReason)
        XCTAssertTrue(detail.contains("SESSION_BUSY") && detail.contains("409") && detail.contains("Busy"))
        XCTAssertFalse(detail.contains("secret") || detail.contains("private-"))
    }

    func testDiagnosticsSurviveBothOutboxWritePathsAndAreReplacedOnRetry() async throws {
        let base = URL(string: "http://localhost")!
        for fast in [true, false] {
            let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
            defer { try? FileManager.default.removeItem(at: directory) }
            let key = SymmetricKey(size: .bits256), request = UUID().uuidString, id = "message:" + request
            let outbox = ReliableMessageOutbox(directory: directory, key: key)
            let sender = LoopbackMessageSender(outbox: outbox, synchronizedSend: { record, _, _ in
                let transport = URLError(.timedOut, userInfo: [NSLocalizedDescriptionKey: "private-payload"])
                throw MessageDeliveryFailure(transport, stage: "desktop.send.authenticate", requestID: record.id)
            })
            do {
                _ = try await sender.submitMessage(baseURL: base, sessionID: "s", messageID: id, deliveryID: "d",
                    text: "private-input", managedImages: [], images: [], freshlyAllocated: fast)
                XCTFail("Expected timeout")
            } catch let error as URLError { XCTAssertEqual(error.code, .timedOut) }
            let live = try await sender.failedSubmission(baseURL: base, sessionID: "s", messageID: id)
            let reason = try XCTUnwrap(live?.failureReason)
            XCTAssertTrue(reason.contains("-1001") && reason.contains("desktop.send.authenticate"))
            XCTAssertTrue(reason.contains("LoopbackMessageSenderTests.swift:") && reason.contains(request))
            XCTAssertFalse(reason.contains("private-"))
            for _ in 0..<100 {
                if try await outbox.record(id: request) != nil { break }
                try await Task.sleep(for: .milliseconds(10))
            }
            let reopened = ReliableMessageOutbox(directory: directory, key: key)
            let retry = LoopbackMessageSender(outbox: reopened, synchronizedSend: { _, _, _ in
                throw ClientServiceFailure(statusCode: 409, code: "SESSION_BUSY", message: "Busy")
            }, synchronizedReceipt: { _ in throw ClientServiceFailure(statusCode: 404, code: "COMMAND_NOT_FOUND") })
            let old = try await retry.failedSubmission(baseURL: base, sessionID: "s", messageID: id)
            XCTAssertEqual(old?.failureReason, reason)
            do {
                _ = try await retry.resend(baseURL: base, sessionID: "s", messageID: id)
                XCTFail("Expected rejection")
            } catch let error as ClientServiceFailure { XCTAssertEqual(error.code, "SESSION_BUSY") }
            let saved = try await ReliableMessageOutbox(directory: directory, key: key).record(id: request)
            let newer = try XCTUnwrap(saved?.failureDetail)
            XCTAssertTrue(newer.contains("SESSION_BUSY") && newer.contains("409") && newer.contains("Busy"))
            XCTAssertFalse(newer.contains("-1001"))
            let encrypted = try Data(contentsOf: directory.appendingPathComponent(request + ".state"))
            XCTAssertNil(encrypted.range(of: Data("SESSION_BUSY".utf8)))
        }
    }

    func testLegacyRejectionOnlyRetiresOnMatchingAcceptedReceiptWithoutSending() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let key = SymmetricKey(size: .bits256), request = UUID().uuidString, id = "message:" + request
        let base = URL(string: "http://localhost")!
        let outbox = ReliableMessageOutbox(directory: directory, key: key)
        let sender = LoopbackMessageSender(outbox: outbox, synchronizedSend: { _, _, _ in throw URLError(.timedOut) })
        do {
            _ = try await sender.submitMessage(baseURL: base, sessionID: "s", messageID: id, deliveryID: "d",
                text: "private", managedImages: [], images: [])
        } catch is URLError {}
        let old = try await outbox.record(id: request)
        var legacy = try XCTUnwrap(old)
        legacy.failureDetail = nil
        legacy.errorCode = nil
        try await outbox.save(legacy)
        for session in ["wrong", "s"] {
            let reopened = ReliableMessageOutbox(directory: directory, key: key)
            let recovery = LoopbackMessageSender(outbox: reopened, synchronizedSend: { _, _, _ in
                XCTFail("Restore must never resubmit"); throw CancellationError()
            }, synchronizedReceipt: { _ in
                let values: [String: Any] = ["schemaVersion": 1, "requestId": request, "sessionId": session,
                    "kind": "send", "status": "accepted", "messageId": "client:canonical", "updatedAt": "now"]
                return try JSONDecoder().decode(ClientCommandReceipt.self, from: JSONSerialization.data(withJSONObject: values))
            })
            let failure = try await recovery.failedSubmission(baseURL: base, sessionID: "s", messageID: id)
            XCTAssertEqual(failure?.outcomeUnknown, true)
            XCTAssertTrue(failure?.failureReason.contains(request) == true)
            do {
                let accepted = try await recovery.confirmedAfterRestart(baseURL: base, sessionID: "s", messageID: id)
                XCTAssertTrue(accepted && session == "s")
            } catch ClientConnectionError.invalidResponse { XCTAssertEqual(session, "wrong") }
            let remaining = try await reopened.all()
            XCTAssertEqual(remaining.count, session == "s" ? 0 : 1)
        }
    }

    func testRetiredTaskOnlyAddressStaysSealedAndCannotBeRetriedAsASession() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let key = SymmetricKey(size: .bits256)
        let base = URL(string: "http://localhost")!
        let requestID = UUID().uuidString
        let messageID = "message:" + requestID
        func sender() -> LoopbackMessageSender {
            LoopbackMessageSender(outbox: ReliableMessageOutbox(directory: directory, key: key),
                synchronizedSend: { _, _, _ in XCTFail("Unexpected send"); throw URLError(.cancelled) },
                synchronizedReceipt: { _ in XCTFail("Unexpected receipt lookup"); throw URLError(.cancelled) },
                transport: { _ in XCTFail("Unexpected fallback"); throw URLError(.cancelled) })
        }
        do {
            _ = try await sender().submitMessage(baseURL: base, sessionID: "task:retired", messageID: messageID,
                deliveryID: "delivery", text: "local only", managedImages: [], images: [])
            XCTFail("Retired target was admitted")
        } catch ReliableOutboxError.invalidIdentity { }
        let file = directory.appendingPathComponent(requestID + ".sealed")
        let bytes = try Data(contentsOf: file)
        let reopened = sender()
        let confirmed = try await reopened.confirmedAfterRestart(baseURL: base, sessionID: "task:retired", messageID: messageID)
        XCTAssertFalse(confirmed)
        do {
            _ = try await reopened.resend(baseURL: base, sessionID: "task:retired", messageID: messageID)
            XCTFail("Retired target was retried")
        } catch ReliableOutboxError.invalidIdentity { }
        XCTAssertEqual(try Data(contentsOf: file), bytes)
    }

    func testScopedSessionCannotUseLocalFallbackOrAnotherOwner() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let outbox = ReliableMessageOutbox(directory: directory, key: SymmetricKey(size: .bits256))
        let display = "workspace:\(UUID()):\(UUID()):logical:one"
        let disabled = LoopbackMessageSender(outbox: outbox)
        let routed = LoopbackMessageSender(outbox: outbox, synchronizedSend: { _, _, _ in
            XCTFail("A mismatched owner cannot enter delivery")
            throw ClientConnectionError.invalidCredential
        })
        for (sender, owner) in [(disabled, "logical:one"), (routed, "logical:two")] {
            do {
                _ = try await sender.submitMessage(baseURL: URL(string: "http://localhost")!, sessionID: display,
                    logicalSessionID: owner, messageID: "message:\(UUID())", deliveryID: "delivery",
                    text: "hello", managedImages: [], images: [])
                XCTFail("A missing or mismatched route must be rejected")
            } catch ClientConnectionError.outsideEndpoint { }
        }
    }

    // The Node worker integration test owns the ephemeral server and SQLite gate.
    func testNativeSenderAgainstBlockedWorker() async throws {
        guard let port = ProcessInfo.processInfo.environment["CORPTIE_TEST_BLOCKED_WORKER_PORT"].flatMap(Int.init),
              (1...65535).contains(port) else { throw XCTSkip("Requires the local worker fixture") }
        let base = URL(string: "http://127.0.0.1:\(port)")!
        let config = URLSessionConfiguration.ephemeral
        config.httpAdditionalHeaders = ["X-Corptie-Local-Client": "desktop"]
        config.timeoutIntervalForRequest = 90
        let transport = try BackendTransport(endpoint: BackendEndpoint(base), bearerToken: String(repeating: "a", count: 43), configuration: config)
        let sync = SessionSyncClient(transport: { transport })
        let handle = await sync.openSession("logical")
        for await state in handle.updates where state.status == .live { break }
        let clock = URLSession(configuration: config)
        let (configuration, _) = try await clock.data(from: base.appendingPathComponent("probe-click"))
        let createdAt = try XCTUnwrap(String(data: configuration, encoding: .utf8))
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let sender = LoopbackMessageSender(outbox: ReliableMessageOutbox(directory: directory, key: SymmetricKey(size: .bits256)),
            synchronizedSend: { record, messageID, submit in
                let receipt = try await ClientSessionAPI(transport: transport).sendSynchronized(using: sync, sessionID: "logical",
                    commandID: record.id, messageID: messageID, createdAt: createdAt, text: "hello", images: [], mentions: [], beforeSubmission: submit)
                return try XCTUnwrap(receipt.messageId)
            })
        let click = Date().timeIntervalSince1970 * 1000
        let (data, _) = try await sender.submitMessage(baseURL: base, sessionID: "logical",
            messageID: "message:00000000-0000-4000-8000-000000000001", deliveryID: "delivery", text: "hello",
            managedImages: [], images: [], freshlyAllocated: true)
        let finish = Date().timeIntervalSince1970 * 1000
        var report = URLRequest(url: base.appendingPathComponent("probe-finish"))
        report.httpMethod = "POST"
        let decoded = try JSONDecoder().decode([String:String].self, from: data)
        report.httpBody = try JSONSerialization.data(withJSONObject: ["click": click, "finish": finish, "messageId": try XCTUnwrap(decoded["messageId"])])
        _ = try await clock.data(for: report)
        XCTAssertFalse(FileManager.default.fileExists(atPath: directory.path))
        await sync.shutdown()
    }

    func testVoiceIsSealedBeforeUploadAndCannotBeReplacedOnRetry() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let key = SymmetricKey(size: .bits256)
        let outbox = ReliableMessageOutbox(directory: directory, key: key)
        let voice = try XCTUnwrap(ClientVoiceClip(pcm16: Data(repeating: 7, count: 48_000), model: "voice"))
        let id = UUID().uuidString
        let sender = LoopbackMessageSender(outbox: outbox, synchronizedSend: { record, _, _ in
            XCTAssertEqual(record.voices, [voice, voice])
            let saved = try Data(contentsOf: directory.appendingPathComponent(id + ".sealed"))
            XCTAssertNil(saved.range(of: voice.data.prefix(64)))
            throw URLError(.networkConnectionLost)
        }, transport: { _ in XCTFail("Cannot fall back to a text request"); throw CancellationError() })
        let base = URL(string: "http://127.0.0.1")!
        do {
            _ = try await sender.submitMessage(baseURL: base, sessionID: "s", messageID: "message:" + id,
                deliveryID: "delivery", text: "caption", managedImages: [], images: [], voices: [voice, voice], freshlyAllocated: true)
            XCTFail("Expected simulated transport failure")
        } catch let failure as URLError { XCTAssertEqual(failure.code, .networkConnectionLost) }
        let recovered = try await ReliableMessageOutbox(directory: directory, key: key).record(id: id)
        XCTAssertEqual(recovered?.voices, [voice, voice])
        XCTAssertEqual(recovered?.state, .rejected)
        let replacement = try XCTUnwrap(ClientVoiceClip(pcm16: Data(repeating: 8, count: 48_000), model: "voice"))
        do {
            _ = try await sender.submitMessage(baseURL: base, sessionID: "s", messageID: "message:" + id,
                deliveryID: "delivery", text: "caption", managedImages: [], images: [], voices: [voice, replacement])
            XCTFail("Cannot replace an existing clip under its request ID")
        } catch ReliableOutboxError.invalidIdentity {}
    }

    func testFreshSynchronizedMessagesNeverOpenOutbox() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        // A regular file makes it impossible to open an outbox below this path.
        try Data().write(to: directory)
        defer { try? FileManager.default.removeItem(at: directory) }
        let outbox = ReliableMessageOutbox(directory: directory.appendingPathComponent("outbox"), key: SymmetricKey(size: .bits256))
        let sender = LoopbackMessageSender(outbox: outbox, synchronizedSend: { record, id, submitted in
            XCTAssertEqual(record.images.count, record.text.contains("attached") ? 1 : 0)
            try await submitted()
            return id
        })
        for attached in [false, true] {
            let images = attached ? [ClientDraftImage(fileName: "test.png", data: Data([1]))] : []
            let (_, response) = try await sender.submitMessage(baseURL: URL(string: "http://localhost")!, sessionID: "s",
                messageID: "message:" + UUID().uuidString, deliveryID: "delivery", text: attached ? "attached" : "ordinary",
                managedImages: [], images: images, freshlyAllocated: true)
            XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 202)
        }
    }

    func testNativeFailureIsAvailableWhenOutboxCannotBeOpened() async throws {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try Data().write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        let outbox = ReliableMessageOutbox(directory: file.appendingPathComponent("outbox"), key: SymmetricKey(size: .bits256))
        let sender = LoopbackMessageSender(outbox: outbox, synchronizedSend: { _, _, _ in
            throw ClientServiceFailure(statusCode: 409, code: "SESSION_BUSY")
        })
        let base = URL(string: "http://localhost")!, id = "message:" + UUID().uuidString
        do {
            _ = try await sender.submitMessage(baseURL: base, sessionID: "s", messageID: id, deliveryID: "delivery",
                text: "hello", managedImages: [], images: [], freshlyAllocated: true)
            XCTFail("expected rejection")
        } catch let failure as ClientServiceFailure { XCTAssertEqual(failure.code, "SESSION_BUSY") }
        let failed = try await sender.failedSubmission(baseURL: base, sessionID: "s", messageID: id)
        XCTAssertEqual(failed?.errorCode, "SESSION_BUSY")
    }

    func testUnconfirmedImageIsSavedBeforeClearingAndRetryOnlyReadsAcceptedReceipt() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let key = SymmetricKey(size: .bits256)
        let base = URL(string: "http://localhost")!, request = UUID().uuidString, id = "message:" + request
        let images = [ClientDraftImage(fileName: "draft.png", data: Data([1, 2, 3]))]
        let sender = LoopbackMessageSender(outbox: ReliableMessageOutbox(directory: directory, key: key),
            synchronizedSend: { _, _, _ in throw ClientServiceFailure(statusCode: 503, code: "COMMAND_OUTCOME_UNCERTAIN") })
        let persisted = expectation(description: "outbox owns the image")
        do {
            _ = try await sender.submitMessage(baseURL: base, sessionID: "s", messageID: id, deliveryID: "d",
                text: "hello", managedImages: [], images: images, freshlyAllocated: true, onPersisted: {
                    let record = try? await ReliableMessageOutbox(directory: directory, key: key).record(id: request)
                    XCTAssertEqual(record?.images.first?.data, images[0].data)
                    XCTAssertNotNil(record?.submissionStartedAt)
                    persisted.fulfill()
                })
            XCTFail("Expected an unconfirmed send")
        } catch let error as ClientServiceFailure { XCTAssertEqual(error.code, "COMMAND_OUTCOME_UNCERTAIN") }
        await fulfillment(of: [persisted], timeout: 1)
        let restored = LoopbackMessageSender(outbox: ReliableMessageOutbox(directory: directory, key: key),
            synchronizedSend: { _, _, _ in XCTFail("Already accepted"); throw CancellationError() },
            synchronizedReceipt: { record in
                XCTAssertEqual(record.id, request)
                let data = try JSONSerialization.data(withJSONObject: ["schemaVersion": 1, "requestId": request,
                    "sessionId": "s", "kind": "send", "status": "accepted", "messageId": "client:accepted", "updatedAt": "now"])
                return try JSONDecoder().decode(ClientCommandReceipt.self, from: data)
            })
        let failure = try await restored.failedSubmission(baseURL: base, sessionID: "s", messageID: id)
        XCTAssertEqual(failure?.outcomeUnknown, true)
        let accepted = try await restored.resend(baseURL: base, sessionID: "s", messageID: id)
        XCTAssertEqual(accepted, "client:accepted")
    }

    func testManualRetryUsesOriginalRejectedReceiptAndLogicalSession() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let outbox = ReliableMessageOutbox(directory: directory, key: SymmetricKey(size: .bits256))
        let base = URL(string: "http://localhost")!, requestID = UUID().uuidString
        let id = "message:" + requestID, stamp = "2026-12-07T13:36:02.482Z"
        let sender = LoopbackMessageSender(outbox: outbox, synchronizedSend: { record, messageID, submit in
            XCTAssertEqual(record.id, requestID)
            XCTAssertEqual(record.sessionID, "logical:stable")
            XCTAssertEqual(record.displaySessionID, "s")
            XCTAssertEqual(messageID, id)
            try await submit()
            guard record.retryRejectedAt == stamp else { throw ClientServiceFailure(statusCode: 409, code: "SESSION_BINDING_CHANGED") }
            return "accepted-original"
        }, synchronizedReceipt: { _ in
            let data = try JSONSerialization.data(withJSONObject: ["schemaVersion": 1, "requestId": requestID,
                "sessionId": "logical:stable", "kind": "send", "status": "rejected", "errorCode": "SESSION_BINDING_CHANGED", "updatedAt": stamp])
            return try JSONDecoder().decode(ClientCommandReceipt.self, from: data)
        })
        do {
            _ = try await sender.submitMessage(baseURL: base, sessionID: "s", logicalSessionID: "logical:stable", messageID: id, deliveryID: "delivery",
                text: "hello", managedImages: [], images: [], freshlyAllocated: true)
            XCTFail("expected pre-submission rejection")
        } catch let error as ClientServiceFailure { XCTAssertEqual(error.code, "SESSION_BINDING_CHANGED") }
        let result = try await sender.resend(baseURL: base, sessionID: "s", messageID: id)
        XCTAssertEqual(result, "accepted-original")
        let remaining = try await outbox.record(id: requestID)
        XCTAssertNil(remaining)
    }

    func testUnsubmittedStopThenLostRetryReceiptKeepsTheLatestAttemptUntilReconciled() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let key = SymmetricKey(size: .bits256)
        let outbox = ReliableMessageOutbox(directory: directory, key: key)
        let base = URL(string: "http://localhost")!, request = UUID().uuidString
        let id = "message:" + request
        let held = LoopbackMessageSender(outbox: outbox, synchronizedSend: { _, _, _ in
            throw ClientServiceFailure(statusCode: 409, code: "QUEUE_PAUSE_UNCONFIRMED")
        }, synchronizedReceipt: { _ in XCTFail("Held frames have no receipt"); throw CancellationError() })
        do {
            _ = try await held.submitMessage(baseURL: base, sessionID: "s", messageID: id, deliveryID: "delivery",
                text: "C", managedImages: [], images: [], freshlyAllocated: true)
            XCTFail("The stop did not confirm a pause")
        } catch let error as ClientServiceFailure { XCTAssertEqual(error.code, "QUEUE_PAUSE_UNCONFIRMED") }
        let accepted = try await held.confirmedAfterRestart(baseURL: base, sessionID: "s", messageID: id)
        XCTAssertFalse(accepted)
        let before = try await outbox.record(id: request)
        XCTAssertEqual(before?.state, .rejected)
        XCTAssertNil(before?.submissionStartedAt)
        let payload = directory.appendingPathComponent(request + ".sealed")
        let original = try Data(contentsOf: payload)
        let retry = LoopbackMessageSender(outbox: outbox, synchronizedSend: { record, messageID, submit in
            XCTAssertEqual(record.id, request)
            XCTAssertEqual(messageID, id)
            try await submit()
            throw ClientServiceFailure(statusCode: 503, code: "COMMAND_OUTCOME_UNCERTAIN")
        })
        do {
            _ = try await retry.resend(baseURL: base, sessionID: "s", messageID: id)
            XCTFail("The receipt was lost")
        } catch let error as ClientServiceFailure { XCTAssertEqual(error.code, "COMMAND_OUTCOME_UNCERTAIN") }
        let restored = ReliableMessageOutbox(directory: directory, key: key)
        let unknown = try await restored.record(id: request)
        XCTAssertEqual(unknown?.errorCode, "COMMAND_OUTCOME_UNCERTAIN")
        XCTAssertNotNil(unknown?.submissionStartedAt)
        XCTAssertEqual(try Data(contentsOf: payload), original)
        let recovery = LoopbackMessageSender(outbox: restored, synchronizedReceipt: { record in
            XCTAssertEqual(record.id, request)
            let data = try JSONSerialization.data(withJSONObject: ["schemaVersion": 1, "requestId": request,
                "sessionId": "s", "kind": "send", "status": "accepted", "messageId": id, "updatedAt": "now"])
            return try JSONDecoder().decode(ClientCommandReceipt.self, from: data)
        })
        let confirmed = try await recovery.confirmedAfterRestart(baseURL: base, sessionID: "s", messageID: id)
        XCTAssertTrue(confirmed)
        let remaining = try await restored.all()
        XCTAssertTrue(remaining.isEmpty)
    }

    func testSlashCommandUsesOriginalPayloadAndOneShotTransport() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let outbox = ReliableMessageOutbox(directory: directory, key: SymmetricKey(size: .bits256))
        let sender = LoopbackMessageSender(outbox: outbox, transport: { request in
            XCTAssertEqual(request.url?.path, "/sessions/s/messages")
            XCTAssertNil(request.value(forHTTPHeaderField: "X-Corptie-Session-Sync"))
            XCTAssertEqual(request.value(forHTTPHeaderField: "x-corptie-message-trace-id"), "t")
            let body = try XCTUnwrap(try JSONSerialization.jsonObject(with: XCTUnwrap(request.httpBody)) as? [String: Any])
            XCTAssertEqual(body["text"] as? String, "/clear")
            return (Data(), HTTPURLResponse(url: request.url!, statusCode: 409, httpVersion: nil, headerFields: nil)!)
        })
        let (_, response) = try await sender.submitMessage(baseURL: URL(string: "http://localhost")!, sessionID: "s",
            messageID: "message:" + UUID().uuidString, deliveryID: "delivery", text: "/clear", managedImages: [],
            images: [], ordinary: false, trace: ("t", 1, 2))
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 409)
        let messages = try await outbox.all()
        XCTAssertTrue(messages.isEmpty)
    }

    @MainActor
    func testDefaultURLSessionTransportRefusalAfterActorCallbackRetainsDurableMessage() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let outbox = ReliableMessageOutbox(directory: directory, key: SymmetricKey(size: .bits256))
        // Exercise the production URLSession closure and its throwing async
        // frame, with no keychain or shared application state in the fixture.
        let sender = LoopbackMessageSender(outbox: outbox)
        let base = URL(string: "http://127.0.0.1:1")!
        let messageID = "message:" + UUID().uuidString
        var request = URLRequest(url: base.appending(path: "sessions/session/messages"))
        request.httpMethod = "POST"
        request.httpBody = try JSONSerialization.data(withJSONObject: ["messageId": messageID, "text": "offline"])
        @MainActor final class CallbackState { var persisted = false }
        let callback = CallbackState()
        do {
            _ = try await sender.send(request, baseURL: base, sessionID: "session", messageID: messageID,
                onPersisted: { await MainActor.run { callback.persisted = true } })
            XCTFail("An unavailable loopback service cannot confirm delivery")
        } catch LoopbackSubmissionError.awaitingConfirmation {}
        XCTAssertTrue(callback.persisted)
        let records = try await outbox.all()
        XCTAssertEqual(records.count, 1)
        XCTAssertEqual(records.first?.state, .rejected)
        XCTAssertEqual(records.first?.id, String(messageID.dropFirst("message:".count)))
    }

    func testCommittedMessageWithLostReplyIsReconciledWithoutSecondPost() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let directory = root.appendingPathComponent("LoopbackMessageOutbox")
        let messageID = "message:" + UUID().uuidString
        let server = LostAcknowledgementServer(messageID, outboxDirectory: directory)
        #if os(macOS)
        let credentialStore = MacAppCredentialStore(directory: root.appendingPathComponent("security"),
                                                    environmentId: "loopback-test")
        let sender = LoopbackMessageSender(directory: directory, credentialStore: credentialStore,
                                          transport: { try await server.respond($0) })
        #else
        let outbox = ReliableMessageOutbox(directory: directory, key: SymmetricKey(size: .bits256))
        let sender = LoopbackMessageSender(outbox: outbox, transport: { try await server.respond($0) })
        #endif
        let base = URL(string: "http://127.0.0.1:47321")!
        var request = URLRequest(url: base.appending(path: "sessions/session/messages"))
        request.httpMethod = "POST"
        request.httpBody = try JSONSerialization.data(withJSONObject: ["messageId":messageID,"text":"hello"])
        let (_, response) = try await sender.send(request, baseURL: base, sessionID: "session", messageID: messageID)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
        let methods = await server.methods
        XCTAssertEqual(methods, ["POST", "GET"])
        let posts = await server.posts
        let savedBeforePost = await server.savedBeforePost
        XCTAssertEqual(posts, 1)
        XCTAssertTrue(savedBeforePost)
        let files = try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
        XCTAssertFalse(files.contains { $0.pathExtension == "sealed" })
    }
}
