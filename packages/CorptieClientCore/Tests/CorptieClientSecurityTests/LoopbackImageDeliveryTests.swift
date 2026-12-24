import XCTest
import Foundation
import CryptoKit
import CorptieClientCore
@testable import CorptieClientSecurity

private actor ImageDeliveryServer {
    let messageID: String
    let directory: URL
    var online = true
    var loseFirstImportReply = true
    var loseMessageReply = true
    var importIDs: [String] = []
    var importedHashes: [String] = []
    var submittedReference: String?
    var receivedImages: [Data] = []
    var posts = 0
    var persistedBeforeImport = true
    var notifiedBeforeTransport = true
    var persisted = false
    init(messageID: String, directory: URL) { self.messageID = messageID; self.directory = directory }
    func setOnline(_ value: Bool) { online = value }
    func markPersisted() { persisted = true }
    func respond(_ request: URLRequest) throws -> (Data, URLResponse) {
        notifiedBeforeTransport = notifiedBeforeTransport && persisted
        guard online else { throw URLError(.cannotConnectToHost) }
        let url = request.url!
        if request.httpMethod == "POST", url.lastPathComponent == "images" {
            let body = try JSONSerialization.jsonObject(with: request.httpBody!) as! [String: Any]
            let id = body["importId"] as! String
            importIDs.append(id)
            let digest = body["sha256"] as! String
            importedHashes.append(digest)
            receivedImages.append(try Data(contentsOf: URL(fileURLWithPath: body["sourcePath"] as! String)))
            persistedBeforeImport = persistedBeforeImport && FileManager.default.fileExists(atPath:
                directory.appendingPathComponent(String(messageID.dropFirst("message:".count)) + ".sealed").path)
            if loseFirstImportReply { loseFirstImportReply = false; throw URLError(.networkConnectionLost) }
            return response(url, 200, ["managedPath": "chat-resources/session/images/import-\(id)/image.png",
                "referenceId": "artifact_reference:fixed", "artifactId": "artifact:fixed", "version": 2, "contentHash": digest])
        }
        if request.httpMethod == "POST" {
            let body = try JSONSerialization.jsonObject(with: request.httpBody!) as! [String: Any]
            let images = body["images"] as! [[String: Any]]
            guard images.count == 1, images[0]["managedPath"] != nil else { throw URLError(.badServerResponse) }
            submittedReference = images[0]["referenceId"] as? String
            guard images[0]["contentHash"] as? String == importedHashes.first, images[0]["artifactId"] as? String == "artifact:fixed",
                  images[0]["version"] as? Int == 2 else { throw URLError(.cannotParseResponse) }
            posts += 1
            if loseMessageReply { throw URLError(.networkConnectionLost) }
            return response(url, 200, ["accepted":true])
        }
        return posts > 0 ? response(url, 200, ["accepted":true,"messageId":messageID,"sessionId":"session"])
            : response(url, 404, ["code":"MESSAGE_NOT_RECEIVED"])
    }
    private func response(_ url: URL, _ status: Int, _ object: [String: Any]) -> (Data, URLResponse) {
        (try! JSONSerialization.data(withJSONObject: object), HTTPURLResponse(url: url, statusCode: status,
            httpVersion: "HTTP/1.1", headerFields: nil)!)
    }
}

