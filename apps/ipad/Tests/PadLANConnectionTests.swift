import Foundation
import Testing
import CorptieClientCore
@testable import CorptieMobileState

@MainActor
struct PadLANConnectionTests {
    @Test func savedLinksAreIsolatedByOwnerAndManualDisconnectSurvivesRestart() async throws {
        let suite = UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let preferences = DeviceRoutePreferences(defaults: defaults)
        let owner = UUID(), target = UUID()
        preferences.remember(server: "old", registration: target, certificate: "first", owner: owner)
        preferences.remember(server: "studio", registration: target, certificate: "pin", owner: owner)
        #expect(preferences.links(for: UUID()).isEmpty)
        #expect(preferences.links(for: owner)["old"] == nil)
        #expect(preferences.links(for: owner)["studio"]?.certificate == "pin")
        defaults.set("studio", forKey: "serverID")
        defaults.set("https://studio.local", forKey: "serverAddress")
        let first = PadConnection(defaults: defaults)
        first.connected = true
        first.disconnect()
        let reopened = PadConnection(cloudAuthDependencies: .init(load: { _ in nil },
            save: { _, _ in }, refresh: { value, _ in value }), defaults: defaults)
        await reopened.restoreLastConnection()
        await reopened.connectIfNeeded()
        #expect(reopened.manuallyDisconnected && !reopened.connected && !reopened.automaticallyRecovering)
        #expect(reopened.lanConnectionNotice.isEmpty)
        preferences.forget(registration: target, owner: owner)
        #expect(preferences.links(for: owner).isEmpty)
    }

