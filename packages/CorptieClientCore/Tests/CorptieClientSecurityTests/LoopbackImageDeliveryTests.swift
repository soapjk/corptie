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
            receivedImages.append(try Data(contentsOf: URL(fileURLWithPath: body["sourcePath"] as! String)))
            persistedBeforeImport = persistedBeforeImport && FileManager.default.fileExists(atPath:
                directory.appendingPathComponent(String(messageID.dropFirst("message:".count)) + ".sealed").path)
            if loseFirstImportReply { loseFirstImportReply = false; throw URLError(.networkConnectionLost) }
            return response(url, 200, ["managedPath": "chat-resources/session/images/import-\(id)/image.png"])
        }
        if request.httpMethod == "POST" {
            let body = try JSONSerialization.jsonObject(with: request.httpBody!) as! [String: Any]
            let images = body["images"] as! [[String: Any]]
            guard images.count == 1, images[0]["managedPath"] != nil else { throw URLError(.badServerResponse) }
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
        let bytes = Data([1, 2, 3, 4])
        _ = try await sender.send(request(id), baseURL: base, sessionID: "session", messageID: id,
            images: [.init(fileName: "clipboard.png", data: bytes)], onPersisted: { await server.markPersisted() })
        await sender.stopRecovery()
        let ids = await server.importIDs
        let received = await server.receivedImages
        let posts = await server.posts
        let saved = await server.persistedBeforeImport
        let notified = await server.notifiedBeforeTransport
        XCTAssertEqual(ids.count, 2)
        XCTAssertEqual(Set(ids).count, 1)
        XCTAssertEqual(received, [bytes, bytes])
        XCTAssertEqual(posts, 1)
        XCTAssertTrue(saved)
        XCTAssertTrue(notified)
        let pending = try await outbox.all()
        XCTAssertTrue(pending.isEmpty)
    }
    func testInitialImageMessageRecoversByReceiptAlone() async throws {
        actor Receiver {
            var ids: [String] = []
            var received: [Data] = []
            func accept(_ record: ReliableOutgoingMessage, _ messageID: String) throws -> String {
                ids.append(record.id)
                received.append(contentsOf: record.images.map(\.data))
                if ids.count == 1 { throw URLError(.networkConnectionLost) }
                return messageID
            }
        }
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let id = UUID().uuidString
        let bytes = Data([1, 2, 3])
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
            _ = try await sender.sendInitialMessage(baseURL: base, sessionID: "session", messageID: "message:" + id,
                deliveryID: "delivery:" + id, text: "hello", managedPaths: [], images: [.init(fileName: "image.png", data: bytes)])
            XCTFail("First receipt should be lost")
        } catch LoopbackSubmissionError.awaitingConfirmation {}
        for _ in 0..<100 {
            if try await outbox.record(id: id) == nil { break }
            try await Task.sleep(for: .milliseconds(20))
        }
        await sender.stopRecovery()
        let ids = await receiver.ids
        let images = await receiver.received
        XCTAssertEqual(ids, [id])
        XCTAssertEqual(images, [bytes])
        let record = try await outbox.record(id: id)
        XCTAssertNil(record)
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
        await sender.stopRecovery()
        let pending = try await outbox.all()
        XCTAssertEqual(pending.count, 1)
        XCTAssertEqual(pending.first?.state, .waiting)
    }

    func testUnavailableBackendKeepsBytesAcrossOutboxReopenAndResumesWithoutOriginal() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let key = SymmetricKey(size: .bits256), id = "message:" + UUID().uuidString
        let outbox = ReliableMessageOutbox(directory: root, key: key)
        let server = ImageDeliveryServer(messageID: id, directory: root)
        await server.setOnline(false)
        let sender = LoopbackMessageSender(outbox: outbox, transport: { try await server.respond($0) })
        let bytes = Data([8, 7, 6])
        do {
            _ = try await sender.send(request(id), baseURL: base, sessionID: "session", messageID: id,
                images: [.init(fileName: "clipboard.png", data: bytes)], onPersisted: { await server.markPersisted() })
            XCTFail("An offline send must remain pending")
        } catch LoopbackSubmissionError.awaitingConfirmation {}
        await sender.stopRecovery()
        let reopened = ReliableMessageOutbox(directory: root, key: key)
        let pending = try await reopened.all()
        XCTAssertEqual(pending.count, 1)
        XCTAssertEqual(pending.first?.images.first?.data, bytes)
        await server.setOnline(true)
        let resumed = LoopbackMessageSender(outbox: reopened, transport: { try await server.respond($0) })
        await resumed.resume(baseURL: base)
        for _ in 0..<100 {
            if try await reopened.all().isEmpty { break }
            try await Task.sleep(for: .milliseconds(50))
        }
        await resumed.stopRecovery()
        let remaining = try await reopened.all()
        let posts = await server.posts
        XCTAssertTrue(remaining.isEmpty)
        XCTAssertEqual(posts, 1)
    }
}
