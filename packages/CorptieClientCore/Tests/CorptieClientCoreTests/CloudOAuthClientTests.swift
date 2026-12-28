import CryptoKit
import Foundation
import Testing
@testable import CorptieClientCore

@Suite(.serialized)
struct CloudOAuthClientTests {
    @Test func relayAndBusinessIncompatibilityAreIndependent() throws {
        try CloudRelayRouting.check(2)
        #expect(throws: ClientUpdateRequired(target: .cloud, required: 2)) { try CloudRelayRouting.check(1) }
        #expect(throws: ClientUpdateRequired(target: .client, required: 3)) { try CloudRelayRouting.check(3) }
        #expect(throws: ClientConnectionError.invalidResponse) { try CloudRelayRouting.check(0) }
        let body = Data(#"{"code":"UPDATE_REQUIRED","target":"backend","feature":"tasks.edit","required":3}"#.utf8)
        let error = BackendTransport.serviceFailure(body, status: 409)
        #expect(error as? ClientUpdateRequired == .init(target: .backend, feature: "tasks.edit", required: 3))
        for status in [401,403,404,502] {
            #expect(!(BackendTransport.serviceFailure(body, status: status) is ClientUpdateRequired))
        }
        let unknown = try JSONDecoder().decode(CloudDevice.self, from: Data(#"{"id":"11111111-1111-1111-1111-111111111111","kind":"future","deviceIcon":"new","relay":{"host":"approval"},"displayName":"Test","publicKeyAlgorithm":"X25519","publicKey":"fixture","authEpoch":1,"createdAt":0,"updatedAt":0,"lastSeenAt":0}"#.utf8))
        #expect(unknown.isDesktopHost && unknown.requiresHostApproval && unknown.displayIcon == .computer)
    }

    private let endpoint = try! BackendEndpoint(URL(string: "https://cloud.example.test")!)

    @Test func sharedServiceConfigurationCentralizesProductionAndAllowsExplicitDevelopmentEndpoint() throws {
        let production = try CorptieCloudService.nativeOAuth(clientID: "corptie-ios")
        #expect(production.endpoint.baseURL == URL(string: "https://corptie.llmay.cn")!)
        #expect(production.resource == URL(string: "https://corptie.llmay.cn/v1")!)
        #expect(production.scopes.contains("connections:write"))

        let development = try CorptieCloudService.nativeOAuth(
            clientID: "corptie-ios", developmentBaseURL: "http://127.0.0.1:4310"
        )
        #expect(development.endpoint.isLoopback)
        #expect(development.resource == URL(string: "http://127.0.0.1:4310/v1")!)
    }

    @Test func authorizationUsesPKCEAndRejectsRedirectOrStateSubstitution() throws {
        let configuration = try config()
        let verifier = String(repeating: "A", count: 43)
        let state = String(repeating: "s", count: 43)
        let authorization = try CloudOAuthAuthorization(configuration: configuration, verifier: verifier, state: state)
        let query = try #require(URLComponents(url: authorization.url, resolvingAgainstBaseURL: false)?.queryItems)
        let values = Dictionary(uniqueKeysWithValues: query.map { ($0.name, $0.value ?? "") })
        #expect(values["client_id"] == "corptie-mobile")
        #expect(values["code_challenge_method"] == "S256")
        #expect(values["code_challenge"] == "DwBzhbb51LfusnSGBa_hqYSgo7-j8BTQnip4TOnlzRo")
        #expect(values["scope"] == "devices:read offline_access openid")
        #expect(values["resource"] == "https://cloud.example.test/v1")

        let callback = URL(string: "corptie://oauth/callback?code=one-time&state=\(state)")!
        #expect(try authorization.code(from: callback, configuration: configuration) == "one-time")
        #expect(throws: CloudOAuthError.stateMismatch) {
            try authorization.code(from: URL(string: "corptie://oauth/callback?code=x&state=wrong")!, configuration: configuration)
        }
        #expect(throws: CloudOAuthError.invalidCallback) {
            try authorization.code(from: URL(string: "corptie://evil/callback?code=x&state=\(state)")!, configuration: configuration)
        }
    }

    @Test func nativeLoginUsesOnlyTheConfiguredOriginAndExchangesTheBoundCode() async throws {
        let client = try emailClient(.success)
        let tokens = try await client.signIn(email: "native@example.test", password: "test + secret")
        #expect(tokens.refreshToken == "fixture-refresh")
        #expect(EmailStub.requests == ["/api/auth/oauth2/authorize", "/api/auth/sign-in/email", "/api/auth/oauth2/token"])
        #expect(EmailStub.fields["email"] == "native@example.test")
        #expect(EmailStub.fields["password"] == "test + secret")
        #expect(EmailStub.fields["oauth_query"] == EmailStub.query)
        #expect(!EmailStub.verifier.isEmpty)
        let expected = try CloudOAuthAuthorization(configuration: config(), verifier: EmailStub.verifier, state: EmailStub.state)
        #expect(EmailStub.query.hasPrefix(expected.url.query!.replacingOccurrences(of: "%20", with: "+")))
    }

    @Test func nativeLoginRejectsSubstitutedOriginOrParametersBeforeSendingCredentials() async throws {
        for scenario in [EmailStub.Scenario.wrongHost, .duplicateState, .replacedChallenge, .unsigned] {
            let client = try emailClient(scenario)
            await #expect(throws: CloudOAuthError.invalidCallback) {
                try await client.signIn(email: "native@example.test", password: "fixture")
            }
            #expect(EmailStub.requests == ["/api/auth/oauth2/authorize"])
        }
    }

