import Foundation
import Testing
import CorptieClientCore
import CorptieClientSecurity
@testable import CorptieMobileState

@MainActor struct PadConnectionRecoveryTests {
    @Test func onlyAConfirmedPrimaryFailureCanInterruptTheOutline() {
        let primary = PadConnection()
        #expect(primary.connectionStatusNotice(reconnectFailed: true) == nil)
        primary.connected = true
        primary.streamInterrupted = true
        primary.notice = "unrelated project failure"
        #expect(primary.connectionStatusNotice(reconnectFailed: false) == nil)
        #expect(primary.connectionStatusNotice(reconnectFailed: true) == "主机连接失败，正在自动重试。")
        #expect(primary.remoteDeviceIssue(reconnectFailed: true, loading: false,
                                          directoryOnly: false, failure: nil) == nil)
        primary.streamInterrupted = false
        #expect(primary.connectionStatusNotice(reconnectFailed: false) == nil)
        primary.recoveryBlockedMessage = "sign in"
        #expect(primary.connectionStatusNotice(reconnectFailed: true) == "sign in")
    }

    @Test func remoteFailuresStayOnTheirDeviceUntilRecovery() {
        let remote = PadConnection(additionalHost: true)
        func issue(_ failed: Bool = false, loading: Bool = false, directory: Bool = false,
                   failure: String? = nil) -> String? {
            remote.remoteDeviceIssue(reconnectFailed: failed, loading: loading,
                                     directoryOnly: directory, failure: failure)
        }
        #expect(issue() == nil)
        #expect(issue(loading: true, failure: "old") == nil)
        #expect(issue(failure: "pairing expired") == "pairing expired")
        #expect(issue(true, directory: true) == nil)
        #expect(issue(directory: true, failure: "directory unavailable") == "directory unavailable")
        remote.connected = true
        #expect(issue(failure: "old") == nil)
        #expect(issue(true) == PadL10n("设备连接失败，正在自动重试。"))
        #expect(remote.connectionStatusNotice(reconnectFailed: true) == nil)
        remote.recoveryBlockedMessage = "pair again"
        #expect(issue() == "pair again")
        #expect(remote.connectionStatusNotice(reconnectFailed: true) == nil)
        remote.networkAvailable = false
        #expect(issue(true) == nil)
        #expect(remote.connectionStatusNotice(reconnectFailed: true) == nil)
        remote.networkAvailable = true
        remote.recoveryBlockedMessage = nil
        #expect(issue() == nil)
    }

    @Test func foregroundKeepsFreshStreamAndReopensOnlyStaleSubscription() async throws {
        let probe = RecoveryProbe()
        let connection = PadConnection(cloudTargetMacID: UUID(), relayFactory: { _ in try await probe.make() })
        connection.connected = true
        let workspace = PadWorkspace()
        workspace.selection = "session:kept"
        workspace.drafts["session:kept"] = "unsent draft"
        workspace.messages = try JSONDecoder().decode([ClientMessage].self,
            from: Data(#"[{"id":"kept","type":"userMessage","text":"existing history"}]"#.utf8))
        let first = Task { await workspace.runRealtime(connection) }
        for _ in 0..<50 {
            if workspace.realtimeConnected { break }
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(workspace.realtimeConnected)
        let generation = connection.deliveryTransportGeneration
        let stream = workspace.realtimeGeneration
        let channel = try #require(probe.channels.first)
        let initialRequests = await channel.methods
        connection.recoverOnForeground()
        #expect(connection.networkRecoveryTask == nil)
        #expect(workspace.realtimeConnected && workspace.realtimeGeneration == stream)
        #expect(connection.recoveryRevision == 0)
        #expect(await channel.methods == initialRequests)

        connection.lastRealtimePulseAt = .now - .seconds(40)
        connection.recoverOnForeground()
        let check = try #require(connection.networkRecoveryTask)
        connection.recoverOnForeground()
        #expect(check == connection.networkRecoveryTask)
        await check.value
        #expect(connection.recoveryRevision == 1)
        #expect(connection.deliveryTransportGeneration == generation)
        #expect(await channel.methods == initialRequests + ["GET"])
        first.cancel(); await first.value
        let resumed = Task { await workspace.runRealtime(connection) }
        for _ in 0..<50 {
            if workspace.realtimeConnected { break }
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(workspace.realtimeConnected)
        #expect(!workspace.realtimeReconnectFailed)
        #expect(workspace.inventoryComplete && workspace.realtimeStateRevision == 1)
        #expect(workspace.selection == "session:kept")
        #expect(workspace.drafts["session:kept"] == "unsent draft")
        #expect(workspace.messages.first?.id == "kept")
        #expect(probe.channels.count == 1)
        #expect(await channel.methods == initialRequests + ["GET", "GET"])
        for channel in probe.channels { #expect(await channel.methods.allSatisfy { $0 == "GET" }) }
        resumed.cancel(); await resumed.value
        connection.disconnect()
    }

    @Test func freshActivityOnNewPathAvoidsProbeAndStaleRelayIsReplaced() async throws {
        let probe = RecoveryProbe()
        let connection = PadConnection(cloudTargetMacID: UUID(), relayFactory: { _ in try await probe.make() })
        connection.connected = true
        defer { connection.disconnect() }
        connection.applyNetworkPath(.init(available: true, interfaces: "cellular"))
        let original = try await connection.transport()
        let channel = try #require(probe.channels.first)
        let generation = connection.deliveryTransportGeneration
        connection.applyNetworkPath(.init(available: true, interfaces: "wifi"))
        connection.lastRealtimePulseAt = .now
        await connection.networkRecoveryTask?.value
        #expect(await channel.methods == ["GET"])
        #expect(connection.recoveryRevision == 0)

        // A public Wi-Fi network may have no local route to this Mac. Keep the
        // relay after a successful round trip, even without a new heartbeat.
        connection.applyNetworkPath(.init(available: true, interfaces: "wifi,other"))
        await connection.networkRecoveryTask?.value
        #expect(connection.recoveryRevision == 0)
        #expect(await channel.methods == ["GET", "GET"])
        #expect(try await connection.transport() === original)

        await channel.ignoreIdentityRequests()
        #expect(await probe.clients[0].isUsable())
        connection.applyNetworkPath(.init(available: true, interfaces: "cellular"))
        let check = try #require(connection.networkRecoveryTask)
        connection.applyNetworkPath(.init(available: true, interfaces: "cellular,other"))
        #expect(check == connection.networkRecoveryTask)
        await check.value
        #expect(await channel.methods == ["GET", "GET", "GET"])
        #expect(connection.deliveryTransportGeneration != generation)
        #expect(connection.recoveryRevision == 1)
        #expect(!connection.canWriteWorkspace)
        #expect(connection.connectionStatusNotice(reconnectFailed: false) == nil)
        #expect(try await connection.transport() !== original)
        #expect(probe.channels.count == 2)
    }

    @Test func deniedActiveRelayStopsRecoveryInsteadOfOpeningAnotherChannel() async throws {
        let probe = RecoveryProbe()
        let connection = PadConnection(cloudTargetMacID: UUID(), relayFactory: { _ in try await probe.make() })
        connection.connected = true
        defer { connection.disconnect() }
        _ = try await connection.transport()
        let channel = try #require(probe.channels.first)
        await channel.rejectIdentityRequests()
        connection.recoverOnForeground()
        await connection.networkRecoveryTask?.value
        #expect(connection.recoveryBlockedMessage != nil)
        #expect(!connection.canWriteWorkspace)
        connection.applyNetworkPath(.init(available: true, interfaces: "wifi"))
        connection.recoverOnForeground()
        #expect(connection.networkRecoveryTask == nil)
        await #expect(throws: ClientConnectionError.invalidCredential) { try await connection.transport() }
        #expect(probe.channels.count == 1)
    }

    @Test func disconnectDuringRelayProbeCannotResumeTheSubscription() async throws {
        let probe = RecoveryProbe()
        let connection = PadConnection(cloudTargetMacID: UUID(), relayFactory: { _ in try await probe.make() })
        connection.connected = true
        _ = try await connection.transport()
        let channel = try #require(probe.channels.first)
        await channel.ignoreIdentityRequests()
        connection.recoverOnForeground()
        let check = try #require(connection.networkRecoveryTask)
        for _ in 0..<100 {
            if await channel.methods.count == 2 { break }
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(await channel.methods == ["GET", "GET"])
        connection.disconnect()
        let revision = connection.recoveryRevision
        await check.value
        #expect(check.isCancelled)
        #expect(!connection.connected && connection.manuallyDisconnected)
        #expect(connection.recoveryRevision == revision)
        #expect(probe.channels.count == 1)
    }

    @Test func interruptionRetriesImmediatelyAndRapidStreamClosuresStillBackOff() {
        let now = ContinuousClock.now
        var retry = PadRealtimeRetry()
        #expect(retry.delay(failures: 1, now: now, jitter: 1) == .zero)
        #expect(retry.delay(failures: 2, now: now, jitter: 1) == .seconds(1))
        #expect(retry.delay(failures: 3, now: now, jitter: 1) == .seconds(2))
        // A valid inventory immediately followed by EOF must not create a hot loop.
        #expect(retry.delay(failures: 1, now: now, jitter: 1) == .seconds(4))
        #expect(retry.delay(failures: 2, now: now, jitter: 1) == .seconds(8))
        #expect(retry.delay(failures: 3, now: now, jitter: 1.15) == .seconds(15))
        #expect(retry.delay(failures: 1, now: now + .seconds(15), jitter: 1) == .zero)
    }

    @Test func concurrentReadsShareOneRecoveryAndDeadChannelIsReplaced() async throws {
        let probe = RecoveryProbe()
        let connection = PadConnection(cloudTargetMacID: UUID(), relayFactory: { _ in try await probe.make() })
        connection.connected = true
        async let first = connection.transport()
        async let second = connection.transport()
        let (a, b) = try await (first, second)
        #expect(a === b)
        #expect(probe.channels.count == 1)
        let identityGeneration = connection.deliveryTransportGeneration
        #expect(await connection.invalidateFailedRealtimeTransport() == false)
        #expect(connection.deliveryTransportGeneration == identityGeneration)
        #expect(try await connection.transport() === a)
        await probe.channels[0].close()
        for _ in 0..<30 {
            if !(await probe.clients[0].isUsable()) { break }
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(await connection.invalidateFailedRealtimeTransport() == true)
        #expect(connection.deliveryTransportGeneration != identityGeneration)
        let fresh = try await connection.transport()
        #expect(fresh !== a)
        #expect(probe.channels.count == 2)
        let cached = try await connection.transport()
        #expect(cached === fresh)
        #expect(await connection.invalidateFailedRealtimeTransport(force: true))
        #expect(try await connection.transport() !== fresh)
        for channel in probe.channels { #expect(await channel.methods.allSatisfy { $0 == "GET" }) }
        connection.disconnect()
    }

    @Test func onlyTransportFailuresQualifyForStalledChannelReplacement() {
        #expect(PadWorkspace.realtimeFailureSuggestsStalledChannel(URLError(.timedOut)))
        #expect(PadWorkspace.realtimeFailureSuggestsStalledChannel(CloudRelayTransportError.disconnected))
        #expect(!PadWorkspace.realtimeFailureSuggestsStalledChannel(ClientServiceFailure(statusCode: 502, code: "UPSTREAM_UNAVAILABLE")))
        #expect(!PadWorkspace.realtimeFailureSuggestsStalledChannel(ClientConnectionError.httpStatus(403)))
    }

    @Test func lateRecoveryCannotOverwriteNewConnectionOrReviveExplicitDisconnect() async throws {
        let probe = RecoveryProbe()
        probe.holdFirst = true
        let connection = PadConnection(cloudTargetMacID: UUID(), relayFactory: { _ in try await probe.make() })
        connection.connected = true
        let old = Task { try await connection.transport() }
        for _ in 0..<30 {
            if probe.gate != nil { break }
            try await Task.sleep(for: .milliseconds(10))
        }
        connection.requestRealtimeRecovery()
        let fresh = try await connection.transport()
        probe.gate?.resume(); probe.gate = nil
        do { _ = try await old.value; Issue.record("Old recovery must be cancelled") }
        catch { #expect(error is CancellationError) }
        let cached = try await connection.transport()
        #expect(cached === fresh)
        connection.disconnect()
        await #expect(throws: ClientConnectionError.invalidCredential) { try await connection.transport() }
        let revision = connection.recoveryRevision
        connection.requestRealtimeRecovery()
        #expect(connection.recoveryRevision == revision)
    }

    @Test func networkChangesCoalesceAndOfflinePausesRecovery() async throws {
        let connection = PadConnection()
        connection.connected = true
        connection.applyNetworkPath(.init(available: true, interfaces: "wifi"))
        #expect(connection.recoveryRevision == 0)
        connection.applyNetworkPath(.init(available: true, interfaces: "cellular"))
        connection.applyNetworkPath(.init(available: true, interfaces: "wifi"))
        connection.applyNetworkPath(.init(available: true, interfaces: "cellular"))
        // The full suite shares the main actor. Wait for the observable result,
        // not 100 ms of assumed scheduling headroom above the 250 ms debounce.
        for _ in 0..<200 where connection.recoveryRevision == 0 {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(connection.recoveryRevision == 1)
        connection.applyNetworkPath(.init(available: true, interfaces: "cellular"))
        #expect(connection.recoveryRevision == 1)
        connection.applyNetworkPath(.init(available: false, interfaces: ""))
        #expect(!connection.networkAvailable)
        #expect(!connection.canWriteWorkspace)
        #expect(connection.connectionStatusNotice(reconnectFailed: false) == "网络不可用")
        let workspace = PadWorkspace()
        await workspace.runRealtime(connection)
        #expect(!workspace.realtimeReconnectFailed)
        connection.applyNetworkPath(.init(available: true, interfaces: "cellular"))
        for _ in 0..<200 where connection.recoveryRevision < 3 {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(connection.networkAvailable)
        #expect(connection.recoveryRevision == 3)
        #expect(!connection.canWriteWorkspace)
        #expect(connection.connectionStatusNotice(reconnectFailed: false) == nil)
        connection.disconnect()
    }

    @Test func authorizationFailureStopsNetworkTriggeredRetriesAndBackoffIsBounded() {
        let connection = PadConnection()
        connection.connected = true
        #expect(connection.stopRecoveryIfUnauthorized(ClientConnectionError.httpStatus(401)))
        connection.requestRealtimeRecovery()
        #expect(connection.recoveryRevision == 0)
        #expect(connection.connectionStatusNotice(reconnectFailed: false)?.contains("授权") == true)
        #expect(!connection.stopRecoveryIfUnauthorized(URLError(.timedOut)))
        #expect(PadConnection.recoveryDelay(failures: 1) == .seconds(1))
        #expect(PadConnection.recoveryDelay(failures: 2) == .seconds(2))
        #expect(PadConnection.recoveryDelay(failures: 100) == .seconds(15))
        #expect(PadConnection.recoveryDelay(failures: 100, jitter: 1.15) == .seconds(15))
    }
}

@MainActor private final class RecoveryProbe {
    var channels: [RecoveryChannel] = []
    var clients: [CloudRelayHTTPClient] = []
    var holdFirst = false
    var gate: CheckedContinuation<Void, Never>?
    private var attempts = 0
    func make() async throws -> CloudRelayHTTPClient {
        attempts += 1
        if attempts == 1 && holdFirst {
            // Deliberately ignores cancellation to exercise stale-result isolation.
            await withCheckedContinuation { gate = $0 }
        } else { try await Task.sleep(for: .milliseconds(20)) }
        let channel = RecoveryChannel()
        let relay = CloudRelayHTTPClient(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!), channel: channel)
        channels.append(channel); clients.append(relay)
        return relay
    }
}

actor RecoveryChannel: CloudRelaySecureChannel {
    private let replies: [String: String]
    init(replies: [String: String] = [:]) { self.replies = replies }
    private(set) var methods: [String] = []
    private var responses: [Data] = []
    private var waiter: CheckedContinuation<Data, Error>?
    private var closed = false
    private var identityStatus: Int? = 200
    func ignoreIdentityRequests() { identityStatus = nil }
    func rejectIdentityRequests() { identityStatus = 403 }
    func send(_ plaintext: Data) async throws {
        guard !closed else { throw CloudRelayTransportError.disconnected }
        let message = try PropertyListDecoder().decode(CloudRelayApplicationMessage.self, from: plaintext)
        guard message.kind == .request else { return }
        methods.append(message.method!)
        let streaming = message.path?.contains("/events") == true
        guard let status = message.path == "/client/v1/me" ? identityStatus : 200 else { return }
        enqueue(try PropertyListEncoder().encode(CloudRelayApplicationMessage.response(id: message.id, status: status,
            headers: streaming ? ["Content-Type": "text/event-stream"] : [:])))
        let body = streaming ? """
        event: stream-ready
        data: {"schemaVersion":2,"pushPayloads":true,"eventRecovery":"server-snapshot"}

        event: inventory-delta
        data: {"revision":1,"baseRevision":null,"reset":true,"upserts":{"projects":[],"workerSessions":[],"sessions":[{"id":"session:kept","title":"Kept","executionStatus":"idle","updatedAt":"now"}]},"deletes":{"projects":[],"workerSessions":[],"sessions":[]}}


        """ : (replies[message.path ?? ""] ?? "{}")
        enqueue(try PropertyListEncoder().encode(CloudRelayApplicationMessage.chunk(id: message.id,
            body: Data(body.utf8), final: !streaming)))
    }
    func receive() async throws -> Data {
        guard !closed else { throw CloudRelayTransportError.disconnected }
        if !responses.isEmpty { return responses.removeFirst() }
        return try await withCheckedThrowingContinuation { waiter = $0 }
    }
    func close() async {
        closed = true
        waiter?.resume(throwing: CloudRelayTransportError.disconnected); waiter = nil
    }
    private func enqueue(_ data: Data) {
        if let waiter { self.waiter = nil; waiter.resume(returning: data) }
        else { responses.append(data) }
    }
}
