import XCTest
import Foundation
import CryptoKit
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
