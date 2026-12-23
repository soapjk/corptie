import Foundation
import os
import Testing
import CorptieClientCore
import CorptieClientSecurity
import CryptoKit
@testable import CorptieMobileState

// Hold the first retry until the test has observed the silent recovery state.
// The retry itself no longer sleeps, so polling just the pause flag races its response.
private let pendingRetry = OSAllocatedUnfairLock<(@Sendable () -> Void)?>(initialState: nil)

@Suite(.serialized) @MainActor
struct PadRealtimeTests {
    private func takeRetry() async throws -> @Sendable () -> Void {
        for _ in 0..<200 {
            if let response = pendingRetry.withLock({ value in
                defer { value = nil }
                return value
            }) { return response }
            try await Task.sleep(for: .milliseconds(10))
        }
        throw URLError(.timedOut)
    }

    @Test func switchingServerDiscardsResidentMessagesAndCursor() async throws {
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: { _ in throw URLError(.cancelled) }, bytes: { _ in throw URLError(.cancelled) })
        let connection = PadConnection(transportOverride: transport, credentials: DeviceCredentials(serverId: "server", deviceId: "device",
            accessToken: "test", refreshToken: "test", accessExpiresAt: .greatestFiniteMagnitude, refreshExpiresAt: .greatestFiniteMagnitude))
        connection.serverID = "server"
        let defaults = UserDefaults(suiteName: UUID().uuidString)!
        let workspace = PadWorkspace(defaults: defaults)
        workspace.selection = "selected"
        workspace.prepareTimelineScope(connection)
        workspace.messages = [ClientMessage(id: "message", text: "cached reply")]
        workspace.lastTimelineRevision = 8
        workspace.saveResidentState(for: "selected")
        connection.serverID = "other-server"
        workspace.prepareTimelineScope(connection)
        #expect(workspace.messages.isEmpty)
        #expect(workspace.realtimeResumeRevisions.isEmpty)
    }
    @Test func reconnectCursorsIncludeSelectionAndResidentBackgroundTimelines() {
        let workspace = PadWorkspace()
        workspace.selection = "selected"
        workspace.lastTimelineRevision = 8
        workspace.saveResidentState(for: "selected")
        workspace.lastTimelineRevision = 10
        workspace.saveResidentState(for: "background")
        workspace.lastTimelineRevision = 8
        #expect(workspace.realtimeResumeRevisions == ["selected": 8, "background": 10])
        workspace.lastTimelineRevision = nil
        workspace.selection = "new"
        #expect(workspace.realtimeResumeRevisions["new"] == nil)
    }
    private func fixture() throws -> (PadConnection, PadWorkspace) {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [RealtimeProtocol.self]
        let transport = try BackendTransport(endpoint: BackendEndpoint(URL(string: "https://fixture.invalid")!), bearerToken: "fixture", configuration: config)
        let connection = PadConnection(transportOverride: transport)
        connection.connected = true
        let workspace = PadWorkspace()
        workspace.selection = "session:test"
        RealtimeProtocol.phase = 0
        RealtimeProtocol.rejectStreams = false
        RealtimeProtocol.cachedWindowMode = false
        RealtimeProtocol.requests = []
        return (connection, workspace)
    }

    private func pushFixture(host: String = "push-fixture.invalid") throws -> (PadConnection, PadWorkspace) {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [PushRealtimeProtocol.self]
        let transport = try BackendTransport(endpoint: BackendEndpoint(URL(string: "https://\(host)")!), bearerToken: "fixture", configuration: config)
        let connection = PadConnection(transportOverride: transport)
        connection.connected = true
        let workspace = PadWorkspace()
        workspace.selection = "session:test"
        PushRealtimeProtocol.requests = []
        PushRealtimeProtocol.rejectStreams = false
        return (connection, workspace)
    }

    @Test func managementStreamKeepsControlAndInventoryWithoutApplyingTimeline() async throws {
        let (connection, workspace) = try pushFixture()
        let live = Task { await workspace.runRealtime(connection) }
        defer { live.cancel(); PushRealtimeProtocol.stream = nil }

        for _ in 0..<40 {
            if workspace.directControlSnapshot != nil, !workspace.sessions.isEmpty { break }
            try await Task.sleep(for: .milliseconds(50))
        }

        #expect(workspace.messages.isEmpty)
        #expect(workspace.sessions.first?.executionStatus == "running")
        #expect(workspace.realtimeConnected)
        #expect(connection.lastRealtimePulseAt != nil)
        #expect(workspace.realtimeStateRevision == 7)
        #expect(workspace.hasReceivedRealtimeState)
        #expect(workspace.lastTimelineRevision == nil)
        #expect(workspace.before == nil)
        #expect(workspace.directControlSnapshot != nil)
        await workspace.inventory(connection)
        #expect(PushRealtimeProtocol.requests.count == 1)
        #expect(PushRealtimeProtocol.requests.first?.hasPrefix("/client/v2/events") == true)
        #expect(PushRealtimeProtocol.requests.first?.contains("sessionId=") == false)
        #expect(PushRealtimeProtocol.requests.first?.contains("backgroundTimelineLimit=0") == true)
        #expect(PushRealtimeProtocol.requests.first?.contains("inventoryMode=complete") == true)
        #expect(PushRealtimeProtocol.requests.first?.contains("timelineCoalescing=true") == true)

        live.cancel()
        await live.value
    }

    @Test func readyWithoutStateUsesOneBootstrapInventoryFallback() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [ReadyOnlyRealtimeProtocol.self]
        let transport = try BackendTransport(
            endpoint: BackendEndpoint(URL(string: "https://ready-only.invalid")!),
            bearerToken: "fixture",
            configuration: config
        )
        let connection = PadConnection(transportOverride: transport)
        connection.connected = true
        let workspace = PadWorkspace(initialStateRecoveryDelay: .milliseconds(10))
        ReadyOnlyRealtimeProtocol.requests = []
        let live = Task { await workspace.runRealtime(connection) }
        defer { live.cancel(); ReadyOnlyRealtimeProtocol.stream = nil }

        for _ in 0..<40 {
            if workspace.sessions.first?.id == "session:recovered" { break }
            try await Task.sleep(for: .milliseconds(25))
        }

        #expect(workspace.sessions.first?.id == "session:recovered")
        #expect(!workspace.hasReceivedRealtimeState)
        #expect(!workspace.realtimeConnected)
        #expect(workspace.capabilityRefreshRevision == 0)
        #expect(ReadyOnlyRealtimeProtocol.requests.filter { $0.hasSuffix("/projects") }.count == 1)
        #expect(ReadyOnlyRealtimeProtocol.requests.filter { $0.hasSuffix("/worker-sessions") }.count == 1)
        #expect(ReadyOnlyRealtimeProtocol.requests.filter { $0.hasSuffix("/sessions") }.count == 1)

        live.cancel()
        await live.value
        #expect(!workspace.realtimeConnected)
        #expect(workspace.realtimePausedAt != nil)
    }

    @Test func failedInventoryAfterHandshakeBacksOffUntilAnEmptyDeltaConfirmsRecovery() async throws {
        let (connection, workspace) = try pushFixture(host: "retry.invalid")
        connection.recoveryRevision = 1
        let cached = try JSONDecoder().decode(ClientStateSnapshot.self, from: Data(
            #"{"schemaVersion":2,"revision":7,"projects":[],"workerSessions":[],"sessions":[]}"#.utf8))
        workspace.applyRealtimeState(cached)
        PushRealtimeProtocol.cancelledRetries.withLock { $0 = 0 }
        let live = Task { await workspace.runRealtime(connection) }
        defer { live.cancel(); PushRealtimeProtocol.stream = nil }

        let failRetry = try await takeRetry()
        #expect(workspace.realtimePausedAt != nil)
        #expect(!workspace.realtimeConnected)
        #expect(connection.connectionStatusNotice(reconnectFailed: workspace.realtimeReconnectFailed) == nil)
        #expect(!connection.canWriteWorkspace)
        failRetry()
        for _ in 0..<200 where !workspace.realtimeReconnectFailed {
            try await Task.sleep(for: .milliseconds(20))
        }
        #expect(workspace.realtimeReconnectFailed)
        #expect(!connection.canWriteWorkspace)
        #expect(workspace.capabilityRefreshRevision == 0)
        #expect(!workspace.realtimeConnected)
        for _ in 0..<250 where !workspace.realtimeConnected {
            try await Task.sleep(for: .milliseconds(20))
        }
        #expect(PushRealtimeProtocol.cancelledRetries.withLock { $0 } == 2)
        #expect(PushRealtimeProtocol.requests.count == 3)
        #expect(workspace.realtimeConnected)
        #expect(!workspace.realtimeReconnectFailed)
        #expect(workspace.realtimePausedAt == nil)
        #expect(workspace.capabilityRefreshRevision == 1)
        #expect(connection.canWriteWorkspace)
        live.cancel(); await live.value
    }

    @Test func cachedPageRemainsReadableWhileSessionSyncConnects() async throws {
        let (connection, workspace) = try fixture()
        workspace.messages = [ClientMessage(id: "cached-user", text: "cached")]
        await workspace.waitForRealtimeTimelineOrFallback(connection, graceAttempts: 1)
        #expect(workspace.messages.map(\.id) == ["cached-user"])
        #expect(!RealtimeProtocol.requests.contains { $0.hasSuffix("/messages") })
    }

    @Test(arguments: [false, true])
    func disconnectNoticeWaitsForFailedReconnectAndClearsAfterRecovery(v2: Bool) async throws {
        let (connection, workspace) = try v2 ? pushFixture() : fixture()
        let live = Task { await workspace.runRealtime(connection) }
        defer {
            live.cancel()
            RealtimeProtocol.rejectStreams = false; RealtimeProtocol.stream = nil
            PushRealtimeProtocol.rejectStreams = false; PushRealtimeProtocol.stream = nil
        }
        for _ in 0..<100 {
            if workspace.realtimeConnected { break }
            try await Task.sleep(for: .milliseconds(50))
        }
        #expect(workspace.realtimeConnected)
        if v2 {
            PushRealtimeProtocol.rejectStreams = true
            PushRealtimeProtocol.stream?.finishFromServer()
        } else {
            RealtimeProtocol.rejectStreams = true
            RealtimeProtocol.stream?.finishFromServer()
        }
        let failRetry = try await takeRetry()
        #expect(workspace.realtimePausedAt != nil)
        #expect(!workspace.realtimeReconnectFailed)
        #expect(!connection.canWriteWorkspace)
        failRetry()
        for _ in 0..<100 {
            if workspace.realtimeReconnectFailed { break }
            try await Task.sleep(for: .milliseconds(50))
        }
        #expect(workspace.realtimeReconnectFailed)
        #expect(!workspace.realtimeConnected)
        #expect(!connection.canWriteWorkspace)
        RealtimeProtocol.rejectStreams = false
        PushRealtimeProtocol.rejectStreams = false
        for _ in 0..<120 {
            if workspace.realtimeConnected && connection.canWriteWorkspace { break }
            try await Task.sleep(for: .milliseconds(50))
        }
        #expect(workspace.realtimeConnected)
        #expect(connection.canWriteWorkspace)
        #expect(!workspace.realtimeReconnectFailed)
        live.cancel(); await live.value
    }

    @Test func legacyInvalidationDoesNotReadOrReplaceSelectedMessages() async throws {
        let (connection, workspace) = try fixture()
        workspace.selection = "codex:test-session-uuid"
        workspace.messages = [ClientMessage(id: "resident", text: "last committed")]
        let live = Task { await workspace.runRealtime(connection) }
        defer { live.cancel(); RealtimeProtocol.stream = nil }
        for _ in 0..<50 {
            if workspace.realtimeConnected { break }
            try await Task.sleep(for: .milliseconds(50))
        }
        RealtimeProtocol.stream?.invalidateSession(sessionID: "test-session-uuid")
        try await Task.sleep(for: .milliseconds(100))
        #expect(workspace.messages.map(\.id) == ["resident"])
        #expect(!RealtimeProtocol.requests.contains { $0.hasSuffix("/messages") })
    }

}

private final class PushRealtimeProtocol: URLProtocol, @unchecked Sendable {
    static let cancelledRetries = OSAllocatedUnfairLock(initialState: 0)
    nonisolated(unsafe) static var requests: [String] = []
    nonisolated(unsafe) static var rejectStreams = false
    nonisolated(unsafe) static var stream: PushRealtimeProtocol?
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let path = request.url!.path
        let recorded = path + request.url.map { $0.query.map { "?" + $0 } ?? "" }!
        Self.requests.append(recorded)
        if path.hasSuffix("/events") && Self.rejectStreams {
            pendingRetry.withLock { $0 = { self.client?.urlProtocol(self, didFailWithError: URLError(.cannotConnectToHost)) } }
            return
        }
        #expect(request.httpMethod == "GET")
        if path.hasSuffix("/messages") {
            client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data(#"{"schemaVersion":1,"sessionId":"session:test","items":[{"id":"item:0","type":"userMessage","text":"earlier question"}],"hasEarlier":false,"nextBefore":null,"revision":3}"#.utf8))
            client?.urlProtocolDidFinishLoading(self)
            return
        }
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "text/event-stream"])!, cacheStoragePolicy: .notAllowed)
        Self.stream = self
        send("stream-ready", #"{"schemaVersion":2,"pushPayloads":true,"eventRecovery":"snapshot"}"#)
        if request.url?.host == "retry.invalid" {
            send("heartbeat", #"{"schemaVersion":2}"#)
            if Self.requests.count == 1 {
                send("inventory-delta", #"{"revision":8,"reset":false}"#)
            } else if Self.requests.count == 2 {
                pendingRetry.withLock { $0 = { self.send("inventory-delta", #"{"revision":8,"reset":false}"#) } }
            } else {
                send("inventory-delta", #"{"baseRevision":7,"revision":7,"reset":false,"upserts":{"projects":[],"workerSessions":[],"sessions":[]},"deletes":{"projects":[],"workerSessions":[],"sessions":[]}}"#)
            }
            return
        }
        send("inventory-delta", #"{"revision":7,"reset":true,"upserts":{"projects":[],"workerSessions":[],"sessions":[{"id":"session:test","title":"Test","executionStatus":"running","updatedAt":"now"}]},"deletes":{"projects":[],"workerSessions":[],"sessions":[]}}"#)
        send("control-snapshot", #"{"schemaVersion":2,"automations":[],"repositories":[],"agents":[],"skills":[]}"#)
        send("timeline-snapshot", #"{"schemaVersion":2,"kind":"snapshot","sessionId":"session:test","revision":3,"messages":{"schemaVersion":1,"sessionId":"session:test","items":[{"id":"item:1","type":"agentMessage","text":"pushed response"}],"hasEarlier":true,"nextBefore":"item:1","revision":3},"capabilities":{"schemaVersion":1,"sessionId":"session:test","readMessages":true,"send":{"available":true},"stop":{"available":true}},"usage":null,"composer":null}"#)
    }
    private func send(_ event: String, _ json: String) {
        client?.urlProtocol(self, didLoad: Data("event: \(event)\ndata: \(json)\n\n".utf8))
    }
    func sendBackgroundSnapshot() {
        send("timeline-snapshot", #"{"schemaVersion":2,"kind":"snapshot","sessionId":"session:background","revision":9,"messages":{"schemaVersion":1,"sessionId":"session:background","items":[{"id":"item:background","type":"agentMessage","text":"background response"}],"hasEarlier":false,"nextBefore":null,"revision":9},"capabilities":{"schemaVersion":1,"sessionId":"session:background","readMessages":true,"send":{"available":true},"stop":{"available":false}},"usage":null,"composer":null}"#)
    }
    func sendBackgroundDelta() {
        send("timeline-delta", #"{"schemaVersion":2,"kind":"delta","sessionId":"session:background","snapshotRequired":false,"baseRevision":9,"revision":10,"currentRevision":10,"hasMore":false,"changes":[{"revision":10,"itemId":"item:background","operation":"upsert","item":{"id":"item:background","type":"agentMessage","text":"completed background response"}}]}"#)
    }
    func finishFromServer() { client?.urlProtocolDidFinishLoading(self) }
    override func stopLoading() {
        if request.url?.host == "retry.invalid" { Self.cancelledRetries.withLock { $0 += 1 } }
    }
}

private final class ReadyOnlyRealtimeProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var requests: [String] = []
    nonisolated(unsafe) static var stream: ReadyOnlyRealtimeProtocol?
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let path = request.url!.path
        Self.requests.append(path)
        if path.hasSuffix("/events") {
            client?.urlProtocol(self, didReceive: HTTPURLResponse(
                url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "text/event-stream"]
            )!, cacheStoragePolicy: .notAllowed)
            Self.stream = self
            client?.urlProtocol(self, didLoad: Data(
                "event: stream-ready\ndata: {\"schemaVersion\":2,\"pushPayloads\":true,\"eventRecovery\":\"server-snapshot\"}\n\n".utf8
            ))
            return
        }
        let item: String
        if path.hasSuffix("/sessions") {
            item = #"{"schemaVersion":1,"items":[{"id":"session:recovered","title":"Recovered","executionStatus":"complete","updatedAt":"now"}],"hasMore":false,"nextCursor":null}"#
        } else {
            item = #"{"schemaVersion":1,"items":[],"hasMore":false,"nextCursor":null}"#
        }
        client?.urlProtocol(self, didReceive: HTTPURLResponse(
            url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"]
        )!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(item.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

private final class RealtimeProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var requests: [String] = []
    nonisolated(unsafe) static var phase = 0
    nonisolated(unsafe) static var cachedWindowMode = false
    nonisolated(unsafe) static var rejectStreams = false
    nonisolated(unsafe) static var stream: RealtimeProtocol?
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let path = request.url!.path
        Self.requests.append(path)
        #expect(request.httpMethod == "GET") // this workflow must never replay send/stop
        let streaming = path.hasSuffix("/events")
        if streaming && Self.rejectStreams {
            pendingRetry.withLock { $0 = { self.client?.urlProtocol(self, didFailWithError: URLError(.cannotConnectToHost)) } }
            return
        }
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": streaming ? "text/event-stream" : "application/json"])!, cacheStoragePolicy: .notAllowed)
        if streaming {
            Self.stream = self
            invalidate(name: "reset")
            return
        }
        let json: String
        if path.hasSuffix("/capabilities") {
            json = "{\"schemaVersion\":1,\"sessionId\":\"session:test\",\"readMessages\":true,\"send\":{\"available\":true},\"stop\":{\"available\":\(Self.phase == 0)}}"
        } else if path.hasSuffix("/messages") {
            json = Self.cachedWindowMode
                ? #"{"schemaVersion":1,"sessionId":"session:test","revision":99,"hasEarlier":false,"authoritativeItemIds":["history","item:1"],"items":[{"id":"history","type":"userMessage","text":"earlier history"},{"id":"item:1","type":"agentMessage","text":"completed response"}]}"#
                : "{\"schemaVersion\":1,\"sessionId\":\"session:test\",\"hasEarlier\":false,\"items\":[{\"id\":\"item:1\",\"type\":\"agentMessage\",\"text\":\"\(Self.phase == 0 ? "partial" : "completed response")\"}]}"
        } else if path.hasSuffix("/sessions") {
            json = "{\"schemaVersion\":1,\"hasMore\":false,\"items\":[{\"id\":\"session:test\",\"title\":\"Test\",\"executionStatus\":\"\(Self.phase == 0 ? "running" : "complete")\",\"updatedAt\":\"now\"}]}"
        } else { json = #"{"schemaVersion":1,"hasMore":false,"items":[]}"# }
        client?.urlProtocol(self, didLoad: Data(json.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    func invalidate(name: String = "invalidate") {
        client?.urlProtocol(self, didLoad: Data("event: \(name)\ndata: {\"schemaVersion\":1,\"inventory\":true,\"control\":true,\"sessions\":[],\"allSessions\":true}\n\n".utf8))
    }
    func invalidateSession(sessionID: String) {
        client?.urlProtocol(self, didLoad: Data("event: invalidate\ndata: {\"schemaVersion\":1,\"inventory\":false,\"control\":false,\"sessions\":[\"\(sessionID)\"],\"allSessions\":false}\n\n".utf8))
    }
    func finishFromServer() { client?.urlProtocolDidFinishLoading(self) }
    override func stopLoading() {}
}
