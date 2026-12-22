import Foundation
import Testing
@testable import CorptieClientCore

struct QueuedMessageCancellationTests {
    @Test func onlyAuthoritativelyQueuedUserMessagesCanBeCancelled() throws {
        for state in ["queued", "paused", "processing", "consumed", "failed", "cancelled"] {
            for type in ["userMessage", "agentMessage"] {
                let data = try JSONSerialization.data(withJSONObject: ["id": "m", "type": type,
                    "text": "test", "userMessageStatus": state, "queuedMessageOperationId": "operation:1"])
                let message = try JSONDecoder().decode(ClientMessage.self, from: data)
                #expect(message.cancellableQueuedMessageOperationID ==
                    (["queued", "paused"].contains(state) && type == "userMessage" ? "operation:1" : nil))
            }
        }
        #expect(ClientMessage(id: "local", text: "pending").cancellableQueuedMessageOperationID == nil)
    }

    @Test func oldCacheRetainsTheQueueOperationButAnExplicitRetirementWins() throws {
        let cached = #"{"id":"m","type":"userMessage","text":"text","userMessageStatus":"paused","queuedMessageTaskId":"op:old"}"#
        let message = try JSONDecoder().decode(ClientMessage.self, from: Data(cached.utf8))
        #expect(message.cancellableQueuedMessageOperationID == "op:old")
        let current = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(message)) as? [String: Any])
        #expect(current["queuedMessageTaskId"] == nil)
        #expect(current["queuedMessageOperationId"] as? String == "op:old")
        let retired = String(cached.dropLast()) + #","queuedMessageOperationId":null}"#
        let cleared = try JSONDecoder().decode(ClientMessage.self, from: Data(retired.utf8))
        #expect(cleared.cancellableQueuedMessageOperationID == nil)
    }

    @Test func endingAProviderReceiptWaitUsesTheOperationWithinTheSelectedSession() async throws {
        let row = #"{"id":"m","type":"userMessage","text":"text","userMessageStatus":"preparing","receiptWaitOperationId":"op:1"}"#
        let message = try JSONDecoder().decode(ClientMessage.self, from: Data(row.utf8))
        let operation = try #require(message.receiptWaitOperationId)
        let api = ClientSessionAPI(transport: BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://localhost")!),
            data: { request in
                let url = try #require(request.url)
                #expect(url.path == "/client/v1/sessions/logical:one/cancel-queued-message")
                let fields = try JSONDecoder().decode([String: String].self, from: #require(request.httpBody))
                #expect(fields == ["operationId": "op:1", "action": "end-receipt-wait"])
                return (Data(#"{"schemaVersion":1,"status":"wait-ended"}"#.utf8),
                        HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
            }, bytes: { _ in throw CancellationError() }))
        try await api.cancelQueuedMessage(sessionId: "logical:one", operationId: operation, endReceiptWait: true)
    }
}
