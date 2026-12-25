import Foundation
import Observation
import Testing
import CorptieClientCore
@testable import CorptieMobileState

@MainActor struct PadStopCapabilityTests {
    private func session(_ id: String, status: String) throws -> ClientSession {
        let data = try JSONSerialization.data(withJSONObject: ["id": id, "title": id,
            "executionStatus": status, "updatedAt": "now"])
        return try JSONDecoder().decode(ClientSession.self, from: data)
    }

    private func fixture(_ probe: StopCapabilityProbe) throws -> (PadConnection, PadWorkspace) {
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: { request in try await probe.handle(request) }, bytes: { _ in throw URLError(.cancelled) },
            sessionSyncSocket: { probe })
        let connection = PadConnection(transportOverride: transport)
        connection.connected = true
        let workspace = PadWorkspace()
        workspace.selection = "selected"
        workspace.sessions = [try session("selected", status: "running")]
        workspace.sessionsByID = ["selected": workspace.sessions[0]]
        workspace.syncActiveTurnID = "turn"
        return (connection, workspace)
    }

    @Test func cachedTimelineDoesNotSkipCapabilityOnlyRefresh() async throws {
        let probe = StopCapabilityProbe()
        let (connection, workspace) = try fixture(probe)
        workspace.messages = [ClientMessage(id: "cached", text: "cached")]
        workspace.lastTimelineRevision = 8
        #expect(workspace.selectedTimelineReady)
        #expect(workspace.selectedSessionIsRunning)
        #expect(workspace.stopControlEnabled(connection))
        await workspace.refreshSelectedCapabilities(connection)
        #expect(workspace.stopControlEnabled(connection))
        #expect(workspace.messages.first?.id == "cached")
        #expect(await probe.paths.count == 1)
        #expect(await probe.paths.first?.hasSuffix("/capabilities") == true)
        await workspace.refreshSelectedCapabilities(connection)
        #expect(await probe.paths.count == 1)
    }

    @Test func repeatedRefreshesCoalesceAndReconnectRevalidates() async throws {
        let probe = StopCapabilityProbe(delay: true)
        let (connection, workspace) = try fixture(probe)
        async let first: Void = workspace.refreshSelectedCapabilities(connection)
        async let second: Void = workspace.refreshSelectedCapabilities(connection)
        _ = await (first, second)
        #expect(await probe.paths.count == 1)
        connection.recoveryRevision += 1
        #expect(workspace.stopControlEnabled(connection))
        await workspace.refreshSelectedCapabilities(connection)
        #expect(await probe.paths.count == 2)
        #expect(workspace.stopControlEnabled(connection))
    }

    @Test func stopReachesSocketBeforeCapabilityRefreshCompletes() async throws {
        let probe = StopCapabilityProbe(holdResponse: true)
        let (connection, workspace) = try fixture(probe)
        workspace.pending = PendingCommand(requestID: "other", sessionID: "another", kind: "send",
                                           serverID: connection.serverID, address: connection.address)
        let refresh = Task { await workspace.refreshSelectedCapabilities(connection) }
        while await probe.paths.isEmpty { await Task.yield() }
        #expect(workspace.stopControlEnabled(connection))
        workspace.interruptPage(connection, sessionID: "selected", turnID: "turn")
        #expect(connection.sessionStopGate.holds("selected"))
        #expect(!workspace.stopControlEnabled(connection))
        workspace.interruptPage(connection, sessionID: "selected", turnID: "turn")
        for _ in 0..<200 where workspace.stopSubmissionInFlight {
            try await Task.sleep(for: .milliseconds(10))
        }
        let commands = await probe.commands
        #expect(workspace.capabilities == nil)
        #expect(workspace.status.contains("停止请求被拒绝"))
        #expect(workspace.stopControlEnabled(connection))
        #expect(workspace.pending?.requestID == "other")
        await probe.releaseResponse()
        await refresh.value
        #expect(commands.count == 1)
        let command = try #require(commands.first)
        #expect(command["operation"].text == "interrupt")
        #expect(command["sessionId"].text == "selected")
        #expect(command["params"]["turnId"].text == "turn")
        #expect(await probe.paths.count == 1)
        #expect(workspace.stopControlEnabled(connection))
    }

    @Test func oldSelectionResponseCannotOverwriteNewSession() async throws {
        let probe = StopCapabilityProbe(delay: true)
        let (connection, workspace) = try fixture(probe)
        let old = Task { await workspace.refreshSelectedCapabilities(connection) }
        while await probe.paths.isEmpty { await Task.yield() }
        workspace.selection = "new"
        workspace.sessions = [try session("new", status: "running")]
        workspace.sessionsByID = ["new": workspace.sessions[0]]
        await workspace.refreshSelectedCapabilities(connection)
        await old.value
        #expect(workspace.capabilities?.sessionId == "new")
        #expect(!workspace.stopControlEnabled(connection))
        workspace.syncActiveTurnID = "new-turn"
        #expect(workspace.stopControlEnabled(connection))
    }

    @Test func capabilitySnapshotsAndReadFailuresDoNotInvalidateStop() async throws {
        for failure in [false, true] {
            let probe = StopCapabilityProbe(denied: true, failure: failure)
            let (connection, workspace) = try fixture(probe)
            let enabled = withObservationTracking {
                workspace.stopControlEnabled(connection)
            } onChange: {
                Issue.record("Refreshing capabilities invalidated the running turn's stop state")
            }
            #expect(enabled)
            workspace.capabilityRefreshRevision += 1
            await workspace.refreshSelectedCapabilities(connection)
            #expect(workspace.capabilities?.stop.available == (failure ? nil : false))
            #expect(workspace.stopControlEnabled(connection))
            #expect(await probe.paths.count == 1)
        }
    }

    @Test func stopRequiresTheDisplayedRunningTurnAndAnOpenConnection() throws {
        let (connection, workspace) = try fixture(StopCapabilityProbe())
        workspace.interruptPage(connection, sessionID: "other", turnID: "turn")
        workspace.interruptPage(connection, sessionID: "selected", turnID: "old")
        #expect(!workspace.stopSubmissionInFlight)
        connection.connected = false
        #expect(!workspace.stopControlEnabled(connection))
        connection.connected = true
        workspace.syncStoppingTurnID = "turn"
        #expect(!workspace.stopControlEnabled(connection))
        workspace.syncStoppingTurnID = nil
        workspace.syncExecutionStatus = "completed"
        #expect(!workspace.stopControlEnabled(connection))
        workspace.interruptPage(connection, sessionID: "selected", turnID: "turn")
        #expect(!workspace.stopSubmissionInFlight)
    }

    @Test func taskFallbackNeverEnablesStopForAnotherSession() throws {
        let workspace = PadWorkspace()
        workspace.selection = "history"
        let data = Data(#"{"id":"task","title":"task","projectId":"project","lifecycleState":"active","executionStatus":"running","logicalSessionId":"current","currentSessionId":"history","updatedAt":"now"}"#.utf8)
        workspace.tasks = [try JSONDecoder().decode(ClientWorkerSession.self, from: data)]
        #expect(!workspace.selectedSessionIsRunning)
        workspace.selection = "current"
        #expect(workspace.selectedSessionIsRunning)
        workspace.sessions = [try session("current", status: "completed")]
        workspace.sessionsByID = ["current": workspace.sessions[0]]
        #expect(!workspace.selectedSessionIsRunning)
    }

    @Test func genericBusyDoesNotBlockStopButSubmissionDoes() async throws {
        let probe = StopCapabilityProbe()
        let (connection, workspace) = try fixture(probe)
        await workspace.refreshSelectedCapabilities(connection)
        connection.busy = true
        #expect(workspace.stopControlEnabled(connection))
        var executed = false
        await connection.perform(independent: true) { executed = true }
        #expect(executed)
        #expect(connection.busy)
        workspace.stoppingSessions.insert("selected")
        #expect(!workspace.stopControlEnabled(connection))
    }

    @Test func enteringRunningStateEnablesStopBeforeOtherActionsRefresh() async throws {
        let probe = StopCapabilityProbe()
        let (connection, workspace) = try fixture(probe)
        workspace.sessionsByID["selected"] = try session("selected", status: "idle")
        await workspace.refreshSelectedCapabilities(connection)
        #expect(!workspace.selectedSessionIsRunning)
        #expect(!workspace.stopControlEnabled(connection))
        workspace.sessionsByID["selected"] = try session("selected", status: "running")
        #expect(workspace.selectedSessionIsRunning)
        #expect(workspace.stopControlEnabled(connection))
        await workspace.refreshSelectedCapabilities(connection)
        #expect(workspace.stopControlEnabled(connection))
        #expect(await probe.paths.count == 2)
        #expect(await probe.paths.allSatisfy { $0.hasSuffix("/capabilities") })
    }
}