    @Test func invalidCallbackAndEmailFailuresNeverReachTokenExchange() async throws {
        let client = try emailClient(.wrongState)
        await #expect(throws: CloudOAuthError.stateMismatch) {
            try await client.signIn(email: "native@example.test", password: "fixture")
        }
        #expect(EmailStub.requests.count == 2)
        for (scenario, expected) in [(EmailStub.Scenario.unverified, CloudEmailError.unverified),
                                     (.incorrect, .invalidCredentials), (.limited, .rateLimited)] {
            let rejected = try emailClient(scenario)
            await #expect(throws: expected) {
                try await rejected.signIn(email: "native@example.test", password: "fixture")
            }
            #expect(EmailStub.requests.count == 2)
        }
    }

    @Test func registrationVerificationAndRecoveryUseSeparatePayloads() async throws {
        let client = try emailClient(.success)
        try await client.createAccount(name: "Test", email: "native@example.test", password: "fixture123")
        #expect(EmailStub.fields["callbackURL"] == "https://cloud.example.test/auth/verified")
        try await client.resendVerification(email: "native@example.test")
        #expect(EmailStub.fields == ["email": "native@example.test", "callbackURL": "https://cloud.example.test/auth/verified"])
        try await client.requestPasswordReset(email: "native@example.test")
        #expect(EmailStub.fields == ["email": "native@example.test", "redirectTo": "https://cloud.example.test/auth/reset-password"])
        #expect(EmailStub.requests == ["/api/auth/sign-up/email", "/api/auth/send-verification-email", "/api/auth/request-password-reset"])
    }

    private func emailClient(_ scenario: EmailStub.Scenario) throws -> CloudOAuthTokenClient {
        EmailStub.scenario = scenario
        EmailStub.requests = []
        EmailStub.verifier = ""
        let settings = URLSessionConfiguration.ephemeral
        settings.protocolClasses = [EmailStub.self]
        return CloudOAuthTokenClient(configuration: try config(), session: URLSession(configuration: settings))
    }

    @Test func relayProofUsesHTTPSWithoutQueryAndBindsTheAccessToken() throws {
        var request = URLRequest(url: URL(string: "wss://cloud.example.test/v1/relay?role=client&deviceId=fixture")!)
        try CloudDPoP.authorize(&request, accessToken: "test-access")
        #expect(request.value(forHTTPHeaderField: "Authorization") == "DPoP test-access")
        let proof = try #require(request.value(forHTTPHeaderField: "DPoP"))
        let fields = proof.components(separatedBy: ".")
        try #require(fields.count == 3)
        func decode(_ value: String) throws -> Data {
            let standard = value.replacingOccurrences(of: "_", with: "/").replacingOccurrences(of: "-", with: "+")
            return try #require(Data(base64Encoded: standard + String(repeating: "=", count: (4 - value.count % 4) % 4)))
        }
        struct Header: Decodable { let alg: String; let typ: String; let jwk: [String:String] }
        struct Claims: Decodable { let htu: String; let htm: String; let ath: String }
        let header = try JSONDecoder().decode(Header.self, from: decode(fields[0]))
        let claims = try JSONDecoder().decode(Claims.self, from: decode(fields[1]))
        #expect(header.alg == "ES256" && header.typ == "dpop+jwt")
        #expect(header.jwk["d"] == nil)
        #expect(claims.htm == "GET" && claims.htu == "https://cloud.example.test/v1/relay")
        #expect(try decode(claims.ath) == Data(SHA256.hash(data: Data("test-access".utf8))))
        let point = try Data([4]) + decode(#require(header.jwk["x"])) + decode(#require(header.jwk["y"]))
        let key = try P256.Signing.PublicKey(x963Representation: point)
        let signature = try P256.Signing.ECDSASignature(rawRepresentation: decode(fields[2]))
        #expect(key.isValidSignature(signature, for: Data(fields.prefix(2).joined(separator: ".").utf8)))
    }

    @Test func onlyExpiredAccessReadsAreRepeatedOnce() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [ExpiredAccessStub.self]
        let client = try CloudDeviceClient(endpoint: endpoint, accessToken: "old", configuration: config) { "fresh" }
        ExpiredAccessStub.attempts = []
        _ = try await client.list()
        #expect(ExpiredAccessStub.attempts == ["GET DPoP old", "GET DPoP fresh"])
        ExpiredAccessStub.attempts = []
        await #expect(throws: ClientServiceFailure.self) { try await client.revokeCurrent() }
        #expect(ExpiredAccessStub.attempts == ["DELETE DPoP old"])
    }

    @Test func onlyAnExplicitlyUnsupportedDeviceUpgradeIdentifiesAnOldCloud() async throws {
        let settings = URLSessionConfiguration.ephemeral
        settings.protocolClasses = [OAuthStubProtocol.self]
        let session = URLSession(configuration: settings)
        defer { session.invalidateAndCancel(); OAuthStubProtocol.status = 200 }
        let client = CloudOAuthTokenClient(configuration: try config(), session: session)
        let old = CloudOAuthTokens(accessToken: "old", refreshToken: "previous", tokenType: "Bearer",
                                   expiresAt: Date(), scope: "offline_access")
        OAuthStubProtocol.status = 400
        OAuthStubProtocol.response = #"{"error":"unsupported_grant_type"}"#
        await #expect(throws: ClientUpdateRequired(target: .cloud)) {
            try await client.refresh(old, deviceID: UUID()) { _, _ in Data() }
        }
        OAuthStubProtocol.response = #"{"error":"invalid_dpop_proof"}"#
        await #expect(throws: ClientConnectionError.httpStatus(400)) {
            try await client.refresh(old, deviceID: UUID()) { _, _ in Data() }
        }
    }

    @Test func tokenExchangeIsFormEncodedAndRefreshPreservesBoundToken() async throws {
        OAuthStubProtocol.status = 200
        let sessionConfiguration = URLSessionConfiguration.ephemeral
        sessionConfiguration.protocolClasses = [OAuthStubProtocol.self]
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let client = CloudOAuthTokenClient(
            configuration: try config(),
            session: URLSession(configuration: sessionConfiguration),
            now: { now }
        )
        OAuthStubProtocol.response = #"{"access_token":"obsolete","token_type":"Bearer","expires_in":600}"#
        await #expect(throws: ClientUpdateRequired(target: .cloud)) {
            try await client.exchange(code: "auth-code", verifier: String(repeating: "A", count: 43))
        }
        OAuthStubProtocol.response = #"{"access_token":"access-one","refresh_token":"refresh-one","token_type":"DPoP","expires_in":600,"scope":"openid offline_access"}"#
        let exchanged = try await client.exchange(code: "auth-code", verifier: String(repeating: "A", count: 43))
        #expect(exchanged.accessToken == "access-one")
        #expect(exchanged.refreshToken == "refresh-one")
        #expect(exchanged.expiresAt == now.addingTimeInterval(600))
        #expect(OAuthStubProtocol.fields["grant_type"] == "authorization_code")
        #expect(OAuthStubProtocol.fields["code_verifier"] == String(repeating: "A", count: 43))
        #expect(OAuthStubProtocol.authorization == nil)

        OAuthStubProtocol.response = #"{"access_token":"access-two","token_type":"DPoP","expires_in":300}"#
        let refreshed = try await client.refresh(exchanged)
        #expect(refreshed.accessToken == "access-two")
        #expect(refreshed.refreshToken == "refresh-one")
        #expect(OAuthStubProtocol.fields["grant_type"] == "refresh_token")
        #expect(OAuthStubProtocol.fields["refresh_token"] == "refresh-one")
    }

    @Test func refreshAdoptsServerLifetimeAndKeepsTheFiveMinuteMargin() async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [OAuthStubProtocol.self]
        let session = URLSession(configuration: configuration)
        defer { session.invalidateAndCancel() }
        let issued = Date()
        let client = CloudOAuthTokenClient(configuration: try config(), session: session, now: { issued })
        OAuthStubProtocol.status = 200
        OAuthStubProtocol.response = #"{"access_token":"next","token_type":"DPoP","expires_in":3600}"#
        let old = CloudOAuthTokens(accessToken: "old", refreshToken: "previous", tokenType: "DPoP",
                                   expiresAt: issued.addingTimeInterval(295), scope: "offline_access")
        #expect(old.isNearExpiry)
        let renewed = try await client.refresh(old)
        #expect(renewed.expiresAt == issued.addingTimeInterval(3600))
        #expect(renewed.refreshToken == "previous")
        #expect(!renewed.isNearExpiry)
    }

    @Test func lostRefreshResponseReusesSecretOnlyOnNextDemand() async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [OAuthStubProtocol.self]
        let session = URLSession(configuration: configuration)
        let client = CloudOAuthTokenClient(configuration: try config(), session: session)
        let old = CloudOAuthTokens(accessToken: "old", refreshToken: "previous", tokenType: "DPoP",
                                   expiresAt: .distantPast, scope: "offline_access")
        defer {
            session.invalidateAndCancel()
            OAuthStubProtocol.failures = []
            OAuthStubProtocol.attempts = []
        }
        OAuthStubProtocol.status = 200
        OAuthStubProtocol.response = #"{"access_token":"next","token_type":"DPoP","expires_in":3600}"#
        OAuthStubProtocol.attempts = []
        OAuthStubProtocol.failures = [.networkConnectionLost]
        await #expect(throws: URLError.self) { try await client.refresh(old) }
        #expect(OAuthStubProtocol.attempts.count == 1)
        let proof = OAuthStubProtocol.lastProof
        let renewed = try await client.refresh(old)
        #expect(renewed.refreshToken == "previous")
        #expect(OAuthStubProtocol.attempts.count == 2)
        #expect(OAuthStubProtocol.attempts.first == OAuthStubProtocol.attempts.last)
        #expect(proof != nil && proof != OAuthStubProtocol.lastProof)
        #expect(OAuthStubProtocol.fields["refresh_token"] == "previous")

        OAuthStubProtocol.attempts = []
        OAuthStubProtocol.failures = [.timedOut]
        await #expect(throws: URLError.self) { try await client.refresh(old) }
        #expect(OAuthStubProtocol.attempts.count == 1)

        OAuthStubProtocol.attempts = []
        OAuthStubProtocol.failures = [.networkConnectionLost]
        await #expect(throws: URLError.self) { try await client.exchange(code: "test", verifier: "test") }
        #expect(OAuthStubProtocol.attempts.count == 1)

        OAuthStubProtocol.attempts = []
        OAuthStubProtocol.failures = [.cancelled]
        await #expect(throws: URLError.self) { try await client.refresh(old) }
        #expect(OAuthStubProtocol.attempts.count == 1)
    }

    @Test func refreshOnlyExplicitInvalidGrantInvalidatesCredentials() async throws {
        let settings = URLSessionConfiguration.ephemeral
        settings.protocolClasses = [OAuthStubProtocol.self]
        let client = CloudOAuthTokenClient(configuration: try config(), session: URLSession(configuration: settings))
        let tokens = CloudOAuthTokens(accessToken: "test-access", refreshToken: "test-refresh", tokenType: "DPoP", expiresAt: .distantPast, scope: "openid")
        defer { OAuthStubProtocol.status = 200 }
        for (status, body) in [(400, #"{"error":"invalid_request"}"#), (400, #"{"error":"invalid_grant"}"#), (400, #"{"error":"invalid_dpop_proof"}"#), (502, #"{"error":"invalid_grant"}"#), (400, "bad gateway")] {
            OAuthStubProtocol.status = status
            OAuthStubProtocol.response = body
            await #expect(throws: ClientConnectionError.httpStatus(status)) { try await client.refresh(tokens) }
        }
        OAuthStubProtocol.status = 400
        OAuthStubProtocol.response = #"{"error":"invalid_grant","reason":"GRANT_EXPIRED","error_description":"must not be logged"}"#
        await #expect(throws: CloudOAuthRefreshError.invalidGrant) { try await client.refresh(tokens) }
        // Authorization-code exchange is a different lifecycle: never invalidate a saved account.
        await #expect(throws: ClientConnectionError.httpStatus(400)) { try await client.exchange(code: "test", verifier: "test") }
    }

    @Test func cloudDeviceDirectoryUsesDPoPAndDecodesFractionalDates() async throws {
        let sessionConfiguration = URLSessionConfiguration.ephemeral
        sessionConfiguration.protocolClasses = [DeviceStubProtocol.self]
        let client = try CloudDeviceClient(endpoint: endpoint, accessToken: "cloud-access", configuration: sessionConfiguration)
        DeviceStubProtocol.method = "GET"
        DeviceStubProtocol.response = #"{"devices":[{"id":"11111111-1111-1111-1111-111111111111","kind":"mac","relay":{"host":"account","client":["approval"]},"displayName":"Studio","publicKeyAlgorithm":"X25519","publicKey":"key","authEpoch":1,"createdAt":"2026-10-03T00:00:00.000Z","updatedAt":"2026-10-03T00:00:00.000Z","lastSeenAt":"2026-10-03T00:00:00.000Z","revokedAt":null}]}"#
        let devices = try await client.list()
        #expect(devices.first?.displayName == "Studio")
        #expect(DeviceStubProtocol.authorization == "DPoP cloud-access")

        DeviceStubProtocol.method = "POST"
        DeviceStubProtocol.response = #"{"device":{"id":"11111111-1111-1111-1111-111111111111","kind":"mac","relay":{"host":"account","client":["approval"]},"displayName":"Studio","publicKeyAlgorithm":"X25519","publicKey":"key","authEpoch":1,"createdAt":"2026-10-03T00:00:00.000Z","updatedAt":"2026-10-03T00:00:00.000Z","lastSeenAt":"2026-10-03T00:00:00.000Z","revokedAt":null}}"#
        let key = Data(repeating: 7, count: 32).base64EncodedString()
        let registered = try await client.register(.init(
            id: UUID(uuidString: "11111111-1111-1111-1111-111111111111")!, kind: .mac, displayName: "Studio", publicKey: key
        ))
        #expect(registered.kind == .mac)
        DeviceStubProtocol.response = DeviceStubProtocol.response.replacingOccurrences(
            of: #""relay":{"host":"account","client":["approval"]},"#, with: "")
        await #expect(throws: ClientUpdateRequired(target: .cloud)) {
            try await client.registerAndList(.init(id: registered.id, kind: .mac, displayName: "Studio", publicKey: key))
        }
        #expect(DeviceStubProtocol.body?.contains("X25519") == true)

        DeviceStubProtocol.method = "DELETE"
        let explicitlyRevoked = try await client.revoke(registered.id)
        #expect(explicitlyRevoked.id == registered.id)
        #expect(DeviceStubProtocol.path == "/v1/devices/11111111-1111-1111-1111-111111111111")

        let revoked = try await client.revokeCurrent()
        #expect(revoked.id == registered.id)
        #expect(DeviceStubProtocol.path == "/v1/devices/current")
    }

    @Test func boundSessionReadsDirectoryWithoutAuthorizingTheRelayOrRetryingTheWrite() async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [RegistrationStub.self]
        let client = try CloudDeviceClient(endpoint: endpoint, accessToken: "test-only", configuration: configuration)
        let device = CloudDeviceRegistration(id: UUID(), kind: .mac, displayName: "Test Mac", publicKey: "test")
        for (status, code) in [(403, "DEVICE_SESSION_BOUND"), (409, "DEVICE_CONFLICT")] {
            RegistrationStub.post = (status, code)
            RegistrationStub.requests = []
            RegistrationStub.readable = true
            guard case .registrationRequiresLogin(let devices) = try await client.registerAndList(device) else {
                Issue.record("A conflicting registration must not start a relay")
                return
            }
            #expect(devices?.first?.displayName == "Existing")
            #expect(RegistrationStub.requests == ["POST", "GET"])
        }
        RegistrationStub.readable = false
        guard case .registrationRequiresLogin(nil) = try await client.registerAndList(device) else {
            Issue.record("Read failure must not cause a registration retry")
            return
        }
        for (status, code) in [(403, "AUTHORIZATION_DENIED"), (409, "OTHER"), (503, "UNAVAILABLE")] {
            RegistrationStub.post = (status, code)
            RegistrationStub.requests = []
            await #expect(throws: ClientServiceFailure(statusCode: status, code: code)) {
                try await client.registerAndList(device)
            }
            #expect(RegistrationStub.requests == ["POST"])
        }
    }

    @Test func userInfoUsesTheExistingCloudAuthorizationAndRequiresASubject() async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [DeviceStubProtocol.self]
        let client = try CloudDeviceClient(endpoint: endpoint, accessToken: "authorized", configuration: configuration)
        let refreshed = try CloudDeviceClient(endpoint: endpoint, accessToken: "renewed", configuration: configuration)
        #expect(client.sharesAuthorization(with: client))
        #expect(!client.sharesAuthorization(with: refreshed))
        DeviceStubProtocol.method = "GET"
        DeviceStubProtocol.response = #"{"sub":"user-a","name":"陈","created_at":"2026-01-01T02:03:04.000Z","email":"a@example.test","email_verified":true,"picture":"https://images.example.test/a.jpg"}"#
        let profile = try await client.accountProfile()
        #expect(DeviceStubProtocol.path == "/v1/account")
        #expect(DeviceStubProtocol.authorization == "DPoP authorized")
        #expect(DeviceStubProtocol.body == nil)
        #expect(profile.id == "user-a")
        #expect(profile.name == "陈")
        #expect(profile.createdAt == "2026-01-01T02:03:04.000Z")
        #expect(profile.email == "a@example.test")
        #expect(profile.emailVerified == true)
        #expect(CloudAccountProfile.pictureURL(profile.picture)?.host == "images.example.test")

        DeviceStubProtocol.response = #"{"sub":"user-b"}"#
        let limited = try await refreshed.accountProfile()
        #expect(limited.name == nil && limited.email == nil)
        #expect(DeviceStubProtocol.authorization == "DPoP renewed")
        DeviceStubProtocol.response = #"{"sub":"  "}"#
        await #expect(throws: ClientConnectionError.invalidResponse) { try await client.accountProfile() }
        DeviceStubProtocol.response = #"{"name":"No subject"}"#
        await #expect(throws: DecodingError.self) { try await client.accountProfile() }
    }

    @Test func savingUsesAppAuthorizationAndDistinguishesUnchangedUpdatedAndRemovedAvatars() async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [DeviceStubProtocol.self]
        let client = try CloudDeviceClient(endpoint: endpoint, accessToken: "current", configuration: configuration)
        DeviceStubProtocol.method = "POST"
        DeviceStubProtocol.response = #"{"sub":"a","name":"Grace","picture":"https://example.test/old.jpg"}"#
        _ = try await client.updateAccountProfile(subject: "a", name: "Grace",
            picture: "https://example.test/old.jpg", changesPicture: false)
        #expect(DeviceStubProtocol.path == "/v1/account" && DeviceStubProtocol.authorization == "DPoP current")
        func posted() throws -> [String: String?] {
            let body = try #require(DeviceStubProtocol.body)
            return try JSONDecoder().decode([String: String?].self, from: Data(body.utf8))
        }
        #expect(try posted() == ["subject": "a", "name": "Grace"])
        let jpeg = CloudAccountProfile.jpegPrefix + "/9j/2Q=="
        DeviceStubProtocol.response = #"{"sub":"a","name":"Grace","picture":"data:image/jpeg;base64,/9j/2Q=="}"#
        let receipt = try await client.updateAccountProfile(subject: "a", name: "Grace", picture: jpeg, changesPicture: true)
        #expect(receipt.picture == jpeg)
        #expect(try posted() == ["subject": "a", "name": "Grace", "picture": jpeg])
        DeviceStubProtocol.response = #"{"sub":"a","name":"Grace","picture":null}"#
        _ = try await client.updateAccountProfile(subject: "a", name: "Grace", picture: nil, changesPicture: true)
        #expect(try posted() == ["subject": "a", "name": "Grace", "picture": nil])
        await #expect(throws: ClientConnectionError.invalidResponse) {
            try await client.updateAccountProfile(subject: "b", name: "Grace", picture: nil, changesPicture: false)
        }
        DeviceStubProtocol.profileStatus = 404
        defer { DeviceStubProtocol.profileStatus = 200 }
        await #expect(throws: ClientConnectionError.httpStatus(404)) {
            try await client.updateAccountProfile(subject: "a", name: "Grace", picture: nil, changesPicture: false)
        }
        #expect(DeviceStubProtocol.path == "/v1/account")
    }

    @Test func profileNeverFallsBackToWebSessionOrUserInfo() async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [DeviceStubProtocol.self]
        let client = try CloudDeviceClient(endpoint: endpoint, accessToken: "active", configuration: configuration)
        DeviceStubProtocol.method = "GET"
        DeviceStubProtocol.response = #"{"sub":"current"}"#
        defer { DeviceStubProtocol.profileStatus = 200 }
        for status in [401, 403, 404, 503] {
            DeviceStubProtocol.profileStatus = status
            await #expect(throws: ClientConnectionError.httpStatus(status)) { try await client.accountProfile() }
            #expect(DeviceStubProtocol.path == "/v1/account")
        }
        #expect(CloudAccountProfile.jpegData("data:image/png;base64,/9j/2Q==") == nil)
        #expect(CloudAccountProfile.jpegData(CloudAccountProfile.jpegPrefix + "/9j/2Q==") == Data([255,216,255,217]))
    }

    private func config() throws -> CloudOAuthConfiguration {
        try CloudOAuthConfiguration(
            endpoint: endpoint,
            clientID: "corptie-mobile",
            redirectURI: URL(string: "corptie://oauth/callback")!,
            scopes: ["openid", "offline_access", "devices:read"],
            resource: URL(string: "https://cloud.example.test/v1")!
        )
    }
}

