import Foundation
import Testing
import CorptieClientCore
@testable import CorptieClientSecurity

struct CloudRelayTransportTests {
    #if os(macOS)
    @Test(.enabled(if: ProcessInfo.processInfo.environment["CORPTIE_RELAY_DESKTOP"] != nil),
          .timeLimit(.minutes(1)), arguments: ["mac", "mobile"])
    func windowsInterop(kind: String) async throws {
        struct Fixture: Decodable { let port: Int; let target: CloudDevice; let serverId: UUID; let deviceId: UUID }
        let desktop = try #require(ProcessInfo.processInfo.environment["CORPTIE_RELAY_DESKTOP"])
        let key = CloudRelayDeviceKey(), device = UUID()
        let peer = Process(), input = Pipe(), output = Pipe()
        peer.currentDirectoryURL = URL(fileURLWithPath: desktop)
        peer.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        peer.arguments = ["node", "--import", "tsx", "tests/windowsRelayFixture.mjs",
                          device.uuidString.lowercased(), key.publicKeyBase64, kind]
        peer.standardInput = input
        peer.standardOutput = output
        try peer.run()
        defer {
            try? input.fileHandleForWriting.close()
            peer.waitUntilExit()
            #expect(peer.terminationStatus == 0)
        }
        let fixture = try JSONDecoder().decode(Fixture.self, from: output.fileHandleForReading.availableData)
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1:\(fixture.port)")!)
        let channel = try await CloudRelayClientChannel.connect(cloudEndpoint: endpoint, accessToken: "apple-fixture",
            deviceID: device, target: fixture.target, deviceKey: key)
        let client = CloudRelayHTTPClient(endpoint: endpoint, channel: channel)
        do {
            let scope = try await client.workspaceIdentity(for: fixture.target)
            #expect(scope.hostID == fixture.serverId && scope.principalID == fixture.deviceId)
            let transport = client.transport()
            let read = try endpoint.request(path: ["client","v1","fixture","new-action"])
            var write = read
            write.httpMethod = "POST"
            await #expect(throws: ClientUpdateRequired(target: .client, feature: "fixture.edit", required: 2)) {
                try await transport.data(for: write)
            }
            let denied = try endpoint.request(path: ["client","v1","fixture","private"])
            await #expect(throws: ClientServiceFailure(statusCode: 403, code: "ACCESS_DENIED")) {
                try await transport.data(for: denied)
            }
            let (body, _) = try await transport.data(for: read)
            #expect(body == Data(#"{"available":true}"#.utf8))
            let mismatch = try await transport.openSessionSyncSocket()
            try await mismatch.send("reject-version")
            await #expect(throws: SyncMergeError.unsupported) { try await mismatch.receive() }
            mismatch.close()
            let socket = try await transport.openSessionSyncSocket()
            let message = String(repeating: "同步", count: 6000)
            try await socket.send(message)
            let reply = try await socket.receive()
            #expect(reply == Data(message.utf8))
            socket.close()
            await client.close()
        } catch {
            await client.close()
            throw error
        }
    }
    #endif

    @Test func mediaAllowanceOnlyAppliesToCreationRequests() {
        let normal = CloudRelayHTTPClient.maximumRequestBytes
        for path in ["/client/v1/chats/create", "/client/v1/hosts/h/api/client/v1/projects/p/worker-sessions"] {
            #expect(CloudRelayHTTPClient.requestLimit(method: "POST", path: path) == 29 * 1024 * 1024)
            #expect(CloudRelayHTTPClient.requestLimit(method: "GET", path: path) == normal)
        }
        #expect(CloudRelayHTTPClient.requestLimit(method: "POST", path: "/client/v1/projects/create") == normal)
    }

    @Test(.timeLimit(.minutes(1))) func sessionSocketPreservesFrameBoundariesAcrossRelayChunks() async throws {
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1")!)
        let channel = RelayLoopbackChannel()
        let client = CloudRelayHTTPClient(endpoint: endpoint, channel: channel)
        let socket = try await client.transport().openSessionSyncSocket()
        let body = String(repeating: "正文", count: 9000)
        try await socket.send(body)
        try await socket.send("next")
        let first = try await socket.receive()
        let second = try await socket.receive()
        #expect(first == Data(body.utf8))
        #expect(second == Data("next".utf8))
        socket.close()
        await client.close()
    }
    @Test func imageVariantSurvivesRelayResponseHeaderAllowlist() throws {
        let response = try #require(HTTPURLResponse(url: URL(string: "http://localhost/image")!, statusCode: 200,
            httpVersion: nil, headerFields: ["X-Corptie-Image-Variant":"preview", "Content-Length":"100"])!)
        let headers = CloudRelayMacAgent.responseHeaders(response)
        #expect(headers.contains { $0.key.lowercased() == "x-corptie-image-variant" && $0.value == "preview" })
    }
    @Test func closedConnectionWindowRejectsUnknownExpiredAndEvictedIDs() {
        var window = CloudRelayClosedConnectionWindow()
        let now = Date(timeIntervalSince1970: 1000), id = UUID()
        #expect(!window.contains(id, at: now))
        window.record(id, at: now)
        #expect(window.contains(id, at: now.addingTimeInterval(59)))
        #expect(!window.contains(id, at: now.addingTimeInterval(60)))
        #expect(!window.contains(id, at: now.addingTimeInterval(-1)))
        for index in 1...256 { window.record(UUID(), at: now.addingTimeInterval(Double(index) / 1000)) }
        #expect(window.entries.count == 256)
        #expect(!window.contains(id, at: now.addingTimeInterval(1)))
        window.record(UUID(), at: now.addingTimeInterval(61))
        #expect(window.entries.count == 1)
    }
    @Test func onlyAllowlistedProtocolCloseReasonsReachLogs() {
        #expect(ConnectionDiagnostic.closeReason(Data("unknown relay connection".utf8)) == "unknown relay connection")
        #expect(ConnectionDiagnostic.closeReason(Data("relay peer is offline".utf8)) == "relay peer is offline")
        #expect(ConnectionDiagnostic.closeReason(Data("Bearer SECRET https://private.invalid".utf8)) == "unclassified")
        #expect(ConnectionDiagnostic.closeReason(nil) == "absent")
        #expect(ConnectionDiagnostic.closeReason(Data(repeating: 65, count: 1024)) == "absent")
    }
    @Test func diagnosticsNeverIncludeErrorDescriptionsURLsOrUnrecognizedServerText() {
        let secret = "Bearer SECRET https://private.invalid/message?token=SECRET"
        #expect(ConnectionDiagnostic.failure(NSError(domain: "private", code: 1,
            userInfo: [NSLocalizedDescriptionKey: secret])) == "unclassified")
        #expect(ConnectionDiagnostic.failure(ClientServiceFailure(statusCode: 502, code: secret)) == "http:502:other")
        #expect(ConnectionDiagnostic.failure(URLError(.timedOut)) == "url:-1001")
        #expect(ConnectionDiagnostic.failure(CancellationError()) == "cancelled")
        #expect(ConnectionDiagnostic.failure(CloudRelayTransportError.disconnected) == "relay:disconnected")
    }
    @Test func localRelayIdentityComesOnlyFromAuthenticatedPeerNotMobileHeaders() throws {
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1:4311")!)
        let peer = UUID()
        let message = CloudRelayApplicationMessage.request(id: UUID(), method: "POST",
            path: "/client/v1/sessions/session/message-deliveries", headers: [
                "X-Corptie-Relay-Cloud-Device-Id": UUID().uuidString,
                "Authorization": "Bearer forged", "Content-Type": "application/json"
            ], body: Data("{}".utf8))
        let request = try CloudRelayMacAgent.localRequest(message, peerID: peer, endpoint: endpoint)
        #expect(request.value(forHTTPHeaderField: "X-Corptie-Relay-Cloud-Device-Id") == peer.uuidString.lowercased())
        #expect(request.value(forHTTPHeaderField: "Authorization") == nil)
        #expect(request.value(forHTTPHeaderField: "Content-Type") == "application/json")
        let identity = CloudRelayApplicationMessage.request(id: UUID(), method: "GET",
            path: "/client/v1/me", headers: ["X-Corptie-Route-Info": "1", "X-Corptie-Host-Principal": "other"])
        let probe = try CloudRelayMacAgent.localRequest(identity, peerID: peer, endpoint: endpoint)
        #expect(probe.value(forHTTPHeaderField: "X-Corptie-Route-Info") == "1")
        #expect(probe.value(forHTTPHeaderField: "X-Corptie-Host-Principal") == nil)
    }
    @Test func forwardedRequestsAndSyncKeepTheSameTargetUnderTheAuthenticatedPeer() async throws {
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1:4311")!)
        let channel = RelayLoopbackChannel()
        let client = CloudRelayHTTPClient(endpoint: endpoint, channel: channel)
        let peer = UUID(), principal = UUID(), id = UUID()
        let host = ClientSharedHost(hostId: id, name: "Server", scope: "workspace", principalId: principal)
        let transport = try client.transport().workspaceTransport(to: host)
        _ = try await transport.data(for: endpoint.request(path: ["client", "v1", "resources"]))
        let socket = try await transport.openSessionSyncSocket()
        let requests = await channel.requests
        try #require(requests.count == 2)
        let local = try CloudRelayMacAgent.localRequest(requests[0], peerID: peer, endpoint: endpoint)
        #expect(local.url?.path == "/client/v1/hosts/" + id.uuidString.lowercased() + "/api/client/v1/resources")
        #expect(local.value(forHTTPHeaderField: "X-Corptie-Host-Principal") == principal.uuidString.lowercased())
        #expect(local.value(forHTTPHeaderField: "X-Corptie-Relay-Cloud-Device-Id") == peer.uuidString.lowercased())
        #expect(requests[1].kind == .hostSyncOpen)
        #expect(requests[1].body == Data(id.uuidString.utf8))
        #expect(try requests[1].targetPrincipal() == principal)
        socket.close()
        await client.close()
    }
    @Test func unansweredRelayRequestHasDeadlineAndDoesNotReplayMutation() async throws {
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1")!)
        let channel = SilentRelayChannel(sendHead: false)
        let client = CloudRelayHTTPClient(endpoint: endpoint, channel: channel)
        var request = try endpoint.request(path: ["command"])
        request.httpMethod = "POST"
        request.timeoutInterval = 0.05
        do { _ = try await client.transport().data(for: request); Issue.record("Expected timeout") }
        catch { #expect((error as? URLError)?.code == .timedOut) }
        #expect(await channel.requestCount == 1)
        await client.close()
        #expect(!(await client.isUsable()))
        await #expect(throws: CloudRelayTransportError.disconnected) { try await client.transport().data(for: request) }
    }

    @Test(arguments: [false, true]) func relayStreamBoundsFirstResponseAndIdleTime(sendHead: Bool) async throws {
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1")!)
        let channel = SilentRelayChannel(sendHead: sendHead)
        let client = CloudRelayHTTPClient(endpoint: endpoint, channel: channel)
        var request = try endpoint.request(path: ["events"])
        request.timeoutInterval = 0.05
        do {
            let (bytes, _) = try await client.transport().bytes(for: request)
            for try await _ in bytes {}
            Issue.record("Expected timeout")
        } catch { #expect((error as? URLError)?.code == .timedOut) }
        #expect(await channel.requestCount == 1)
        await client.close()
    }

    @Test func cancellingStreamConsumerCancelsRemoteRequest() async throws {
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1")!)
        let channel = SilentRelayChannel(sendHead: true)
        let client = CloudRelayHTTPClient(endpoint: endpoint, channel: channel)
        let (bytes, _) = try await client.transport().bytes(for: endpoint.request(path: ["events"]))
        let reader = Task { for try await _ in bytes {} }
        reader.cancel()
        _ = try? await reader.value
        for _ in 0..<30 {
            if await channel.cancelCount == 1 { break }
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(await channel.cancelCount == 1)
        await client.close()
    }

    @Test func invalidInventoryCancelsEachRelayRequestWithoutClosingTheChannel() async throws {
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1")!)
        let frame = #"{"baseRevision":0,"revision":1,"reset":true,"upserts":{"projects":[],"tasks":[],"sessions":[]},"deletes":{"projects":[],"tasks":[],"sessions":[]}}"#
        let channel = SilentRelayChannel(sendHead: true, chunk: Data("event: inventory-delta\ndata: \(frame)\n\n".utf8))
        let client = CloudRelayHTTPClient(endpoint: endpoint, channel: channel)
        let api = ClientEvents(transport: client.transport())
        for attempt in 1...3 {
            do {
                for try await _ in api.subscribeRealtime(sessionId: nil, backgroundTimelineLimit: 0) {
                    Issue.record("Unexpected legacy inventory")
                    break
                }
                Issue.record("Expected a missing workerSessions key")
            } catch DecodingError.keyNotFound(let key, _) {
                #expect(key.stringValue == "workerSessions")
            }
            for _ in 0..<100 {
                if await channel.cancelCount == attempt { break }
                try await Task.sleep(for: .milliseconds(10))
            }
            #expect(await channel.cancelCount == attempt)
            #expect(await client.isUsable())
        }
        await client.close()
    }

    @Test func fullRelayBufferCancelsTheRemoteProducer() async throws {
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1")!)
        let channel = SilentRelayChannel(sendHead: true, chunk: Data(repeating: 1, count: 8 * 1024 * 1024 + 1))
        let client = CloudRelayHTTPClient(endpoint: endpoint, channel: channel)
        let (bytes, _) = try await client.transport().bytes(for: endpoint.request(path: ["events"]))
        for _ in 0..<100 {
            if await channel.cancelCount == 1 { break }
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(await channel.cancelCount == 1)
        withExtendedLifetime(bytes) {}
        await client.close()
    }

    @Test func customBackendTransportMultiplexesDataAndStreamingResponses() async throws {
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1:4311")!)
        let channel = RelayLoopbackChannel()
        let client = CloudRelayHTTPClient(endpoint: endpoint, channel: channel)
        let transport = client.transport()

        var post = try endpoint.request(path: ["client", "v1", "messages"], query: [URLQueryItem(name: "after", value: "2")])
        post.httpMethod = "POST"
        post.setValue("application/json", forHTTPHeaderField: "Content-Type")
        post.setValue("must-not-cross", forHTTPHeaderField: "Authorization")
        post.httpBody = Data(#"{"text":"hello"}"#.utf8)
        let (body, response) = try await transport.data(for: post)
        #expect(response.statusCode == 201)
        #expect(body == Data("accepted".utf8))

        var events = try endpoint.request(path: ["client", "v2", "events"])
        events.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        let (bytes, streamResponse) = try await transport.bytes(for: events)
        #expect(streamResponse.value(forHTTPHeaderField: "Content-Type") == "text/event-stream")
        var streamed = Data()
        for try await byte in bytes { streamed.append(byte) }
        #expect(streamed == Data("event: heartbeat\ndata: {}\n\n".utf8))

        let requests = await channel.requests
        #expect(requests.count == 2)
        #expect(requests[0].path == "/client/v1/messages?after=2")
        #expect(requests[0].headers?["authorization"] == nil)
        #expect(requests[0].body == post.httpBody)
        await client.close()
    }

    @Test func relayTransportRejectsBodiesOverTheExplicitLimitBeforeSending() async throws {
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1:4311")!)
        let channel = RelayLoopbackChannel()
        let client = CloudRelayHTTPClient(endpoint: endpoint, channel: channel)
        let transport = client.transport()
        var request = try endpoint.request(path: ["upload"])
        request.httpMethod = "POST"
        request.httpBody = Data(repeating: 1, count: CloudRelayHTTPClient.maximumRequestBytes + 1)
        await #expect(throws: CloudRelayTransportError.unsupportedRequest) {
            try await transport.data(for: request)
        }
        #expect(await channel.requests.isEmpty)
    }

    @Test func relayStreamingSnapshotSurvivesBurstBeforeConsumerStarts() async throws {
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1:4311")!)
        let channel = RelayLoopbackChannel()
        let client = CloudRelayHTTPClient(endpoint: endpoint, channel: channel)
        var request = try endpoint.request(path: ["client", "v2", "events", "large"])
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        let (bytes, _) = try await client.transport().bytes(for: request)
        try await Task.sleep(for: .milliseconds(100))
        var received = Data()
        for try await byte in bytes { received.append(byte) }
        #expect(received == Data(repeating: 65, count: 256 * 1_024))
        await client.close()
    }
}

private actor SilentRelayChannel: CloudRelaySecureChannel {
    let sendHead: Bool
    let chunk: Data?
    private(set) var requestCount = 0
    private(set) var cancelCount = 0
    private var responses: [Data] = []
    private var waiter: CheckedContinuation<Data, Error>?
    private var closed = false
    init(sendHead: Bool, chunk: Data? = nil) { self.sendHead = sendHead; self.chunk = chunk }
    func send(_ plaintext: Data) async throws {
        let message = try JSONDecoder().decode(CloudRelayApplicationMessage.self, from: plaintext)
        if message.kind == .cancel { cancelCount += 1; return }
        guard message.kind == .request else { return }
        requestCount += 1
        if sendHead {
            let head = try JSONEncoder().encode(CloudRelayApplicationMessage.response(
                id: message.id, status: 200, headers: ["Content-Type": "text/event-stream"]))
            if let waiter { self.waiter = nil; waiter.resume(returning: head) }
            else { responses.append(head) }
            if let chunk {
                responses.append(try JSONEncoder().encode(CloudRelayApplicationMessage.chunk(
                    id: message.id, body: chunk, final: false)))
            }
        }
    }
    func receive() async throws -> Data {
        if closed { throw CloudRelayTransportError.disconnected }
        if !responses.isEmpty { return responses.removeFirst() }
        return try await withCheckedThrowingContinuation { waiter = $0 }
    }
    func close() async {
        closed = true
        waiter?.resume(throwing: CloudRelayTransportError.disconnected); waiter = nil
    }
}

private actor RelayLoopbackChannel: CloudRelaySecureChannel {
    private(set) var requests: [CloudRelayApplicationMessage] = []
    private var responses: [Data] = []
    private var waiter: CheckedContinuation<Data, Error>?
    private var uploads: [UUID: (CloudRelayApplicationMessage, Data)] = [:]

    func send(_ plaintext: Data) async throws {
        let message = try JSONDecoder().decode(CloudRelayApplicationMessage.self, from: plaintext)
        if message.kind == .chunk, var upload = uploads[message.id], let body = message.body {
            upload.1.append(body)
            if message.final == true {
                uploads.removeValue(forKey: message.id)
                let complete = CloudRelayApplicationMessage.request(
                    id: upload.0.id, method: upload.0.method!, path: upload.0.path!,
                    headers: upload.0.headers ?? [:], body: upload.1
                )
                try respond(to: complete)
            } else { uploads[message.id] = upload }
            return
        }
        if message.kind == .hostSyncOpen { requests.append(message); return }
        if message.kind == .syncData {
            enqueue(plaintext)
            return
        }
        guard message.kind == .request else { return }
        if message.final == false {
            uploads[message.id] = (message, Data())
            return
        }
        try respond(to: message)
    }

    private func respond(to message: CloudRelayApplicationMessage) throws {
        requests.append(message)
        if message.path?.contains("/events/large") == true {
            enqueue(try JSONEncoder().encode(CloudRelayApplicationMessage.response(
                id: message.id, status: 200, headers: ["Content-Type": "text/event-stream"]
            )))
            for index in 0..<16 {
                enqueue(try JSONEncoder().encode(CloudRelayApplicationMessage.chunk(
                    id: message.id, body: Data(repeating: 65, count: 16 * 1_024), final: index == 15
                )))
            }
        } else if message.path?.contains("/events") == true {
            enqueue(try JSONEncoder().encode(CloudRelayApplicationMessage.response(
                id: message.id, status: 200, headers: ["Content-Type": "text/event-stream"]
            )))
            enqueue(try JSONEncoder().encode(CloudRelayApplicationMessage.chunk(
                id: message.id, body: Data("event: heartbeat\ndata: {}\n\n".utf8), final: true
            )))
        } else {
            enqueue(try JSONEncoder().encode(CloudRelayApplicationMessage.response(id: message.id, status: 201, headers: [:])))
            enqueue(try JSONEncoder().encode(CloudRelayApplicationMessage.chunk(id: message.id, body: Data("accepted".utf8), final: true)))
        }
    }

    func receive() async throws -> Data {
        if !responses.isEmpty { return responses.removeFirst() }
        return try await withCheckedThrowingContinuation { waiter = $0 }
    }

    func close() async {
        waiter?.resume(throwing: CloudRelayTransportError.disconnected)
        waiter = nil
    }

    private func enqueue(_ data: Data) {
        if let waiter {
            self.waiter = nil
            waiter.resume(returning: data)
        } else {
            responses.append(data)
        }
    }
}
