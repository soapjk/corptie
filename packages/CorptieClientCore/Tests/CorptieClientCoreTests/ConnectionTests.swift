import Foundation
import Testing
@testable import CorptieClientCore

struct ConnectionTests {
    @Test func streamReadyUsesOnlyRecognizedResponseIcons() async throws {
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1")!)
        for header in ["ubuntu", "../bad.svg", nil] {
            let transport = BackendTransport(endpoint: endpoint, data: { _ in throw ClientConnectionError.invalidResponse },
                bytes: { request in
                    var headers = ["Content-Type": "text/event-stream"]
                    headers["X-Corptie-Device-Icon"] = header
                    let payload = #"{"schemaVersion":2,"pushPayloads":true,"eventRecovery":"server-snapshot","deviceIcon":"windows"}"#
                    let stream = AsyncThrowingStream<Data, Error> { continuation in
                        continuation.yield(Data("event: stream-ready\ndata: \(payload)\n\n".utf8))
                        continuation.finish()
                    }
                    let response = try #require(HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: headers))
                    return (BackendByteStream(chunks: stream), response)
                })
            var updates = ClientEvents(transport: transport).subscribeRealtime(sessionId: nil).makeAsyncIterator()
            guard case .ready(let hello) = try await updates.next() else {
                Issue.record("Missing stream-ready")
                return
            }
            #expect(hello.deviceIcon == (header == "ubuntu" ? .ubuntu : nil))
        }
    }