private final class EmailStub: URLProtocol, @unchecked Sendable {
    enum Scenario { case success, wrongHost, duplicateState, replacedChallenge, unsigned, wrongState, unverified, incorrect, limited }
    nonisolated(unsafe) static var scenario = Scenario.success
    nonisolated(unsafe) static var requests: [String] = []
    nonisolated(unsafe) static var fields: [String: String] = [:]
    nonisolated(unsafe) static var query = ""
    nonisolated(unsafe) static var state = ""
    nonisolated(unsafe) static var verifier = ""
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        let url = request.url!
        #expect(url.host == "cloud.example.test")
        #expect(request.value(forHTTPHeaderField: "Cookie") == nil)
        #expect(request.value(forHTTPHeaderField: "Authorization") == nil)
        Self.requests.append(url.path)
        var status = 200
        var body = ""
        if url.path == "/api/auth/oauth2/authorize" {
            #expect(request.httpMethod == "GET")
            #expect(request.value(forHTTPHeaderField: "Accept") == "application/json")
            #expect(!request.httpShouldHandleCookies)
            Self.state = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?
                .first(where: { $0.name == "state" })?.value ?? ""
            Self.query = url.query!.replacingOccurrences(of: "%20", with: "+")
            Self.query += "&ba_param=client_id&ba_param=code_challenge&ba_param=state"
            if Self.scenario != .unsigned { Self.query += "&sig=test%2Bsignature" }
            if Self.scenario == .duplicateState { Self.query += "&state=duplicate" }
            if Self.scenario == .replacedChallenge {
                Self.query = Self.query.replacingOccurrences(of: "code_challenge=", with: "code_challenge=changed")
            }
            let prefix = Self.scenario == .wrongHost ? "https://foreign.example.test" : ""
            body = #"{"url":"\#(prefix)/auth/sign-in?\#(Self.query)"}"#
        } else if url.path == "/api/auth/oauth2/token" {
            let form = URLComponents(string: "?" + String(decoding: requestBody(request) ?? Data(), as: UTF8.self))
            Self.verifier = form?.queryItems?.first { $0.name == "code_verifier" }?.value ?? ""
            #expect(form?.queryItems?.first { $0.name == "code" }?.value == "fixture-code")
            body = #"{"access_token":"fixture","refresh_token":"fixture-refresh","token_type":"DPoP","expires_in":600}"#
        } else {
            #expect(request.httpMethod == "POST")
            #expect(!request.httpShouldHandleCookies)
            #expect(request.value(forHTTPHeaderField: "Origin") == "https://cloud.example.test")
            Self.fields = (try? JSONDecoder().decode([String: String].self, from: requestBody(request) ?? Data())) ?? [:]
            switch Self.scenario {
            case .unverified: status = 403; body = #"{"code":"EMAIL_NOT_VERIFIED"}"#
            case .incorrect: status = 401; body = #"{"code":"INVALID_EMAIL_OR_PASSWORD"}"#
            case .limited: status = 429
            default:
                let state = Self.scenario == .wrongState ? "invalid" : Self.state
                body = #"{"url":"corptie://oauth/callback?code=fixture-code&state=\#(state)","user":{"id":"test"},"status":true}"#
            }
        }
        let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}

