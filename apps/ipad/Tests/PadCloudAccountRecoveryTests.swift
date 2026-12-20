import Foundation
import Testing
import CorptieClientCore
import CorptieClientSecurity
@testable import CorptieConversation
@testable import CorptieMobileState

@Suite(.serialized) @MainActor
struct PadCloudAccountRecoveryTests {
    @Test func pickerKeepsDistinctActiveMacsAndDoesNotReportBusyOrInvalidConnectionsAsSuccessful() async throws {
        func device(_ kind: String, revoked: Bool = false) throws -> CloudDevice {
            let json = """
            {"id":"\(UUID().uuidString)","kind":"\(kind)","displayName":"Studio","publicKeyAlgorithm":"X25519",
             "publicKey":"test","authEpoch":1,"createdAt":0,"updatedAt":0,"lastSeenAt":0,"revokedAt":\(revoked ? "1" : "null")}
            """
            return try JSONDecoder().decode(CloudDevice.self, from: Data(json.utf8))
        }
        let connection = PadConnection()
        let first = try device("mac"), second = try device("mac")
        let removed = try device("mac", revoked: true), phone = try device("mobile")
        connection.cloudDevices = [phone, removed]
        #expect(connection.availableCloudMacs.isEmpty)
        connection.cloudDevices += [first, second]
        #expect(connection.availableCloudMacs == [first, second])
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
            phoneScope: phone ? PadPhoneDeviceScope() : nil)
            connection.connected = true
            connection.serverID = "lan-host"
            await connection.restoreCloudConnection()
            #expect(connection.cloudAccountState == .storageUnavailable)
            await connection.retryCloudRestore()
            #expect(reads == 2 && connection.cloudAccountState == .signedOut)
            #expect(connection.connected && connection.serverID == "lan-host")
        }
    }

    private func saved() throws -> CloudCredential {
        CloudCredential(tokens: try JSONDecoder().decode(CloudOAuthTokens.self, from: Data(
            #"{"accessToken":"test-access","refreshToken":"test-refresh","tokenType":"Bearer","expiresAt":-10000000000,"scope":"openid"}"#.utf8)),
            identity: try CloudDeviceIdentity(kind: .mobile, displayName: "Test", privateKey: Data(repeating: 7, count: 32)))
    }

    @Test func mainPadOwnsProfileButAdditionalHostsCannotReplaceIt() throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [LoginProbeProtocol.self]
        let endpoint = try BackendEndpoint(URL(string: "https://cloud.example.test")!)
        let client = try CloudDeviceClient(endpoint: endpoint, accessToken: "test-only", configuration: config)
        defer { AccountProfileStore.shared.disconnect() }
        let parent = PadConnection()
        #expect(parent.phoneScope == nil)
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
            #"{"accessToken":"test-only","refreshToken":"test","tokenType":"Bearer","expiresAt":10000000000,"scope":"openid"}"#.utf8)),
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
            let denied = failure == .httpStatus(401) || failure == .httpStatus(403)
            #expect(connection.cloudAccountState == (denied ? .reauthenticationRequired : .temporarilyUnavailable))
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
                    #"{"accessToken":"new-access","refreshToken":"new-refresh","tokenType":"Bearer","expiresAt":10000000000,"scope":"openid"}"#.utf8))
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
        let url = try await connection.prepareCloudSignIn(session: session)
        #expect(url.path == "/api/auth/oauth2/authorize")
        #expect(!connection.cloudSignInPreparing)
        connection.cancelCloudSignIn()
    }

    @Test func rotatedTokenSurvivesTransientKeychainSaveFailureWithoutAnotherRefresh() async throws {
        let credential = try saved()
        var refreshes = 0, saves = 0
        let updated = try JSONDecoder().decode(CloudOAuthTokens.self, from: Data(
            #"{"accessToken":"new-access","refreshToken":"rotated-refresh","tokenType":"Bearer","expiresAt":10000000000,"scope":"openid"}"#.utf8))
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
            body = #"{"devices":[{"id":"11111111-1111-1111-1111-111111111111","kind":"mac","displayName":"Existing Mac","publicKeyAlgorithm":"X25519","publicKey":"key","authEpoch":1,"createdAt":"2026-10-03T00:00:00Z","updatedAt":"2026-10-03T00:00:00Z","lastSeenAt":"2026-10-03T00:00:00Z","revokedAt":null}]}"#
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