    @Test func savedHostsRetainLegacyPairingAndUpdateByServerID() throws {
        let suite = UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        defaults.set("first", forKey: "serverID")
        defaults.set("https://mac.local", forKey: "serverAddress")
        let hosts = PadPairedHosts(defaults: defaults)
        hosts.remember(id: "second", address: "https://linux.local")
        let session = hosts.session(id: "second", address: "https://linux.local")
        #expect(session === hosts.session(id: "second", address: "https://linux.local"))
        #expect(session !== hosts.session(id: "first", address: "https://mac.local"))
        hosts.remember(id: "second", address: "https://linux-new.local")
        #expect(session !== hosts.session(id: "second", address: "https://linux-new.local"))
        #expect(PadPairedHosts(defaults: defaults).addresses ==
            ["first": "https://mac.local", "second": "https://linux-new.local"])
        #expect(defaults.string(forKey: "serverID") == "first")
    }

    @Test func alternateReadPathRequiresNetworkFailure() {
        #expect(PadConnection.isRouteUnavailable(URLError(.timedOut)))
        #expect(PadConnection.isRouteUnavailable(URLError(.networkConnectionLost)))
        #expect(!PadConnection.isRouteUnavailable(URLError(.serverCertificateUntrusted)))
        #expect(!PadConnection.isRouteUnavailable(URLError(.cancelled)))
        #expect(!PadConnection.isRouteUnavailable(ClientServiceFailure(statusCode: 403, code: "DEVICE_REVOKED")))
        #expect(!PadConnection.isRouteUnavailable(ClientServiceFailure(statusCode: 409, code: "LAN_IDENTITY_MISMATCH")))
    }

    private func fixture(_ probe: LANProbe, cloudTarget: UUID? = nil,
                         defaults: UserDefaults = .standard, deviceScope: PadWorkspaceDeviceScope? = nil) -> PadConnection {
        let connection = PadConnection(cloudTargetMacID: cloudTarget,
            relayFactory: { _ in probe.relayRecoveries += 1; throw URLError(.cannotConnectToHost) },
            lanAuthDependencies: .init(
            load: { _, _ in probe.saved },
            save: { credentials, _, _ in probe.saved = credentials; probe.saves += 1 },
            refresh: { _, _ in
                probe.refreshes += 1
                if probe.delay { try await Task.sleep(for: .milliseconds(30)) }
                if let error = probe.refreshError { throw error }
                return probe.credential(token: "new", expired: probe.refreshReturnsExpired)
            },
            transport: { credentials, endpoint in
                BackendTransport(endpoint: endpoint, data: { request in
                    try await probe.verify(request, token: credentials.accessToken)
                }, bytes: { _ in throw URLError(.cancelled) })
            }, bindingProof: { server, device in
                #expect(server == "server" && device == "device")
                return ["proof": "test"]
            }), deviceScope: deviceScope, defaults: defaults)
        connection.address = "https://127.0.0.1:55633"
        connection.serverID = "server"
        connection.hasSavedPairing = true
        return connection
    }

    @Test func cachedWorkbenchRestoresOnlyScopedProjectsAndKeepsDeviceFilterOnReconnect() async throws {
        let suite = UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        defaults.set("server", forKey: "serverID")
        defaults.set("https://127.0.0.1:55633", forKey: "serverAddress")
        let hosts = PadPairedHosts(defaults: defaults)
        hosts.remember(id: "secondary", address: "https://secondary.local")
        let probe = LANProbe()
        let connection = fixture(probe, defaults: defaults, deviceScope: PadWorkspaceDeviceScope(defaults: defaults))
        func offline() -> [PadWorkspaceDevice] {
            connection.offlineWorkspaceDevices(primaryServerID: "server")
        }
        #expect(connection.hasOtherPairedHosts(excluding: "server"))
        #expect(offline().map(\.id) == ["secondary"])
        probe.verifyError = URLError(.timedOut)
        await connection.reconnect(automatic: true)
        let cached = try #require(connection.inventoryScope)
        #expect(!connection.connected && !connection.canWriteWorkspace)
        #expect(offline().map(\.id) == ["server", "secondary"])
        #expect(offline().first?.route == .current)
        connection.selectWorkspaceDevices(["secondary"])
        #expect(offline().map(\.id) == ["secondary"])
        probe.verifyError = nil
        await connection.reconnect(automatic: true)
        #expect(connection.connected && connection.inventoryScope == cached)
        #expect(connection.visibleWorkspaceDevices.map(\.id) == ["secondary"])
        connection.selectWorkspaceDevices(nil)
        connection.disconnect()
        #expect(!connection.canWriteWorkspace && connection.inventoryScope == nil)
        #expect(offline().map(\.id) == ["secondary"])
    }

    @Test func expiredTokenRefreshesBeforeVerification() async throws {
        let probe = LANProbe(expired: true), connection = fixture(probe)
        await connection.reconnect()
        #expect(connection.connected)
        #expect(connection.deviceID == "device")
        #expect(probe.tokens == ["new"])
        #expect(probe.refreshes == 1 && probe.saves == 1)
        #expect(probe.saved?.certificate == "pinned-certificate")
        #expect(connection.lanConnectionNotice == "局域网连接成功。")
        #expect(!connection.lanConnecting && !connection.busy)
    }

    @Test func validCredentialDoesNotRefresh() async {
        let probe = LANProbe(), connection = fixture(probe)
        await connection.reconnect()
        #expect(connection.connected)
        #expect(probe.tokens == ["old"] && probe.refreshes == 0)
    }

    @Test func serverRejectsTokenRefreshesAndRetriesOnlyOnce() async {
        let probe = LANProbe(), connection = fixture(probe)
        probe.rejectOld = true
        await connection.reconnect()
        #expect(connection.connected)
        #expect(probe.tokens == ["old", "new"] && probe.refreshes == 1)
        probe.rejectAll = true
        await connection.reconnect()
        #expect(probe.refreshes == 2)
        #expect(probe.tokens == ["old", "new", "new", "new"])
        #expect(connection.connected) // Previous working connection remains.
        #expect(connection.lanConnectionNotice.contains("重新扫码"))
        #expect(probe.saved != nil)
    }

    @Test func failedRefreshKeepsPairingAndOriginalConnection() async {
        let probe = LANProbe(expired: true), connection = fixture(probe)
        connection.connected = true
        probe.refreshError = URLError(.timedOut)
        await connection.reconnect()
        #expect(connection.connected && connection.hasSavedPairing)
        #expect(probe.saved?.accessToken == "old")
        #expect(probe.tokens.isEmpty && probe.saves == 0)
        #expect(!connection.lanConnectionNotice.isEmpty)
        let error = connection.lanConnectionNotice
        await connection.perform { }
        #expect(connection.lanConnectionNotice == error)
    }

    @Test func missingBindingConfirmationDoesNotCommitCandidate() async {
        let probe = LANProbe(), connection = fixture(probe)
        probe.bindingReceipt = "{}"
        let generation = connection.deliveryTransportGeneration
        await connection.reconnect()
        #expect(!connection.connected && connection.deviceID == nil)
        #expect(connection.deliveryTransportGeneration == generation)
        #expect(probe.saved != nil && probe.refreshes == 0)
    }

    @Test func identityMismatchDoesNotCommitCandidate() async {
        let probe = LANProbe(), connection = fixture(probe)
        probe.wrongIdentity = true
        let generation = connection.deliveryTransportGeneration
        await connection.reconnect()
        #expect(!connection.connected && connection.deviceID == nil)
        #expect(connection.deliveryTransportGeneration == generation)
        #expect(connection.lanConnectionNotice.contains("身份"))
        #expect(probe.saved != nil && probe.refreshes == 0)
    }

    @Test func duplicateClicksCoalesceAndCancelledVerificationDoesNotCommit() async {
        let probe = LANProbe(expired: true), connection = fixture(probe)
        probe.delay = true
        async let first: Void = connection.reconnect()
        async let second: Void = connection.reconnect()
        _ = await (first, second)
        #expect(probe.refreshes == 1 && probe.tokens.count == 1)
        #expect(connection.connected)
        probe.verifyError = CancellationError()
        let generation = connection.deliveryTransportGeneration
        await connection.reconnect()
        #expect(connection.deliveryTransportGeneration == generation)
        #expect(connection.connected && probe.saved != nil)
        #expect(connection.lanConnectionNotice.contains("取消"))
    }

    @Test func revokedDeviceDoesNotTryToBypassRevocation() async {
        let probe = LANProbe(), connection = fixture(probe)
        probe.verifyError = ClientServiceFailure(statusCode: 401, code: "DEVICE_REVOKED")
        await connection.reconnect()
        #expect(!connection.connected && probe.refreshes == 0)
        #expect(probe.saved != nil && connection.hasSavedPairing)
    }

    @Test func backgroundTransportAndManualConnectShareOneTokenRotation() async throws {
        let probe = LANProbe(expired: true), connection = fixture(probe)
        probe.refreshReturnsExpired = true
        await connection.reconnect()
        #expect(connection.connected && probe.refreshes == 1)
        probe.refreshReturnsExpired = false
        probe.delay = true
        let read = Task { try await connection.transport() }
        let click = Task { await connection.reconnect() }
        do { _ = try await read.value } catch is CancellationError { }
        await click.value
        #expect(probe.refreshes == 2 && probe.saves == 2)
        #expect(connection.connected)
    }

    @Test func successfulLANSwitchClearsOldCloudTarget() async throws {
        let probe = LANProbe(), connection = fixture(probe, cloudTarget: UUID())
        connection.connected = true
        let generation = connection.deliveryTransportGeneration
        await connection.reconnect()
        #expect(connection.deliveryTransportGeneration != generation)
        #expect(connection.recoveryRevision == 1)
        let transport = try await connection.transport()
        #expect(transport.endpoint.baseURL.host == "127.0.0.1")
        #expect(probe.relayRecoveries == 0)
    }

    @Test func missingPairingAndBusyConnectionHaveExplicitResults() async {
        let probe = LANProbe(), connection = fixture(probe)
        connection.busy = true
        await connection.reconnect()
        #expect(connection.lanConnectionNotice.contains("其他连接"))
        #expect(probe.tokens.isEmpty)
        connection.busy = false
        probe.saved = nil
        await connection.reconnect()
        #expect(connection.lanConnectionNotice.contains("没有已保存"))
        #expect(!connection.hasSavedPairing)
    }
}

