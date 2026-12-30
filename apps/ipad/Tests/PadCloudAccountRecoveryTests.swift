import Foundation
import os
import Testing
import CorptieClientCore
import CorptieClientSecurity
@testable import CorptieConversation
@testable import CorptieMobileState

@Suite(.serialized) @MainActor
struct PadCloudAccountRecoveryTests {
    @Test func pickerKeepsDistinctActiveMacsAndDoesNotReportBusyOrInvalidConnectionsAsSuccessful() async throws {
        func device(_ kind: String, access: String? = nil, revoked: Bool = false) throws -> CloudDevice {
            let relay = access.map { #"{"host":"\#($0)"}"# } ?? "{}"
            let json = """
            {"id":"\(UUID().uuidString)","kind":"\(kind)","relay":\(relay),"displayName":"Studio","publicKeyAlgorithm":"X25519",
             "publicKey":"test","authEpoch":1,"createdAt":0,"updatedAt":0,"lastSeenAt":0,"revokedAt":\(revoked ? "1" : "null")}
            """
            return try JSONDecoder().decode(CloudDevice.self, from: Data(json.utf8))
        }
        let connection = PadConnection()
        let first = try device("mac", access: "account"), second = try device("mac", access: "account")
        let removed = try device("mac", access: "account", revoked: true), phone = try device("mobile")
        let windows = try device("windows", access: "approval")
        let removedWindows = try device("windows", access: "approval", revoked: true)
        connection.cloudDevices = [phone, removed, removedWindows, try device("mac"), try device("windows")]
        #expect(connection.availableCloudHosts.isEmpty)
        connection.cloudDevices += [first, second, windows]
        #expect(connection.availableCloudHosts == [first, second, windows])
        #expect(windows.displayIcon == .windows)
        connection.busy = true
        let busy = await connection.connectCloud(to: first)
        #expect(!busy)
        connection.busy = false
        let rejected = await connection.connectCloud(to: removed)
        #expect(!rejected)
        #expect(connection.connectedCloudMacID == nil)
    }

    @Test func accountRetryKeepsCurrentLANHostOnPhoneAndPad() async {
        for phone in [false, true] {
            var reads = 0
            let connection = PadConnection(cloudAuthDependencies: .init(load: { _ in
                reads += 1
                if reads == 1 { throw CredentialVaultError.keychain(-25308) }
                return nil
            }, save: { _, _ in }, refresh: { tokens, _ in tokens }),
            deviceScope: phone ? PadWorkspaceDeviceScope() : nil)
            connection.connected = true
            connection.serverID = "lan-host"
            await connection.restoreCloudConnection()
            #expect(connection.cloudAccountState == .storageUnavailable)
            await connection.retryCloudRestore()
            #expect(reads == 2 && connection.cloudAccountState == .signedOut)
            #expect(connection.connected && connection.serverID == "lan-host")
        }
    }

    private func directoryConnection(transport localTransport: BackendTransport? = nil,
                                     factory: PadConnection.RelayFactory? = nil,
                                     lan: PadConnection.LANAuthDependencies? = nil,
                                     defaults: UserDefaults = .standard) throws -> PadConnection {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [AccountDirectoryProtocol.self]
        let endpoint = try BackendEndpoint(URL(string: "https://cloud.example.test")!)
        let client = try CloudDeviceClient(endpoint: endpoint, accessToken: "fixture", configuration: configuration)
        let credential = try CloudCredential(tokens: JSONDecoder().decode(CloudOAuthTokens.self, from: Data(
            #"{"accessToken":"fixture","refreshToken":"test","tokenType":"DPoP","expiresAt":10000000000,"scope":"openid"}"#.utf8)),
            identity: saved().identity)
        let local = DeviceCredentials(certificate: "A", serverId: "work", deviceId: "phone",
            accessToken: "", refreshToken: "", accessExpiresAt: 0, refreshExpiresAt: 0)
        let transport = localTransport ?? BackendTransport(endpoint: endpoint, data: { _ in throw CancellationError() },
                                         bytes: { _ in throw CancellationError() })
        let connection = PadConnection(transportOverride: transport, relayFactory: factory ?? { _ in
            throw URLError(.cannotConnectToHost)
        }, credentials: local, cloudAuthDependencies: .init(load: { _ in credential },
            save: { _, _ in Issue.record("Unexpected save") }, refresh: { _, _ in throw CancellationError() },
            deviceClient: client), lanAuthDependencies: lan, defaults: defaults)
        connection.serverID = "work"
        connection.address = "192.0.2.1"
        connection.connected = true
        AccountDirectoryProtocol.listStatus = 200
        AccountDirectoryProtocol.revokeStatus = 200
        AccountDirectoryProtocol.revokeCount = 0
        return connection
    }

    @MainActor private final class RouteProbe {
        var attempts = [UUID]()
        var grants = 0
        var remoteIdentity = ""
        var onConnect: (() -> Void)?
    }

    @Test func loginConnectsEveryOnlineComputerOnceWithoutPickingOrRequestingLANAccess() async throws {
        let suite = UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer {
            AccountDirectoryProtocol.hostsOnline = false
            AccountProfileStore.shared.disconnect()
            defaults.removePersistentDomain(forName: suite)
        }
        let probe = RouteProbe()
        let connection = try directoryConnection(factory: { id in
            probe.attempts.append(id)
            let identity = """
            {"serverId":"\(UUID())","deviceId":"\(UUID())","cloudHostID":"\(id)"}
            """
            return CloudRelayHTTPClient(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
                                        channel: RecoveryChannel(replies: ["/client/v1/me":identity]))
        }, defaults: defaults)
        connection.connected = false
        connection.serverID = ""
        connection.address = ""
        AccountDirectoryProtocol.hostsOnline = true
        await connection.restoreLastConnection()
        for _ in 0..<100 where connection.cloudHosts.count < 1 { try await Task.sleep(for: .milliseconds(5)) }
        #expect(connection.connected && connection.usesDirectCloudWorkspace)
        #expect(connection.workspaceDevices.count == 2 && connection.cloudHosts.count == 1)
        #expect(probe.attempts.count == 2 && Set(probe.attempts) == Set(connection.availableCloudHosts.map(\.id)))
        await connection.refreshCloudDevices(reportSuccess: false)
        #expect(probe.attempts.count == 2)
        let extra = try #require(connection.cloudHosts.keys.first)
        connection.cloudDevices.removeAll { $0.id == extra }
        #expect(connection.cloudHosts.isEmpty && connection.workspaceDevices.count == 1)
        connection.disconnect()
    }

    @Test func directWindowsIdentityIsRequiredAndNoLANGrantIsRequested() async throws {
        let suite = UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer {
            defaults.removePersistentDomain(forName: suite)
            AccountProfileStore.shared.disconnect()
        }
        let registration = UUID(), server = UUID(), principal = UUID()
        let target = try JSONDecoder().decode(CloudDevice.self, from: Data("""
        {"id":"\(registration)","kind":"windows","relay":{"host":"approval"},"displayName":"PC","publicKeyAlgorithm":"X25519",
         "publicKey":"test","authEpoch":1,"createdAt":0,"updatedAt":0,"lastSeenAt":0}
        """.utf8))
        let identity = """
        {"serverId":"\(server)","deviceId":"\(principal)","cloudHostID":"\(registration)"}
        """
        let channel = RecoveryChannel(replies: ["/client/v1/me":identity])
        let connection = try directoryConnection(factory: { id in
            #expect(id == registration)
            return CloudRelayHTTPClient(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!), channel: channel)
        }, defaults: defaults)
        connection.connected = false
        await connection.restoreCloudConnection()
        connection.cloudDevices = [target]
        let connected = await connection.connectCloud(to: target)
        #expect(connected && connection.usesDirectCloudWorkspace && connection.currentHostIcon == .windows)
        #expect(connection.canOperate && !connection.isRelayed)
        #expect(connection.serverID == server.uuidString.lowercased())
        #expect(connection.deviceID == principal.uuidString.lowercased())
        #expect(!connection.hasSavedPairing && defaults.string(forKey: "serverAddress") == nil)
        #expect(await channel.methods == ["GET"])
        let routes = PadWorkspaceDevice.directory(serverID: "mac", name: "Mac", paired: [server.uuidString:"lan"],
            shared: [], cloud: [.init(id: connection.serverID, name: "PC", route: .cloud(registration))])
        #expect(routes.count == 2 && routes.last?.route == .cloud(registration))
        let wrong = RecoveryChannel(replies: ["/client/v1/me":identity.replacingOccurrences(of: registration.uuidString, with: UUID().uuidString)])
        let bad = CloudRelayHTTPClient(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!), channel: wrong)
        await #expect(throws: CredentialVaultError.self) { try await bad.workspaceIdentity(for: target) }
        await bad.close()
        connection.disconnect()
        #expect(!connection.usesDirectCloudWorkspace && !connection.connected)
    }

    @Test func verifiedLANRegistrationSelectsOnlyThatMacAndReturnsToLAN() async throws {
        let suite = UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer {
            defaults.removePersistentDomain(forName: suite)
            AccountProfileStore.shared.disconnect()
        }
        let target = try #require(UUID(uuidString: "00000000-0000-0000-0000-000000000002"))
        let identity = """
        {"serverId":"work","deviceId":"phone","hostCertificate":"A","cloudHostID":"\(target.uuidString)"}
        """
        let now = Date().timeIntervalSince1970 * 1000
        let grant = """
        {"address":"https://studio.local","certificate":"A","serverId":"work","deviceId":"phone",
         "accessToken":"online","refreshToken":"refresh","accessExpiresAt":\(now + 600_000),
         "refreshExpiresAt":\(now + 3_600_000),"cloudValidatedAt":\(now)}
        """
        let probe = RouteProbe()
        probe.remoteIdentity = identity
        let endpoint = try BackendEndpoint(URL(string: "https://studio.local")!)
        let transport = BackendTransport(endpoint: endpoint, data: { request in
            guard let url = request.url, url.path == "/client/v1/me",
                  request.value(forHTTPHeaderField: "X-Corptie-Route-Info") == "1" else { throw URLError(.badURL) }
            return (Data(identity.utf8), HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }, bytes: { _ in throw CancellationError() })
        let connection = try directoryConnection(transport: transport, factory: { id in
            probe.attempts.append(id)
            probe.onConnect?()
            return CloudRelayHTTPClient(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
                channel: RecoveryChannel(replies: ["/client/v1/me": probe.remoteIdentity,
                                                   "/client/v1/device-identity": #"{"bound":true}"#,
                                                   "/client/v1/cloud/offline-lan-grant": grant]))
        }, lan: .init(load: { _, _ in nil }, save: { saved, _, _ in
            #expect(saved.cloudValidatedAt != nil)
            probe.grants += 1
        }, refresh: { _, _ in throw CancellationError() }, transport: { _, _ in transport },
           bindingProof: { _, _ in ["proof": "test"] }), defaults: defaults)
        await connection.restoreCloudConnection()
        #expect(connection.availableCloudHosts.count == 2)
        #expect(connection.linkedCloudMacID == target)
        #expect(probe.attempts.isEmpty)

        connection.applyNetworkPath(.init(available: true, interfaces: "wifi"))
        // Let a transient loss and an extra interface report arrive while the
        // Cloud handshake is in flight. Only one authenticated target is needed.
        probe.onConnect = { [weak connection] in
            guard let connection else { return }
            probe.onConnect = nil
            connection.applyNetworkPath(.init(available: false, interfaces: ""))
            connection.applyNetworkPath(.init(available: true, interfaces: "cellular"))
            connection.applyNetworkPath(.init(available: true, interfaces: "cellular,other"))
        }
        connection.applyNetworkPath(.init(available: true, interfaces: "cellular"))
        for _ in 0..<150 where !connection.usesCloudRoute {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(connection.connectedCloudMacID == target)
        #expect(probe.attempts == [target] && probe.grants == 1)
        #expect(!connection.canWriteWorkspace)
        #expect(connection.recoveryBlockedMessage == nil)
        #expect(connection.connectionStatusNotice(reconnectFailed: false) == nil)
        let scope = connection.automationNotificationScope
        connection.applyNetworkPath(.init(available: true, interfaces: "wifi"))
        for _ in 0..<150 where connection.usesCloudRoute {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(connection.connected && !connection.usesCloudRoute)
        #expect(connection.automationNotificationScope == scope)
        #expect(connection.deviceID == "phone" && connection.serverID == "work")

        let secondRelay = await connection.tryAlternateRoute()
        try #require(secondRelay && connection.usesCloudRoute && probe.grants == 1)
        let secondLocal = await connection.tryAlternateRoute()
        try #require(secondLocal && !connection.usesCloudRoute && connection.automationNotificationScope == scope)

        probe.remoteIdentity = identity.replacingOccurrences(of: #""A""#, with: #""other""#)
        let mismatch = await connection.tryAlternateRoute()
        #expect(!mismatch && !connection.usesCloudRoute && probe.grants == 1)
        #expect(connection.alternateRouteIssue != nil && connection.recoveryBlockedMessage == nil)
        #expect(connection.connectionStatusNotice(reconnectFailed: false) == nil)
        #expect(connection.connectionStatusNotice(reconnectFailed: true) == connection.alternateRouteIssue)
        let blocked = await connection.tryAlternateRoute()
        #expect(!blocked && probe.attempts == [target, target, target])
        connection.retryRealtimeRecovery()
        probe.remoteIdentity = identity
        probe.onConnect = { [weak connection] in connection?.disconnect() }
        let cancelled = await connection.tryAlternateRoute()
        #expect(!cancelled && !connection.connected && connection.manuallyDisconnected)
        #expect(probe.attempts == [target, target, target, target] && probe.grants == 1)
        #expect(defaults.string(forKey: "connectionMode") == "lan")
    }

    @Test func manualAssociationChecksOnlyChosenRegistrationAndDoesNotReplaceLocalTransport() async throws {
        let suite = UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer {
            defaults.removePersistentDomain(forName: suite)
            AccountProfileStore.shared.disconnect()
        }
        let probe = RouteProbe()
        let connection = try directoryConnection(factory: { id in
            probe.attempts.append(id)
            let identity = """
            {"serverId":"work","deviceId":"phone","hostCertificate":"A","cloudHostID":"\(id.uuidString)"}
            """
            return CloudRelayHTTPClient(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
                                        channel: RecoveryChannel(replies: ["/client/v1/me": identity]))
        }, defaults: defaults)
        let generation = connection.deliveryTransportGeneration
        await connection.restoreCloudConnection()
        let mac = try #require(connection.availableCloudHosts.last)
        #expect(connection.linkedCloudMacID == nil)
        let linked = await connection.associateCloudMac(mac)
        #expect(linked && connection.linkedCloudMacID == mac.id && probe.attempts == [mac.id])
        #expect(connection.deliveryTransportGeneration == generation && connection.hasIndependentLANPairing)
        await connection.revokeCloudDevice(mac)
        #expect(connection.linkedCloudMacID == nil && connection.hasIndependentLANPairing)
        let restored = await connection.tryAlternateRoute()
        #expect(!restored && probe.attempts.count == 1)
    }

    @Test func relayMismatchKeepsLANAndAccountAndNamesTheAffectedTarget() async throws {
        let connection = try directoryConnection(factory: { _ in throw ClientUpdateRequired(target: .cloud, required: 2) })
        defer { AccountProfileStore.shared.disconnect() }
        await connection.restoreCloudConnection()
        let target = try #require(connection.availableCloudHosts.last)
        #expect(await connection.connectCloud(to: target) == false)
        #expect(connection.cloudAccountState == .authenticated && connection.accountDirectory == .ready)
        #expect(connection.targetNotice?.contains("更新 Corptie Cloud") == true)
        #expect(connection.targetNotice?.contains(target.displayName) == true)
        #expect(connection.hasIndependentLANPairing && connection.recoveryBlockedMessage == nil)
        #expect(!connection.stopRecoveryForUpdate(ClientUpdateRequired(target: .client, feature: "tasks.edit")))
        #expect(connection.stopRecoveryForUpdate(ClientUpdateRequired(target: .host)))
        #expect(connection.recoveryBlockedMessage?.contains("目标主机") == true)
        connection.retryRealtimeRecovery()
        #expect(connection.recoveryBlockedMessage == nil)
    }

    @Test func targetFailurePreservesAuthenticatedAccountAndDirectory() async throws {
        let connection = try directoryConnection()
        defer { AccountProfileStore.shared.disconnect() }
        await connection.restoreCloudConnection()
        let target = try #require(connection.availableCloudHosts.last)
        let success = await connection.connectCloud(to: target)
        #expect(!success)
        #expect(connection.cloudAccountState == .authenticated)
        #expect(connection.accountDirectory == .ready)
        #expect(connection.accountNotice == nil)
        #expect(connection.failedCloudTarget?.id == target.id)
        #expect(connection.accountDeviceDirectory.deviceCount == 2)
        #expect(connection.hasIndependentLANPairing)
        let host = connection.accountHostPresentation(realtimeConnected: true, hasInterrupted: false)
        #expect(host?.route == .lan && host?.registrationID == nil)
        #expect(host?.status == "当前连接 · 局域网")
    }

    @Test func profileRefreshWaitsForReadAndLeavesTheDirectoryAndLANHostAlone() async throws {
        let connection = try directoryConnection()
        let store = AccountProfileStore.shared
        defer {
            AccountDirectoryProtocol.profileStatus.withLock { $0 = 200 }
            AccountDirectoryProtocol.listStatus = 200
            store.disconnect()
        }
        await connection.restoreCloudConnection()
        await store.refresh()?.value
        let user = try #require(store.profile)
        let devices = connection.cloudDevices
        let generation = connection.deliveryTransportGeneration
        AccountDirectoryProtocol.listStatus = 503
        AccountDirectoryProtocol.profileStatus.withLock { $0 = 503 }
        await connection.refreshAccountProfile()
        #expect(store.isUnavailable && store.profile == user)
        #expect(connection.accountDirectory == .ready && connection.cloudDevices == devices)

        AccountDirectoryProtocol.profileStatus.withLock { $0 = 200 }
        connection.busy = true
        await connection.refreshAccountProfile()
        #expect(store.isUnavailable)
        connection.busy = false
        await connection.refreshAccountProfile()
        #expect(store.phase == .ready && store.profile == user)
        #expect(connection.deliveryTransportGeneration == generation && connection.hasIndependentLANPairing)
    }

    @Test func directoryFailureDoesNotReachTargetOrEraseCurrentList() async throws {
        let connection = try directoryConnection()
        defer { AccountProfileStore.shared.disconnect() }
        await connection.restoreCloudConnection()
        let before = connection.cloudDevices
        #expect(before.count == 2)
        AccountDirectoryProtocol.listStatus = 503
        await connection.refreshCloudDevices()
        #expect(connection.accountDirectory == .unavailable)
        #expect(connection.cloudAccountState == .authenticated && !connection.cloudAccountNeedsRecovery)
        #expect(connection.cloudDevices == before)
        #expect(connection.accountDeviceDirectory.deviceCount == 2)
        #expect(connection.failedCloudTarget == nil && !connection.canSelectCloudHost)
        AccountDirectoryProtocol.listStatus = 200
        await connection.refreshCloudDevices()
        #expect(connection.accountDirectory == .ready && connection.hasIndependentLANPairing)
    }

    @Test func coldDirectoryFailureEndsRestoringWithSavedCredential() async throws {
        let connection = try directoryConnection()
        defer { AccountProfileStore.shared.disconnect() }
        AccountDirectoryProtocol.listStatus = 503
        await connection.restoreCloudConnection()
        #expect(connection.cloudAccountState == .credentialAvailable && connection.cloudSignedIn)
        #expect(connection.accountDirectory == .unavailable && connection.accountNotice == nil)
        #expect(!connection.canSelectCloudHost)
        AccountDirectoryProtocol.listStatus = 200
        await connection.refreshCloudDevices()
        #expect(connection.cloudAccountState == .authenticated)
        AccountDirectoryProtocol.listStatus = 401
        await connection.refreshCloudDevices()
        #expect(!connection.cloudNeedsLogin && connection.accountDirectory == .unavailable)
        #expect(connection.hasIndependentLANPairing)
    }

    @Test func deniedRemovalNeverRetriesOrClearsAnActiveAccount() async throws {
        let connection = try directoryConnection()
        defer { AccountProfileStore.shared.disconnect() }
        await connection.restoreCloudConnection()
        let selected = try #require(connection.cloudDevices.last)
        let before = connection.cloudDevices
        AccountDirectoryProtocol.revokeStatus = 403
        await connection.revokeCloudDevice(selected)
        #expect(connection.cloudDevices == before && connection.cloudSignedIn && !connection.cloudNeedsLogin)
        #expect(connection.cloudNotice.contains("权限") && AccountDirectoryProtocol.revokeCount == 1)
        AccountDirectoryProtocol.revokeStatus = 401
        await connection.revokeCloudDevice(selected)
        #expect(!connection.cloudNeedsLogin && connection.hasIndependentLANPairing)
        #expect(AccountDirectoryProtocol.revokeCount == 2)
    }

    @Test func revokedRegistrationCannotReturnAfterLateRefresh() async throws {
        let connection = try directoryConnection()
        defer { AccountProfileStore.shared.disconnect() }
        await connection.restoreCloudConnection()
        let first = try #require(connection.cloudDevices.first)
        let second = try #require(connection.cloudDevices.last)
        #expect(first.displayName == second.displayName && first.id != second.id)
        AccountDirectoryProtocol.listStatus = 503
        await connection.revokeCloudDevice(second)
        #expect(AccountDirectoryProtocol.revokeCount == 1)
        #expect(connection.accountDirectory == .unavailable)
        #expect(connection.cloudDevices == [first] && connection.hasIndependentLANPairing)
        AccountDirectoryProtocol.listStatus = 200
        await connection.refreshCloudDevices()
        #expect(connection.cloudDevices == [first] && connection.accountDeviceDirectory.deviceCount == 1)
        let reconnected = await connection.connectCloud(to: second)
        #expect(!reconnected && connection.failedCloudTarget == nil)
    }

    @Test func lanDisplayRequiresVerifiedHostBinding() {
        let generation = UUID()
        let link = PadConnection.CloudHostLink(registrationID: UUID(), serverID: "work",
                                               certificate: "A", generation: generation)
        func saved(_ server: String, _ certificate: String?) -> DeviceCredentials {
            DeviceCredentials(certificate: certificate, serverId: server, deviceId: "phone",
                              accessToken: "", refreshToken: "", accessExpiresAt: 0, refreshExpiresAt: 0)
        }
        #expect(link.matches(saved("work", "A"), generation: generation))
        #expect(!link.matches(saved("other", "A"), generation: generation))
        #expect(!link.matches(saved("work", "B"), generation: generation))
        #expect(!link.matches(saved("work", nil), generation: generation))
        #expect(!link.matches(saved("work", "A"), generation: UUID()))
    }

    @Test func interruptedCloudDoesNotBecomeLAN() throws {
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: { _ in throw CancellationError() }, bytes: { _ in throw CancellationError() })
        let grant = DeviceCredentials(serverId: "work", deviceId: "phone", accessToken: "",
                                      refreshToken: "", accessExpiresAt: 0, refreshExpiresAt: 0)
        let connection = PadConnection(transportOverride: transport, cloudTargetMacID: UUID(), credentials: grant)
        connection.serverID = "work"
        connection.connected = true
        let host = try #require(connection.accountHostPresentation(realtimeConnected: true, hasInterrupted: true))
        #expect(host.route == nil && host.connectedID == nil && host.state == .offline)
        connection.disconnect()
        #expect(connection.accountHostPresentation(realtimeConnected: true, hasInterrupted: false) == nil)
    }

    private func saved() throws -> CloudCredential {
        CloudCredential(tokens: try JSONDecoder().decode(CloudOAuthTokens.self, from: Data(
            #"{"accessToken":"test-access","refreshToken":"test-refresh","tokenType":"DPoP","expiresAt":-10000000000,"scope":"openid"}"#.utf8)),
            identity: try CloudDeviceIdentity(kind: .mobile, displayName: "Test", privateKey: Data(repeating: 7, count: 32)))
    }

    @Test func mainPadOwnsProfileButAdditionalHostsCannotReplaceIt() throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [LoginProbeProtocol.self]
        let endpoint = try BackendEndpoint(URL(string: "https://cloud.example.test")!)
        let client = try CloudDeviceClient(endpoint: endpoint, accessToken: "test-only", configuration: config)
        defer { AccountProfileStore.shared.disconnect() }
        let parent = PadConnection()
        #expect(parent.deviceScope == nil)
        parent.connectProfile(client, deviceID: UUID())
        #expect(AccountProfileStore.shared.accountEndpoint?.baseURL == endpoint.baseURL)
        let second = try BackendEndpoint(URL(string: "https://other.example.test")!)
        let child = PadConnection(additionalHost: true)
        child.connectProfile(try CloudDeviceClient(endpoint: second, accessToken: "other", configuration: config), deviceID: UUID())
        #expect(AccountProfileStore.shared.accountEndpoint?.baseURL == endpoint.baseURL)
    }

    @Test func conflictingRegistrationPreservesProfileAndListWithoutRecoveryLoop() async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [BoundDeviceProtocol.self]
        let endpoint = try BackendEndpoint(URL(string: "https://cloud.example.test")!)
        let client = try CloudDeviceClient(endpoint: endpoint, accessToken: "test-only", configuration: configuration)
        let credential = try CloudCredential(tokens: JSONDecoder().decode(CloudOAuthTokens.self, from: Data(
            #"{"accessToken":"test-only","refreshToken":"test","tokenType":"DPoP","expiresAt":10000000000,"scope":"openid"}"#.utf8)),
            identity: saved().identity)
        let connection = PadConnection(cloudAuthDependencies: .init(load: { _ in credential },
            save: { _, _ in Issue.record("Login must be retained") }, refresh: { _, _ in throw URLError(.cancelled) },
            deviceClient: client))
        defer { AccountProfileStore.shared.disconnect() }
        BoundDeviceProtocol.writes = 0
        await connection.restoreCloudConnection()
        #expect(connection.cloudSignedIn && !connection.cloudNeedsLogin && !connection.cloudAccountNeedsRecovery)
        #expect(connection.accountDirectory == .registrationRequiresLogin)
        #expect(connection.cloudDevices.first?.displayName == "Existing Mac")
        #expect(connection.cloudCurrentDeviceID == credential.identity.id)
        #expect(AccountProfileStore.shared.accountEndpoint?.baseURL == endpoint.baseURL)
        #expect(!connection.connectedThroughCloud)
        await connection.refreshCloudDevices()
        #expect(BoundDeviceProtocol.writes == 1)
        #expect(connection.accountDirectory == .registrationRequiresLogin)
    }

    @Test func gatewayFailureRetainsAccountAndIdentityWithoutSavingOrDeleting() async throws {
        let credential = try saved()
        var writes = 0
        let connection = PadConnection(cloudAuthDependencies: .init(load: { _ in credential },
            save: { _, _ in writes += 1 }, refresh: { _, _ in throw ClientConnectionError.httpStatus(502) }))
        await connection.restoreCloudConnection()
        #expect(connection.cloudSignedIn)
        #expect(connection.cloudAccountState == .temporarilyUnavailable)
        #expect(connection.cloudCurrentDeviceID == credential.identity.id)
        #expect(connection.cloudAccountNeedsRecovery)
        #expect(!connection.cloudNeedsLogin)
        #expect(connection.accountNotice == connection.cloudAccountStatus)
        #expect(writes == 0)
    }

    @Test func cloudSignOutPreservesOnlyAnIndependentLANPairing() throws {
        let transport = BackendTransport(endpoint: try BackendEndpoint(URL(string: "http://127.0.0.1")!),
            data: { _ in throw URLError(.cancelled) }, bytes: { _ in throw URLError(.cancelled) })
        var credentials = DeviceCredentials(serverId: "server", deviceId: "mobile", accessToken: "",
                                            refreshToken: "", accessExpiresAt: 0, refreshExpiresAt: 0)
        let lan = PadConnection(transportOverride: transport, credentials: credentials)
        lan.connected = true
        #expect(lan.hasIndependentLANPairing)
        let cloud = PadConnection(transportOverride: transport, cloudTargetMacID: UUID(), credentials: credentials)
        cloud.connected = true
        #expect(!cloud.hasIndependentLANPairing)
        credentials.cloudValidatedAt = 1
        let grant = PadConnection(transportOverride: transport, credentials: credentials)
        grant.connected = true
        #expect(!grant.hasIndependentLANPairing)
    }

    @Test func keychainFailureIsNotSignedOutAndMissingIsDistinct() async {
        let unavailable = PadConnection(cloudAuthDependencies: .init(load: { _ in throw CredentialVaultError.keychain(-25308) },
            save: { _, _ in }, refresh: { tokens, _ in tokens }))
        await unavailable.restoreCloudConnection()
        #expect(unavailable.cloudAccountState == .storageUnavailable)
        #expect(unavailable.cloudAccountNeedsRecovery)
        #expect(unavailable.accountNotice == unavailable.cloudAccountStatus)
        let absent = PadConnection(cloudAuthDependencies: .init(load: { _ in nil }, save: { _, _ in }, refresh: { tokens, _ in tokens }))
        await absent.restoreCloudConnection()
        #expect(absent.cloudAccountState == .signedOut)
        #expect(!absent.cloudAccountNeedsRecovery)
        #expect(absent.accountNotice == nil)
    }

    @Test func onlyDefinitiveRefreshDenialRequestsLogin() async throws {
        let credential = try saved()
        for failure in [ClientConnectionError.httpStatus(400), .httpStatus(502), .httpStatus(401), .httpStatus(403)] {
            let connection = PadConnection(cloudAuthDependencies: .init(load: { _ in credential }, save: { _, _ in },
                refresh: { _, _ in throw failure }))
            await connection.restoreCloudConnection()
            #expect(connection.cloudAccountState == .temporarilyUnavailable)
            #expect(connection.cloudCurrentDeviceID == credential.identity.id)
        }
        let rejected = PadConnection(cloudAuthDependencies: .init(load: { _ in credential }, save: { _, _ in },
            refresh: { _, _ in throw CloudOAuthRefreshError.invalidGrant }))
        await rejected.restoreCloudConnection()
        #expect(rejected.cloudAccountState == .reauthenticationRequired)
        #expect(rejected.cloudNeedsLogin)
        #expect(rejected.accountNotice == rejected.cloudAccountStatus)
        #expect(!rejected.cloudAccountNeedsRecovery)
    }

    @Test func concurrentRefreshUsesOneRequestAndOneSave() async throws {
        let credential = try saved()
        var refreshes = 0, saves = 0
        let connection = PadConnection(cloudAuthDependencies: .init(load: { _ in credential },
            save: { _, _ in saves += 1 }, refresh: { _, _ in
                refreshes += 1
                try await Task.sleep(for: .milliseconds(30))
                return try JSONDecoder().decode(CloudOAuthTokens.self, from: Data(
                    #"{"accessToken":"new-access","refreshToken":"test-refresh","tokenType":"DPoP","expiresAt":10000000000,"scope":"openid"}"#.utf8))
            }))
        let config = try CorptieCloudService.nativeOAuth(clientID: "corptie-ios")
        async let a = connection.validCloudCredential(config)
        async let b = connection.validCloudCredential(config)
        let (first, second) = try await (a, b)
        #expect(first == second)
        #expect(first.identity == credential.identity)
        #expect(refreshes == 1)
        #expect(saves == 1)
        #expect(try await connection.validCloudCredential(config) == first)
        #expect(refreshes == 1)
    }

    @Test func loginProbeIsBoundedCredentialFreeAndDoesNotAuthorizeOn502() async throws {
        let settings = URLSessionConfiguration.ephemeral
        settings.protocolClasses = [LoginProbeProtocol.self]
        let session = URLSession(configuration: settings)
        defer { session.invalidateAndCancel() }
        let connection = PadConnection()
        LoginProbeProtocol.status = 502
        await #expect(throws: ClientConnectionError.httpStatus(502)) { try await connection.prepareCloudSignIn(session: session) }
        #expect(!connection.cloudSignInPreparing)
        #expect(LoginProbeProtocol.request?.url?.path == "/healthz")
        #expect(LoginProbeProtocol.request?.value(forHTTPHeaderField: "Authorization") == nil)
        #expect(LoginProbeProtocol.request?.httpBody == nil)
        #expect(LoginProbeProtocol.request?.timeoutInterval == 5)
        LoginProbeProtocol.status = 200
        let config = try await connection.prepareCloudSignIn(session: session)
        #expect(config.clientID == "corptie-ios")
        #expect(try CloudOAuthAuthorization(configuration: config).url.path == "/api/auth/oauth2/authorize")
        #expect(!connection.cloudSignInPreparing)
    }

    @Test func refreshedTokenSurvivesTransientKeychainSaveFailureWithoutAnotherRefresh() async throws {
        let credential = try saved()
        var refreshes = 0, saves = 0
        let updated = try JSONDecoder().decode(CloudOAuthTokens.self, from: Data(
            #"{"accessToken":"new-access","refreshToken":"test-refresh","tokenType":"DPoP","expiresAt":10000000000,"scope":"openid"}"#.utf8))
        let connection = PadConnection(cloudAuthDependencies: .init(load: { _ in credential },
            save: { _, _ in
                saves += 1
                if saves == 1 { throw CredentialVaultError.keychain(-25308) }
            }, refresh: { _, _ in refreshes += 1; return updated }))
        let config = try CorptieCloudService.nativeOAuth(clientID: "corptie-ios")
        do { _ = try await connection.validCloudCredential(config); Issue.record("First persistence must fail") }
        catch { #expect(error is CredentialVaultError) }
        let recovered = try await connection.validCloudCredential(config)
        #expect(recovered.tokens == updated)
        #expect(recovered.identity == credential.identity)
        #expect(refreshes == 1)
        #expect(saves == 2)
    }
}

private final class AccountDirectoryProtocol: URLProtocol, @unchecked Sendable {
    static let profileStatus = OSAllocatedUnfairLock(initialState: 200)
    nonisolated(unsafe) static var hostsOnline = false
    nonisolated(unsafe) static var listStatus = 200
    nonisolated(unsafe) static var revokeStatus = 200
    nonisolated(unsafe) static var revokeCount = 0
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let date = "2026-10-03T00:00:00Z"
        func device(_ index: Int, revoked: Bool = false) -> String {
            """
            {"id":"00000000-0000-0000-0000-00000000000\(index)","kind":"mac","hostOnline":\(Self.hostsOnline),"relay":{"host":"account","client":["account","approval"]},"displayName":"Studio",
             "publicKeyAlgorithm":"X25519","publicKey":"key","authEpoch":1,"createdAt":"\(date)",
             "updatedAt":"\(date)","lastSeenAt":"\(date)","revokedAt":\(revoked ? "\"\(date)\"" : "null")}
            """
        }
        var status = 200
        let body: String
        switch request.httpMethod {
        case "POST": body = "{\"device\":\(device(1))}"
        case "DELETE":
            guard request.url?.lastPathComponent == "00000000-0000-0000-0000-000000000002" else {
                client?.urlProtocol(self, didFailWithError: URLError(.badURL))
                return
            }
            Self.revokeCount += 1
            status = Self.revokeStatus
            body = status == 200 ? "{\"device\":\(device(2, revoked: true))}" : #"{"code":"REMOVAL_DENIED"}"#
        default:
            if request.url?.path == "/v1/account" {
                status = Self.profileStatus.withLock { $0 }
                body = status == 200 ? #"{"sub":"account","name":"Test"}"# : #"{"code":"PROFILE_FAILED"}"#
            } else {
                status = Self.listStatus
                body = status == 200 ? "{\"devices\":[\(device(1)),\(device(2))]}" : #"{"code":"LIST_FAILED"}"#
            }
        }
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: status,
            httpVersion: "HTTP/1.1", headerFields: nil)!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

private final class BoundDeviceProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var writes = 0
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let body: String
        let write = request.httpMethod == "POST"
        if write {
            Self.writes += 1
            body = #"{"code":"DEVICE_SESSION_BOUND"}"#
        } else if request.url?.path == "/v1/account" {
            body = #"{"sub":"test","name":"Test"}"#
        } else {
            body = #"{"devices":[{"id":"11111111-1111-1111-1111-111111111111","kind":"mac","relay":{"host":"account","client":["approval"]},"displayName":"Existing Mac","publicKeyAlgorithm":"X25519","publicKey":"key","authEpoch":1,"createdAt":"2026-10-03T00:00:00Z","updatedAt":"2026-10-03T00:00:00Z","lastSeenAt":"2026-10-03T00:00:00Z","revokedAt":null}]}"#
        }
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: write ? 403 : 200,
            httpVersion: "HTTP/1.1", headerFields: nil)!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

private final class LoginProbeProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var status = 200
    nonisolated(unsafe) static var request: URLRequest?
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        Self.request = request
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: Self.status,
            httpVersion: "HTTP/1.1", headerFields: nil)!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data("{}".utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() { }
}