private actor StopCapabilityProbe: SessionSyncSocket {
    var paths: [String] = []
    private(set) var commands: [ClientInspectorValue] = []
    private let frames = AsyncStream<Data>.makeStream()
    let delay: Bool
    let denied: Bool
    let failure: Bool
    private var holdResponse: Bool
    private var responseContinuation: CheckedContinuation<Void, Never>?
    init(delay: Bool = false, denied: Bool = false, failure: Bool = false, holdResponse: Bool = false) {
        self.delay = delay; self.denied = denied; self.failure = failure
        self.holdResponse = holdResponse
    }
    func releaseResponse() {
        holdResponse = false
        responseContinuation?.resume()
        responseContinuation = nil
    }
    func send(_ text: String) throws {
        let frame = try JSONDecoder().decode(ClientInspectorValue.self, from: Data(text.utf8))
        let response: [String: ClientInspectorValue]
        switch frame["type"].text {
        case "hello":
            response = ["type": .string("ready"), "version":.number(1), "interactionVersion":.number(1), "connectionId": .string("stop-test"),
                        "heartbeatMs": .number(15000), "maxFrameBytes": .number(262144)]
        case "command":
            commands.append(frame)
            response = ["type": .string("receipt"), "commandId": frame["commandId"], "sessionId": frame["sessionId"],
                        "status": .string("rejected"), "error": .object(["code": .string("CAPABILITY_UNSUPPORTED"),
                            "message": .string("停止请求被拒绝"), "retryable": .bool(false)])]
        default: return
        }
        frames.continuation.yield(try JSONEncoder().encode(response))
    }
    func receive() async throws -> Data {
        var iterator = frames.stream.makeAsyncIterator()
        guard let frame = await iterator.next() else { throw CancellationError() }
        return frame
    }
    nonisolated func close() { frames.continuation.finish() }

    func handle(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let path = request.url!.path
        paths.append(path)
        if holdResponse {
            await withCheckedContinuation { responseContinuation = $0 }
        }
        if delay { try await Task.sleep(for: .milliseconds(50)) }
        if failure { throw URLError(.timedOut) }
        let id = request.url!.pathComponents.dropLast().last!
        let body = try JSONSerialization.data(withJSONObject: ["schemaVersion": 1,
            "sessionId": id, "readMessages": true, "send": ["available": true],
            "stop": ["available": !denied, "reason": "not_supported"]])
        return (body, HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
    }
}