private final class OAuthStubProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var failures: [URLError.Code] = []
    nonisolated(unsafe) static var lastProof: String?
    nonisolated(unsafe) static var attempts: [[String: String]] = []
    nonisolated(unsafe) static var status = 200
    nonisolated(unsafe) static var response = ""
    nonisolated(unsafe) static var fields: [String: String] = [:]
    nonisolated(unsafe) static var authorization: String?
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        Self.authorization = request.value(forHTTPHeaderField: "Authorization")
        Self.fields = requestBody(request).flatMap { data in
            URLComponents(string: "?" + String(decoding: data, as: UTF8.self))?.queryItems
        }.map { Dictionary(uniqueKeysWithValues: $0.map { ($0.name, $0.value ?? "") }) } ?? [:]
        Self.lastProof = request.value(forHTTPHeaderField: "DPoP")
        #expect(Self.lastProof?.split(separator: ".").count == 3)
        Self.attempts.append(Self.fields)
        if !Self.failures.isEmpty {
            client?.urlProtocol(self, didFailWithError: URLError(Self.failures.removeFirst()))
            return
        }
        let response = HTTPURLResponse(url: request.url!, statusCode: Self.status, httpVersion: "HTTP/1.1", headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(Self.response.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

private final class RegistrationStub: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var post = (403, "DEVICE_SESSION_BOUND")
    nonisolated(unsafe) static var readable = true
    nonisolated(unsafe) static var requests: [String] = []
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        #expect(request.url?.path == "/v1/devices")
        #expect(request.value(forHTTPHeaderField: "Authorization") == "DPoP test-only")
        Self.requests.append(request.httpMethod ?? "")
        let read = request.httpMethod == "GET"
        let status = read ? (Self.readable ? 200 : 503) : Self.post.0
        let body = status == 200
            ? #"{"devices":[{"id":"11111111-1111-1111-1111-111111111111","kind":"mac","relay":{"host":"account","client":["approval"]},"displayName":"Existing","publicKeyAlgorithm":"X25519","publicKey":"key","authEpoch":1,"createdAt":"2026-10-03T00:00:00.000Z","updatedAt":"2026-10-03T00:00:00.000Z","lastSeenAt":"2026-10-03T00:00:00.000Z","revokedAt":null}]}"#
            : #"{"code":"\#(Self.post.1)"}"#
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: status,
            httpVersion: "HTTP/1.1", headerFields: nil)!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

private final class DeviceStubProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var profileStatus = 200
    nonisolated(unsafe) static var method = "GET"
    nonisolated(unsafe) static var response = ""
    nonisolated(unsafe) static var authorization: String?
    nonisolated(unsafe) static var body: String?
    nonisolated(unsafe) static var path: String?
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        #expect(request.httpMethod == Self.method)
        Self.authorization = request.value(forHTTPHeaderField: "Authorization")
        Self.body = requestBody(request).map { String(decoding: $0, as: UTF8.self) }
        Self.path = request.url?.path
        let status = Self.path == "/v1/account" ? Self.profileStatus : 200
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(Self.response.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

private func requestBody(_ request: URLRequest) -> Data? {
    if let body = request.httpBody { return body }
    guard let stream = request.httpBodyStream else { return nil }
    stream.open()
    defer { stream.close() }
    var body = Data()
    var buffer = [UInt8](repeating: 0, count: 4_096)
    while stream.hasBytesAvailable {
        let count = stream.read(&buffer, maxLength: buffer.count)
        if count <= 0 { break }
        body.append(buffer, count: count)
    }
    return body
}

private final class ExpiredAccessStub: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var attempts: [String] = []
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let auth = request.value(forHTTPHeaderField: "Authorization") ?? ""
        Self.attempts.append((request.httpMethod ?? "") + " " + auth)
        let ok = auth == "DPoP fresh"
        let body = ok ? #"{"devices":[]}"# : #"{"code":"ACCESS_EXPIRED"}"#
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: ok ? 200 : 401,
            httpVersion: "HTTP/1.1", headerFields: nil)!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}