    @Test func hostReadTransportRoutesProjectsAndRejectsWrites() async throws {
        let id = UUID()
        let endpoint = try BackendEndpoint(URL(string: "https://gateway.example")!)
        let transport = BackendTransport(endpoint: endpoint, data: { request in
            let url = try #require(request.url)
            #expect(url.path == "/client/v1/hosts/\(id.uuidString.lowercased())/api/client/v1/projects")
            #expect(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.contains(.init(name: "cursor", value: "next")) == true)
            let response = try #require(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil))
            return (Data(#"{"schemaVersion":1,"items":[],"hasMore":false,"nextCursor":null}"#.utf8), response)
        }, bytes: { _ in throw ClientConnectionError.invalidResponse })
        let target = transport.readOnlyTransport(to: ClientSharedHost(hostId: id, name: "A"))
        let page = try await ClientInventory(transport: target).projects(cursor: "next")
        #expect(page.items.isEmpty)
        var write = try endpoint.request(path: ["client", "v1", "projects", "create"])
        write.httpMethod = "POST"
        let writeRequest = write
        await #expect(throws: ClientConnectionError.outsideEndpoint) { _ = try await target.data(for: writeRequest) }
    }

    @Test func workspaceTransportPreservesTheTargetAndUsesItsSyncChannel() async throws {
        let id = UUID()
        let host = ClientSharedHost(hostId: id, name: "Linux", scope: "workspace", principalId: UUID())
        let endpoint = try BackendEndpoint(URL(string: "https://gateway.example")!)
        let base = BackendTransport(endpoint: endpoint, data: { request in
            let url = try #require(request.url)
            #expect(url.path == "/client/v1/hosts/" + id.uuidString.lowercased() + "/api/client/v1/projects/create")
            #expect(request.httpMethod == "POST")
            #expect(request.httpBody == Data("{}".utf8))
            #expect(request.value(forHTTPHeaderField: "Authorization") == nil)
            return (Data(), try #require(HTTPURLResponse(url: url, statusCode: 202, httpVersion: nil, headerFields: nil)))
        }, bytes: { _ in throw ClientConnectionError.invalidResponse }, sessionSyncSocket: {
            Issue.record("Opened the gateway session socket")
            throw ClientConnectionError.invalidResponse
        }, hostSyncSocket: { target, principal in
            #expect(target == id)
            #expect(principal == host.principalId)
            throw CancellationError()
        })
        let routed = try base.workspaceTransport(to: host)
        let sibling = try base.workspaceTransport(to: host)
        let otherGrant = try base.workspaceTransport(to: ClientSharedHost(hostId: id, name: "Linux",
            scope: "workspace", principalId: UUID()))
        #expect(routed.sharesWorkspaceConnection(with: sibling))
        #expect(!routed.sharesWorkspaceConnection(with: otherGrant))
        #expect(!routed.sharesWorkspaceConnection(with: base))
        var request = try endpoint.request(path: ["client", "v1", "projects", "create"])
        request.httpMethod = "POST"
        request.httpBody = Data("{}".utf8)
        _ = try await routed.data(for: request)
        await #expect(throws: CancellationError.self) { _ = try await routed.openSessionSyncSocket() }
        #expect(throws: ClientConnectionError.invalidCredential) {
            try base.workspaceTransport(to: ClientSharedHost(hostId: id, name: "Linux"))
        }
    }

    @Test func unpairedTransportCannotAccessBusinessOrAdminRoutes() throws {
        let endpoint = try BackendEndpoint(URL(string: "https://server.example")!)
        let transport = try BackendTransport(endpoint: endpoint, pairingOnly: true)
        var request = try endpoint.request(path: ["client", "v1", "pairing", "claim"])
        request.httpMethod = "POST"
        #expect(try transport.prepare(request).value(forHTTPHeaderField: "Authorization") == nil)
        for path in [["state", "snapshot"], ["internal", "client-devices"], ["client", "v1", "me"]] {
            #expect(throws: ClientConnectionError.outsideEndpoint) { try transport.prepare(endpoint.request(path: path)) }
        }
    }
    @Test func rejectsUnsafeEndpoints() throws {
        for value in ["http://example.com", "http://192.168.1.2", "https://u:p@example.com",
                      "https://example.com?token=secret", "https://example.com/#secret", "file:///tmp/a",
                      "https://example.com/api", "http://127.0.0.1.evil.example"] {
            #expect(throws: (any Error).self) { try BackendEndpoint(URL(string: value)!) }
        }
        #expect(try BackendEndpoint(URL(string: "http://127.0.0.1:47321")!).isLoopback)
        #expect(try BackendEndpoint(URL(string: "http://[::1]:47321")!).isLoopback)
        #expect(try !BackendEndpoint(URL(string: "https://server.example")!).isLoopback)
    }

    @Test func remoteRequiresCredentialAndBindsOrigin() throws {
        let endpoint = try BackendEndpoint(URL(string: "https://server.example")!)
        #expect(throws: ClientConnectionError.invalidCredential) { try BackendTransport(endpoint: endpoint) }
        #expect(throws: ClientConnectionError.invalidCredential) {
            try BackendTransport(endpoint: endpoint, bearerToken: "bad\r\ntoken")
        }
        let transport = try BackendTransport(endpoint: endpoint, bearerToken: "test-only")
        let request = try transport.prepare(endpoint.request(path: ["state", "snapshot"]))
        #expect(request.value(forHTTPHeaderField: "Authorization") == "Bearer test-only")
        for value in ["https://other.example/state", "http://server.example/state", "https://server.example:8443/state"] {
            #expect(throws: ClientConnectionError.outsideEndpoint) {
                try transport.prepare(URLRequest(url: URL(string: value)!))
            }
        }
        #expect(throws: ClientConnectionError.invalidEndpoint) { try endpoint.request(path: ["..", "settings"]) }
    }

    @Test func localConnectionDoesNotInheritCredentials() throws {
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1:47321")!)
        let transport = try BackendTransport(endpoint: endpoint)
        var input = try endpoint.request(path: ["state", "events"], query: [.init(name: "after", value: "42")])
        input.setValue("secret", forHTTPHeaderField: "Cookie")
        input.setValue("secret", forHTTPHeaderField: "Authorization")
        let request = try transport.prepare(input)
        #expect(request.url?.query == "after=42")
        #expect(request.value(forHTTPHeaderField: "Cookie") == nil)
        #expect(request.value(forHTTPHeaderField: "Authorization") == nil)
    }

    @Test func sharedParserPreservesHeartbeatUnicodeAndMultiline() {
        var parser = ServerSentEventParser()
        let wire = ": heartbeat\r\n\r\nid: 8\r\nevent: update\r\ndata: 中文\r\ndata: second\r\n\r\n"
        let events = wire.utf8.flatMap { parser.append($0) }
        #expect(events == [.init(id: nil, name: "", data: "", isComment: true),
                          .init(id: "8", name: "update", data: "中文\nsecond")])
    }
}
