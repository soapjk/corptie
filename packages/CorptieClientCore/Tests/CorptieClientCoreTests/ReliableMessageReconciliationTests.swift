import Foundation
import CryptoKit
import Testing
@testable import CorptieClientCore

struct ReliableMessageReconciliationTests {
    @Test func attachmentReceiptCannotBeClaimedByAnotherOwnerRequestOrOperation() async throws {
        for change in [["sessionId": "logical:old"], ["requestId": "wrong-key"], ["kind": "stop"], ["messageId": ""]] {
            let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1")!)
            let api = ClientSessionAPI(transport: BackendTransport(endpoint: endpoint, data: { request in
                #expect(request.httpMethod == "GET")
                #expect(request.url?.path == "/client/v1/commands/request_123")
                let receipt: [String: Any] = ["schemaVersion": 1, "sessionId": "logical:owner", "requestId": "request_123",
                                              "kind": "send", "status": "accepted", "updatedAt": "now", "messageId": "client:accepted"]
                let body = try JSONSerialization.data(withJSONObject: receipt.merging(change) { _, new in new })
                return (body, HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            }, bytes: { _ in throw URLError(.unsupportedURL) }))
            await #expect(throws: ClientConnectionError.self) {
                try await api.reconcileOrDeliver(sessionId: "logical:owner", requestId: "request_123", createdAt: "now",
                    text: "fixed", images: [.init(fileName: "fixed.png", data: PinnedPNG.data)], previousAttempts: 1)
            }
        }
    }

    @Test(arguments: [200, 404, 502])
    func attemptedAttachmentOnlyReadsItsReceipt(receiptStatus: Int) async throws {
        let probe = ReconciliationProbe(status: receiptStatus)
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1")!)
        let api = ClientSessionAPI(transport: BackendTransport(endpoint: endpoint,
            data: { request in try await probe.handle(request) }, bytes: { _ in throw URLError(.cancelled) }))
        do {
            let receipt = try await api.reconcileOrDeliver(sessionId: "session", requestId: "request_123",
                createdAt: "2026-10-05T00:00:00Z", text: "tiny", images: [.init(fileName: "image.png", data: Data([1]))], previousAttempts: 1)
            #expect(receipt.status == "accepted")
            #expect(receiptStatus == 200)
        } catch {
            #expect(receiptStatus != 200)
        }
        #expect(await probe.methods == ["GET"])
    }

    @Test func firstAttemptDoesNotAddAReceiptRoundTrip() async throws {
        let probe = ReconciliationProbe(status: 200)
        let api = ClientSessionAPI(transport: BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: { request in try await probe.handle(request) }, bytes: { _ in throw URLError(.cancelled) }))
        _ = try await api.reconcileOrDeliver(sessionId: "session", requestId: "request_123",
            createdAt: "2026-10-05T00:00:00Z", text: "tiny", previousAttempts: 0)
        #expect(await probe.methods == ["POST"])
    }

    @Test func attemptedTextOnlyReadsItsReceipt() async throws {
        let probe = ReconciliationProbe(status: 200)
        let api = ClientSessionAPI(transport: BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: { request in try await probe.handle(request) }, bytes: { _ in throw URLError(.cancelled) }))
        _ = try await api.reconcileOrDeliver(sessionId: "session", requestId: "request_123",
            createdAt: "2026-10-05T00:00:00Z", text: "tiny", previousAttempts: 3)
        #expect(await probe.methods == ["GET"])
    }
}

private actor ReconciliationProbe {
    let status: Int
    var methods: [String] = []
    init(status: Int) { self.status = status }
    func handle(_ request: URLRequest) throws -> (Data, HTTPURLResponse) {
        methods.append(request.httpMethod ?? "GET")
        let path = request.url!.path
        if path.hasSuffix("/capabilities") {
            return (Data(#"{"schemaVersion":1,"sessionId":"session","readMessages":true,"send":{"available":true},"stop":{"available":true},"sendImages":true,"imageUploads":{"version":1,"maximumImages":8,"maximumBytes":20971520,"chunkBytes":524288,"maximumAgeSeconds":604800}}"#.utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
        if path.contains("/image-uploads") {
            let input = try JSONSerialization.jsonObject(with: request.httpBody!) as! [String: Any]
            let sha = SHA256.hash(data: Data([1])).map { String(format: "%02x", $0) }.joined()
            let data = try JSONSerialization.data(withJSONObject: ["schemaVersion": 1, "uploadId": "request_123-0",
                "offset": request.httpMethod == "PUT" ? 1 : 0, "byteLength": 1, "sha256": input["sha256"] ?? sha])
            return (data, HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
        if request.httpMethod == "GET", status != 200 {
            throw ClientServiceFailure(statusCode: status, code: status == 404 ? "COMMAND_NOT_FOUND" : "UPSTREAM_UNAVAILABLE")
        }
        let body = Data(#"{"schemaVersion":1,"sessionId":"session","requestId":"request_123","kind":"send","status":"accepted","updatedAt":"now","messageId":"client:accepted"}"#.utf8)
        return (body, HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
    }
}