@MainActor
private final class LANProbe {
    var saved: DeviceCredentials?
    var refreshes = 0, saves = 0, relayRecoveries = 0
    var tokens: [String] = []
    var delay = false, rejectOld = false, rejectAll = false, wrongIdentity = false
    var bindingReceipt = #"{"bound":true}"#
    var refreshReturnsExpired = false
    var refreshError: Error?, verifyError: Error?
    init(expired: Bool = false) { saved = credential(token: "old", expired: expired) }
    func credential(token: String, expired: Bool) -> DeviceCredentials {
        .init(certificate: "pinned-certificate", serverId: "server", deviceId: "device",
            accessToken: token, refreshToken: "refresh-\(token)",
            accessExpiresAt: expired ? 0 : Date().timeIntervalSince1970 * 1000 + 900_000,
            refreshExpiresAt: Date().timeIntervalSince1970 * 1000 + 86_400_000)
    }
    func verify(_ request: URLRequest, token: String) throws -> (Data, HTTPURLResponse) {
        if request.url?.path == "/client/v1/device-identity" {
            #expect(request.httpMethod == "POST")
            return (Data(bindingReceipt.utf8), HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
        tokens.append(token)
        #expect(request.url?.path == "/client/v1/me")
        #expect(request.value(forHTTPHeaderField: "X-Corptie-Connection-ID") != nil)
        if let verifyError { throw verifyError }
        if rejectAll || (rejectOld && token == "old") {
            throw ClientServiceFailure(statusCode: 401, code: "INVALID_CREDENTIAL")
        }
        let data = try JSONSerialization.data(withJSONObject: ["serverId": wrongIdentity ? "wrong" : "server", "deviceId": "device"])
        return (data, HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
    }
}
