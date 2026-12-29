import Foundation
import Testing
import CorptieClientCore

struct DeviceAutomationTests {
    private func client(mismatched: Bool = false) throws -> ClientControlAPI {
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1:47321")!)
        return ClientControlAPI(transport: BackendTransport(endpoint: endpoint, data: { request in
            let url = try #require(request.url)
            #expect(url.path.hasSuffix("/control/automations/same"))
            let value: [String: Any]
            if request.httpMethod == "POST" {
                let data = try #require(request.httpBody)
                let body = try #require(JSONSerialization.jsonObject(with: data) as? [String: Any])
                #expect(body["confirmed"] as? Bool == true)
                #expect(body["expectedResourceVersion"] as? Int == 9)
                #expect(body["logicalSessionId"] as? String == "logical:a")
                let requestID = try #require(body["requestId"] as? String)
                value = ["requestId": requestID, "kind": "automation_run", "status": "completed",
                         "commandResult": ["id": mismatched ? "other" : "same", "status": "queued"]]
            } else {
                value = ["id": "same", "logicalSessionId": "logical:a", "resourceVersion": 9,
                         "status": "active", "actions": ["run"], "runs": []]
            }
            return (try JSONSerialization.data(withJSONObject: value),
                    HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }, bytes: { _ in throw ClientConnectionError.invalidResponse }))
    }

    @Test func exactLogicalSessionVersionAndActionAreRequired() async throws {
        let item = try JSONDecoder().decode(ClientControlItem.self, from:
            Data(#"{"id":"same","name":"Task","logicalSessionId":"logical:a"}"#.utf8))
        let other = try JSONDecoder().decode(ClientControlItem.self, from:
            Data(#"{"id":"same","name":"Task","logicalSessionId":"logical:b"}"#.utf8))
        let api = try client()
        let detail = try await api.automation(item)
        let status = try await api.perform(.run, on: detail)
        #expect(status == "queued")
        await #expect(throws: ClientConnectionError.invalidCredential) { try await api.perform(.cancel, on: detail) }
        await #expect(throws: ClientConnectionError.invalidResponse) { try await api.automation(other) }
        let bad = try client(mismatched: true)
        await #expect(throws: ClientConnectionError.invalidResponse) { try await bad.perform(.run, on: detail) }
    }
}
