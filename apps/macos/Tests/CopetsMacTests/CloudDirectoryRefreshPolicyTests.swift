import Foundation
import Testing
import CorptieClientCore
import CorptieClientSecurity
@testable import CorptieConversation
@testable import CorptieMac

struct CloudDirectoryRefreshPolicyTests {
    @Test func authorizationFailuresStopButGatewayFailuresKeepRecoveryAvailable() {
        #expect(!CloudDirectoryRefreshPolicy.requiresReauthentication(ClientConnectionError.httpStatus(401), credentialStage: false))
        #expect(!CloudDirectoryRefreshPolicy.requiresReauthentication(ClientConnectionError.httpStatus(403), credentialStage: false))
        #expect(!CloudDirectoryRefreshPolicy.requiresReauthentication(ClientConnectionError.httpStatus(400), credentialStage: true))
        #expect(CloudDirectoryRefreshPolicy.requiresReauthentication(
            ClientServiceFailure(statusCode: 401, code: "GRANT_REVOKED"), credentialStage: false))
        #expect(CloudDirectoryRefreshPolicy.requiresReauthentication(CloudOAuthRefreshError.invalidGrant, credentialStage: true))
        #expect(!CloudDirectoryRefreshPolicy.requiresReauthentication(ClientConnectionError.httpStatus(400), credentialStage: false))
        #expect(!CloudDirectoryRefreshPolicy.requiresReauthentication(ClientConnectionError.httpStatus(502), credentialStage: true))
        #expect(!CloudDirectoryRefreshPolicy.requiresReauthentication(URLError(.timedOut), credentialStage: false))
    }
    @Test func shortReconnectsReuseRegistrationButIdentityChangesDoNot() {
        var policy = CloudDirectoryRefreshPolicy()
        let id = UUID(), now = Date(timeIntervalSince1970: 1000)
        #expect(policy.requiresRegistration(id))
        policy.reconciled(id, at: now)
        #expect(!policy.requiresRegistration(id))
        #expect(!policy.requiresRefresh(at: now.addingTimeInterval(299)))
        #expect(policy.requiresRefresh(at: now.addingTimeInterval(300)))
        #expect(policy.requiresRefresh(at: now.addingTimeInterval(-1)))
        #expect(policy.requiresRegistration(UUID()))
        policy.invalidate()
        #expect(policy.requiresRegistration(id))
        #expect(policy.requiresRefresh(at: now))
    }
}

@MainActor
struct CloudAccountRecoveryTests {
    private func tokens(expired: Bool) throws -> CloudOAuthTokens {
        let expiry = expired ? 0 : 10_000_000_000
        let json = """
        {"accessToken":"test","refreshToken":"test-refresh","tokenType":"DPoP","expiresAt":\(expiry),"scope":"openid"}
        """
        return try JSONDecoder().decode(CloudOAuthTokens.self, from: Data(json.utf8))
    }

    private func savedLogin(in directory: URL) async throws -> MacAppCredentialStore {
        let vault = MacAppCredentialStore(directory: directory, environmentId: "account-recovery-test")
        let credential = try CloudCredential(tokens: tokens(expired: true),
            identity: .init(kind: .mac, displayName: "Fixture", privateKey: Data(repeating: 7, count: 32)))
        try await vault.save(credential, configuration: CloudRemoteAccessController.configuration(), expectedGeneration: nil)
        return vault
    }

    @Test func gatewayOutagePreservesLoginAndRetryRestoresProfileAndRegistersAutomatically() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let vault = try await savedLogin(in: directory)
        let config = try CloudRemoteAccessController.configuration()
        let saved = try await vault.state(configuration: config)
        let profile = try JSONDecoder().decode(CloudAccountProfile.self, from: Data(#"{"sub":"test-account"}"#.utf8))
        let store = AccountProfileStore { _ in profile }
        let valid = try tokens(expired: false)
        var attempts = 0
        var registrations = 0
        let cloud = CloudRemoteAccessController(vault: vault, profileStore: store, register: { _, _ in
            registrations += 1
            return .registrationRequiresLogin(nil)
        }, renew: { _, _ in
            attempts += 1
            if attempts == 1 { throw ClientConnectionError.httpStatus(502) }
            return valid
        })
        await cloud.restore()
        for _ in 0..<200 where cloud.restoring { try await Task.sleep(for: .milliseconds(5)) }
        #expect(cloud.accountState.recovery == .interrupted)
        #expect(!cloud.signedIn && !cloud.needsLogin && cloud.canRetryRestore)
        #expect(cloud.accountDirectory == .pending && cloud.accountNotice == nil)
        #expect(store.phase == .signedOut && store.profile == nil)
        #expect(try await vault.state(configuration: config).credential == saved.credential)
        await cloud.restore()
        #expect(attempts == 1)
        await cloud.restore(retry: true)
        for _ in 0..<200 where registrations == 0 { try await Task.sleep(for: .milliseconds(5)) }
        await store.refresh()?.value
        #expect(attempts == 2 && cloud.signedIn && registrations == 1 && !cloud.canRetryRestore)
        #expect(cloud.accountState.recovery == nil && store.profile == profile)
        #expect(cloud.currentDeviceID == saved.credential?.identity.id)
    }

    @Test func relayRetryAndManualRetryShareRenewalAndOnlyRejectionRequiresLogin() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let vault = try await savedLogin(in: directory)
        let store = AccountProfileStore { _ in throw ClientConnectionError.invalidResponse }
        var attempts = 0
        var pending: CheckedContinuation<Void, Never>?
        let cloud = CloudRemoteAccessController(vault: vault, profileStore: store, renew: { _, _ in
            attempts += 1
            if attempts == 1 { throw ClientConnectionError.httpStatus(502) }
            if attempts == 2 { await withCheckedContinuation { pending = $0 } }
            throw CloudOAuthRefreshError.invalidGrant
        })
        await cloud.restore()
        #expect(!cloud.signedIn)
        // Allow the real relay backoff to start a second renewal, then join it.
        for _ in 0..<500 where pending == nil { try await Task.sleep(for: .milliseconds(10)) }
        let renewal = try #require(pending)
        #expect(cloud.accountState == .interrupted && cloud.canRetryRestore)
        #expect(cloud.accountDirectory == .pending && cloud.currentDeviceID == nil)
        await cloud.restore(retry: true)
        #expect(cloud.restoring && !cloud.signedIn && !cloud.needsLogin)
        renewal.resume()
        for _ in 0..<500 where !cloud.needsLogin { try await Task.sleep(for: .milliseconds(10)) }
        #expect(cloud.needsLogin && !cloud.signedIn && !cloud.canRetryRestore)
        #expect(cloud.accountState.recovery == nil && attempts == 2)
        #expect(try await vault.state(configuration: CloudRemoteAccessController.configuration()).credential != nil)
    }
}