final class LoopbackImageDeliveryTests: XCTestCase {
    private let png = Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")!
    private let base = URL(string: "http://127.0.0.1:47321")!
    private func request(_ id: String) throws -> URLRequest {
        var request = URLRequest(url: base.appending(path: "sessions/session/messages"))
        request.httpMethod = "POST"
        request.httpBody = try JSONSerialization.data(withJSONObject: ["text":"image","messageId":id,"images":[]])
        return request
    }
    func testLostImportAndMessageRepliesReuseIdentityAndPersistBeforeNetwork() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let id = "message:" + UUID().uuidString
        let outbox = ReliableMessageOutbox(directory: root, key: SymmetricKey(size: .bits256))
        let server = ImageDeliveryServer(messageID: id, directory: root)
        let sender = LoopbackMessageSender(outbox: outbox, transport: { try await server.respond($0) })
        let bytes = png
        _ = try await sender.send(request(id), baseURL: base, sessionID: "session", messageID: id,
            images: [.init(fileName: "clipboard.png", data: bytes)], onPersisted: { await server.markPersisted() })
        let ids = await server.importIDs
        let received = await server.receivedImages
        let posts = await server.posts
        let saved = await server.persistedBeforeImport
        let notified = await server.notifiedBeforeTransport
        let hashes = await server.importedHashes
        let reference = await server.submittedReference
        let hash = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
        XCTAssertEqual(hashes, [hash, hash])
        XCTAssertEqual(reference, "artifact_reference:fixed")
        XCTAssertEqual(ids, Array(repeating: String(id.dropFirst("message:".count)) + "-0", count: 2))
        XCTAssertEqual(received, [bytes, bytes])
        XCTAssertEqual(posts, 1)
        XCTAssertTrue(saved)
        XCTAssertTrue(notified)
        let pending = try await outbox.all()
        XCTAssertTrue(pending.isEmpty)
    }
    func testImageMessageRecoversByReceiptAlone() async throws {
        actor Receiver {
            var ids: [String] = []
            var received: [Data] = []
            var payloads: [String] = []
            func accept(_ record: ReliableOutgoingMessage, _ messageID: String) throws -> String {
                ids.append(record.id)
                payloads.append(record.text)
                received.append(contentsOf: record.images.map(\.data))
                if ids.count == 1 { throw URLError(.networkConnectionLost) }
                return messageID
            }
        }
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let id = UUID().uuidString
        let bytes = png
        var fixed = ClientImportedImage(managedPath: "images/fixed.png", originalPath: nil)
        fixed.referenceId = "artifact_reference:fixed"; fixed.artifactId = "artifact:fixed"; fixed.version = 2
        fixed.contentHash = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
        let outbox = ReliableMessageOutbox(directory: root, key: SymmetricKey(size: .bits256))
        let receiver = Receiver()
        let sender = LoopbackMessageSender(outbox: outbox, synchronizedSend: { record, messageID, beforeSubmission in
            try await beforeSubmission()
            return try await receiver.accept(record, messageID)
        },
                                           synchronizedReceipt: { record in
            let data = try JSONSerialization.data(withJSONObject: ["schemaVersion": 1, "requestId": id,
                "sessionId": record.sessionID, "kind": "send", "status": "accepted",
                "updatedAt": "now", "messageId": "client:accepted"])
            return try JSONDecoder().decode(ClientCommandReceipt.self, from: data)
        }, transport: { _ in throw URLError(.unsupportedURL) })
        do {
            _ = try await sender.submitMessage(baseURL: base, sessionID: "session", logicalSessionID: "logical:fixed", messageID: "message:" + id,
                deliveryID: "delivery:" + id, text: "hello", managedImages: [(fixed.managedPath, nil)], images: [.init(fileName: "image.png", data: bytes)], managedReferences: [fixed])
            XCTFail("First receipt should be lost")
        } catch let error as URLError { XCTAssertEqual(error.code, .networkConnectionLost) }
        let retained = try await outbox.record(id: id)
        XCTAssertEqual(retained?.sessionID, "logical:fixed")
        XCTAssertEqual(retained?.displaySessionID, "session")
        XCTAssertEqual(retained?.images.first?.data, bytes)
        let recovered = try await sender.resend(baseURL: base, sessionID: "session", messageID: "message:" + id)
        XCTAssertEqual(recovered, "client:accepted")
        let ids = await receiver.ids
        let images = await receiver.received
        XCTAssertEqual(ids, [id])
        XCTAssertEqual(images, [bytes])
        let payloads = await receiver.payloads
        let payload = try XCTUnwrap(payloads.first?.data(using: .utf8))
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: payload) as? [String: Any])
        let refs = try XCTUnwrap(object["images"] as? [[String: Any]])
        XCTAssertEqual(refs.first?["referenceId"] as? String, fixed.referenceId)
        XCTAssertEqual(refs.first?["artifactId"] as? String, fixed.artifactId)
        XCTAssertEqual(refs.first?["version"] as? Int, 2)
        XCTAssertEqual(refs.first?["contentHash"] as? String, fixed.contentHash)
        let record = try await outbox.record(id: id)
        XCTAssertNil(record)
    }

    func testLostRetryReceiptSurvivesRestartAndRejectsDifferentOwnerOrBytes() async throws {
        actor Host {
            var attempts = 0
            var submissions: [String] = []
            var reads = 0
            func authorize() throws {
                attempts += 1
                if attempts == 1 { throw URLError(.notConnectedToInternet) }
            }
            func submit(_ id: String) throws -> String {
                submissions.append(id)
                throw URLError(.networkConnectionLost)
            }
            func receipt(_ record: ReliableOutgoingMessage) throws -> ClientCommandReceipt {
                reads += 1
                if reads == 2 { throw ClientServiceFailure(statusCode: 403, code: "ACCESS_REVOKED") }
                let json: [String: Any] = ["schemaVersion": 1, "requestId": record.id, "kind": "send",
                    "sessionId": reads == 1 ? "logical:old" : record.sessionID,
                    "status": "accepted", "updatedAt": "now", "messageId": "client:accepted"]
                return try JSONDecoder().decode(ClientCommandReceipt.self, from: JSONSerialization.data(withJSONObject: json))
            }
        }
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let key = SymmetricKey(size: .bits256), host = Host()
        let id = UUID().uuidString, bytes = png
        let messageID = "message:" + id
        func sender(_ outbox: ReliableMessageOutbox) -> LoopbackMessageSender {
            LoopbackMessageSender(outbox: outbox, synchronizedSend: { record, _, submit in
                XCTAssertEqual(record.sessionID, "logical:owner")
                XCTAssertEqual(record.images.first?.data, bytes)
                try await host.authorize()
                try await submit()
                return try await host.submit(record.id)
            }, synchronizedReceipt: { try await host.receipt($0) }, transport: { _ in throw URLError(.unsupportedURL) })
        }
        let firstOutbox = ReliableMessageOutbox(directory: root, key: key)
        let original = sender(firstOutbox)
        func send(_ bytes: Data) async throws {
            _ = try await original.submitMessage(baseURL: base, sessionID: "display", logicalSessionID: "logical:owner",
                messageID: messageID, deliveryID: "delivery:" + id, text: "screenshot", managedImages: [],
                images: [.init(fileName: "fixed.png", data: bytes)])
        }
        do { try await send(bytes); XCTFail("Offline drafts must be retained") }
        catch let error as URLError { XCTAssertEqual(error.code, .notConnectedToInternet) }
        do { try await send(bytes + Data([0])); XCTFail("Same request key with different PNG bytes") }
        catch ReliableOutboxError.invalidIdentity {}
        do { _ = try await original.resend(baseURL: base, sessionID: "other", messageID: messageID); XCTFail("Wrong display owner") }
        catch ReliableOutboxError.invalidIdentity {}
        do { _ = try await original.resend(baseURL: base, sessionID: "display", messageID: "other:" + id); XCTFail("Wrong message prefix") }
        catch ReliableOutboxError.invalidIdentity {}
        do { _ = try await original.resend(baseURL: base, sessionID: "display", messageID: messageID); XCTFail("Reply lost") }
        catch let error as URLError { XCTAssertEqual(error.code, .networkConnectionLost) }

        let lastAttempt = try await firstOutbox.record(id: id)
        let reopened = ReliableMessageOutbox(directory: root, key: key)
        let pending = try await reopened.record(id: id)
        XCTAssertNotNil(lastAttempt?.submissionStartedAt)
        XCTAssertEqual(pending?.submissionStartedAt, lastAttempt?.submissionStartedAt)
        XCTAssertEqual(pending?.images.first?.data, bytes)
        let resumed = sender(reopened)
        do { _ = try await resumed.resend(baseURL: base, sessionID: "display", messageID: messageID); XCTFail("Old owner receipt") }
        catch LoopbackSubmissionError.awaitingConfirmation {}
        do { _ = try await resumed.resend(baseURL: base, sessionID: "display", messageID: messageID); XCTFail("Revoked read") }
        catch let error as ClientServiceFailure { XCTAssertEqual(error.statusCode, 403) }
        let retained = try await reopened.record(id: id)
        XCTAssertEqual(retained?.images.first?.data, bytes)
        let accepted = try await resumed.resend(baseURL: base, sessionID: "display", messageID: messageID)
        let posts = await host.submissions
        let attempts = await host.attempts
        let remaining = try await reopened.record(id: id)
        XCTAssertEqual(accepted, "client:accepted")
        XCTAssertEqual(posts, [id])
        XCTAssertEqual(attempts, 2)
        XCTAssertNil(remaining)
    }

    func testOnlyUserRetryMayReuseAnExactBindingRejection() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let key = SymmetricKey(size: .bits256)
        let outbox = ReliableMessageOutbox(directory: root, key: key)
        var message = ReliableOutgoingMessage(serverID: "host", deviceID: "tablet",
            sessionID: "logical:owner", displaySessionID: "display", text: "fixed",
            images: [.init(fileName: "fixed.png", data: png)])
        message.sessionSyncVersion = 1
        message.submissionStartedAt = Date()
        message.state = .rejected
        try await outbox.save(message)
        let stamp = "2026-12-07T13:36:02.482Z"
        func receipt(_ override: [String: Any] = [:]) throws -> ClientCommandReceipt {
            let value: [String: Any] = ["schemaVersion": 1, "sessionId": message.sessionID,
                "requestId": message.id, "kind": "send", "status": "rejected",
                "errorCode": "SESSION_BINDING_CHANGED", "updatedAt": stamp]
            let data = try JSONSerialization.data(withJSONObject: value.merging(override) { _, new in new })
            return try JSONDecoder().decode(ClientCommandReceipt.self, from: data)
        }
        let rejected = try receipt()
        XCTAssertFalse(message.prepareBindingRetry(rejected))
        let resumed = try await outbox.resumeFailedMessage(serverID: "host", deviceID: "tablet",
            sessionID: "display", messageID: message.messageID)
        var pending = try XCTUnwrap(resumed)
        let reopened = ReliableMessageOutbox(directory: root, key: key)
        let restored = try await reopened.record(id: message.id)
        var interrupted = try XCTUnwrap(restored)
        XCTAssertFalse(interrupted.prepareBindingRetry(rejected))
        for change in [["sessionId": "logical:other"], ["requestId": "other"], ["kind": "stop"],
                       ["status": "unknown"], ["errorCode": "ACCESS_REVOKED"], ["updatedAt": ""]] {
            let wrong = try receipt(change)
            XCTAssertFalse(pending.prepareBindingRetry(wrong))
            XCTAssertNotNil(pending.submissionStartedAt)
        }
        XCTAssertTrue(pending.prepareBindingRetry(rejected))
        XCTAssertEqual(pending.id, message.id)
        XCTAssertEqual(pending.images.first?.data, png)
        XCTAssertEqual(pending.retryRejectedAt, stamp)
        XCTAssertNil(pending.submissionStartedAt)
        XCTAssertFalse(pending.prepareBindingRetry(rejected))
    }

    func testMessageKeepsDistinctReferencesToOnePathAndRejectsMisalignment() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let outbox = ReliableMessageOutbox(directory: root, key: SymmetricKey(size: .bits256))
        let sender = LoopbackMessageSender(outbox: outbox, synchronizedSend: { record, messageID, submit in
            let json = try JSONSerialization.jsonObject(with: Data(record.text.utf8)) as? [String: Any]
            let images = try XCTUnwrap(json?["images"] as? [[String: Any]])
            XCTAssertEqual(images.compactMap { $0["referenceId"] as? String }, ["artifact_reference:first", "artifact_reference:second"])
            XCTAssertEqual(images.compactMap { $0["artifactId"] as? String }, ["artifact:one", "artifact:one"])
            XCTAssertEqual(images.compactMap { $0["version"] as? Int }, [2, 2])
            try await submit()
            return messageID
        }, transport: { _ in throw URLError(.unsupportedURL) })
        let hash = SHA256.hash(data: png).map { String(format: "%02x", $0) }.joined()
        let refs = ["first", "second"].map { id in
            var image = ClientImportedImage(managedPath: "shared.png", originalPath: nil)
            image.referenceId = "artifact_reference:" + id
            image.artifactId = "artifact:one"
            image.version = 2
            image.contentHash = hash
            return image
        }
        let id = UUID().uuidString
        func submit(_ paths: [String]) async throws {
            _ = try await sender.submitMessage(baseURL: base, sessionID: "display", logicalSessionID: "logical:owner",
                messageID: "message:" + id, deliveryID: "delivery:" + id, text: "fixed", managedImages: paths.map { ($0, nil) },
                images: [], managedReferences: refs)
        }
        do { try await submit(["other.png", "shared.png"]); XCTFail("Wrong managed path") }
        catch ReliableOutboxError.invalidIdentity {}
        try await submit(["shared.png", "shared.png"])
    }

    func testProtectedHistoricalPathCannotBeRetriedAsPlainUpload() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let outbox = ReliableMessageOutbox(directory: root, key: SymmetricKey(size: .bits256))
        let hash = SHA256.hash(data: png).map { String(format: "%02x", $0) }.joined()
        let json = #"{"artifactId":"artifact:fixed","referenceId":"artifact_reference:original","version":1,"contentHash":"\#(hash)"}"#
        let token = Data(json.utf8).base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
        let path = "chat-resources/logical-owner/images/references/" + token
        let sender = LoopbackMessageSender(outbox: outbox, synchronizedSend: { record, messageID, submit in
            let request = try JSONSerialization.jsonObject(with: Data(record.text.utf8)) as? [String: Any]
            let images = try XCTUnwrap(request?["images"] as? [[String: Any]])
            XCTAssertEqual(images.count, 1)
            XCTAssertEqual(images[0]["managedPath"] as? String, path)
            XCTAssertEqual(images[0]["referenceId"] as? String, "artifact_reference:original")
            XCTAssertEqual(images[0]["contentHash"] as? String, hash)
            XCTAssertNil(images[0]["originalPath"])
            try await submit()
            return messageID
        }, transport: { _ in throw URLError(.unsupportedURL) })
        var forged = ClientImportedImage(managedPath: path, originalPath: "/private/original")
        forged.referenceId = "artifact_reference:swapped"
        XCTAssertThrowsError(try forged.validatedPin())
        forged.artifactId = "artifact:fixed"
        forged.version = 1
        forged.contentHash = hash
        let id = UUID().uuidString
        func submit(_ refs: [ClientImportedImage]) async throws {
            _ = try await sender.submitMessage(baseURL: base, sessionID: "display", logicalSessionID: "logical:owner",
                messageID: "message:" + id, deliveryID: "delivery:" + id, text: "test", managedImages: [(path, nil)],
                images: [], managedReferences: refs)
        }
        do { try await submit([forged]); XCTFail("Swapped grant accepted") }
        catch let error as URLError { XCTAssertEqual(error.code, .badURL) }
        let saved = try await outbox.record(id: id)
        XCTAssertNil(saved)
        try await submit([])
    }

    func testCancellationAfterPersistenceNeverReturnsOwnershipToEditableDraft() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let id = "message:" + UUID().uuidString
        let outbox = ReliableMessageOutbox(directory: root, key: SymmetricKey(size: .bits256))
        let server = ImageDeliveryServer(messageID: id, directory: root)
        let sender = LoopbackMessageSender(outbox: outbox, transport: { _ in
            try await Task.sleep(for: .seconds(60))
            throw URLError(.timedOut)
        })
        let request = try request(id), base = self.base
        let operation = Task {
            try await sender.send(request, baseURL: base, sessionID: "session", messageID: id,
                images: [.init(fileName: "image.png", data: Data([1]))],
                onPersisted: { await server.markPersisted() })
        }
        for _ in 0..<100 {
            if await server.persisted { break }
            try await Task.sleep(for: .milliseconds(10))
        }
        operation.cancel()
        do { _ = try await operation.value; XCTFail("Cancellation cannot confirm delivery") }
        catch LoopbackSubmissionError.awaitingConfirmation {}
        let pending = try await outbox.all()
        XCTAssertEqual(pending.count, 1)
        XCTAssertEqual(pending.first?.state, .rejected)
    }

    func testUnavailableBackendKeepsBytesAcrossOutboxReopenAndResumesWithoutOriginal() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let key = SymmetricKey(size: .bits256), id = "message:" + UUID().uuidString
        let outbox = ReliableMessageOutbox(directory: root, key: key)
        let server = ImageDeliveryServer(messageID: id, directory: root)
        await server.setOnline(false)
        let sender = LoopbackMessageSender(outbox: outbox, transport: { try await server.respond($0) })
        let bytes = png
        do {
            _ = try await sender.send(request(id), baseURL: base, sessionID: "session", messageID: id,
                images: [.init(fileName: "clipboard.png", data: bytes)], onPersisted: { await server.markPersisted() })
            XCTFail("An offline send must remain pending")
        } catch {}
        let reopened = ReliableMessageOutbox(directory: root, key: key)
        let pending = try await reopened.all()
        XCTAssertEqual(pending.count, 1)
        XCTAssertEqual(pending.first?.images.first?.data, bytes)
        await server.setOnline(true)
        let resumed = LoopbackMessageSender(outbox: reopened, transport: { try await server.respond($0) })
        let failed = try await resumed.failedSubmissions(baseURL: base, sessionID: "session")
        XCTAssertEqual(failed.map(\.messageID), [id])
        let before = await server.posts
        XCTAssertEqual(before, 0)
        _ = try await resumed.resend(baseURL: base, sessionID: "session", messageID: id)
        let remaining = try await reopened.all()
        let posts = await server.posts
        XCTAssertTrue(remaining.isEmpty)
        XCTAssertEqual(posts, 1)
    }
}
