import CorptieClientCore
import Foundation
import Testing
@testable import CorptieMac

@Suite(.serialized)
@MainActor
struct SessionForkAPITests {
    @Test func onlyConfirmedFieldsAreSentForAnIndependentWorkerFork() async throws {
        SessionForkURLProtocol.handler = { request in
            #expect(request.httpMethod == "POST")
            #expect(request.url?.path == "/sessions/source/fork")
            let body = try requestBody(request)
            let json = try #require(JSONSerialization.jsonObject(with: body) as? [String: String])
            #expect(Set(json.keys) == Set(["requestId", "itemId", "sourceBindingId", "title", "priority"]))
            #expect(json["requestId"] == "request-123")
            #expect(json["itemId"] == "answer")
            #expect(json["sourceBindingId"] == "binding")
            #expect(json["title"] == "Branch")
            #expect(json["description"] == nil)
            #expect(json["acceptanceCriteria"] == nil)
            #expect(json["verificationCriteria"] == nil)
            #expect(json["priority"] == "high")
            return (200, #"{"schemaVersion":1,"sourceSessionId":"source","sourceItemId":"answer","session":{"id":"session:target","sessionKind":"worker","logicalSessionId":"session:target","workerSessionId":"session:target","title":"Branch","agent":"Agent","status":"complete","progress":0,"summary":"","suggestedOptions":null,"suggestedPrompt":null,"activityStatus":null,"updatedAt":"2026-09-28T00:00:00Z","accent":"cyan"},"workerSessionId":"session:target"}"#)
        }
        let transport = try BackendTransport(endpoint: BackendEndpoint(URL(string: "http://127.0.0.1:9999")!),
                                              configuration: makeSession().configuration)
        let result = try await SessionForkAPI(sdk: ClientSessionForkAPI(transport: transport, route: .desktop)).createSessionFork(
            .init(sessionID: "source", itemID: "answer"), requestID: "request-123",
            sourceBindingID: "binding", title: "Branch",
             priority: "high"
        )
        #expect(result.session.id == "session:target")
        #expect(result.workerSessionId == "session:target")
        #expect(result.session.logicalSessionId == result.workerSessionId)
        #expect(result.session.parentLogicalSessionId == nil)
    }

    private func makeSession() -> URLSession {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [SessionForkURLProtocol.self]
        return URLSession(configuration: configuration)
    }
}

private func requestBody(_ request: URLRequest) throws -> Data {
    if let body = request.httpBody { return body }
    let stream = try #require(request.httpBodyStream)
    stream.open()
    defer { stream.close() }
    var body = Data()
    var buffer = [UInt8](repeating: 0, count: 4096)
    while true {
        let count = stream.read(&buffer, maxLength: buffer.count)
        if count < 0 { throw stream.streamError ?? URLError(.cannotDecodeRawData) }
        if count == 0 { return body }
        body.append(contentsOf: buffer.prefix(count))
    }
}

private final class SessionForkURLProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var handler: ((URLRequest) throws -> (Int, String))?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        do {
            guard let handler = Self.handler else { throw URLError(.badServerResponse) }
            let (status, body) = try handler(request)
            let response = HTTPURLResponse(
                url: request.url!, statusCode: status, httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "application/json"]
            )!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data(body.utf8))
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}
}
