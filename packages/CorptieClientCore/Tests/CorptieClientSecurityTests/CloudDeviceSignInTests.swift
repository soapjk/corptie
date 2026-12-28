import CorptieClientCore
import CorptieClientSecurity
import Foundation
import Testing

struct CloudDeviceSignInTests {
    @Test func aFailedDirectoryReadCannotCreateAnotherIdentity() async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [OfflineDirectory.self]
        let client = try CloudDeviceClient(endpoint: BackendEndpoint(URL(string: "https://cloud.example.test")!),
                                           accessToken: "test", configuration: configuration)
        let initial = try await CloudDeviceIdentity.forSignIn(kind: .mac, displayName: "Mac mini", previous: nil, client: client)
        await #expect(throws: (any Error).self) {
            try await CloudDeviceIdentity.forSignIn(kind: .mac, displayName: "Mac mini", previous: initial, client: client)
        }
    }

    #if os(macOS)
    private static let cloud = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        .appendingPathComponent("../../../../services/cloud").standardizedFileURL

    // Install the locked dependencies in services/cloud to exercise both ends
    // of the protocol with the same fixture, without a real account or vault.
    @Test(.enabled(if: FileManager.default.fileExists(atPath: CloudDeviceSignInTests.cloud.appendingPathComponent("node_modules/tsx").path)))
    func repeatedSignInPreservesOneRegistrationAndClosesOnlyTheSupersededRelay() async throws {
        let process = Process(), pipe = Pipe()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        process.currentDirectoryURL = Self.cloud
        process.arguments = ["node", "--import", "tsx", "tests/deviceRenewalFixture.ts"]
        process.standardOutput = pipe
        try process.run()
        defer { if process.isRunning { process.terminate() }; process.waitUntilExit() }
        struct Fixture: Decodable { let port: Int }
        let fixture = try JSONDecoder().decode(Fixture.self, from: pipe.fileHandleForReading.availableData)
        let endpoint = try BackendEndpoint(URL(string: "http://127.0.0.1:\(fixture.port)")!)
        // A real PKCE exchange and signed Swift request must interoperate with
        // Cloud, including a lost renewal reply and sign-out without sharing.
        let config = try CorptieCloudService.nativeOAuth(clientID: "corptie-ios",
            developmentBaseURL: endpoint.baseURL.absoluteString)
        let oauth = CloudOAuthTokenClient(configuration: config)
        let login = try await oauth.signIn(email: "apple@example.test", password: "fixture-only-password")
        #expect(login.tokenType == "DPoP")
        _ = try await oauth.refresh(login)
        let renewed = try await oauth.refresh(login)
        #expect(renewed.accessToken != login.accessToken && renewed.refreshToken == login.refreshToken)
        let cloud = try CloudDeviceClient(endpoint: endpoint, accessToken: renewed.accessToken)
        let profile = try await cloud.accountProfile()
        #expect(profile.email == "apple@example.test")
        try await cloud.signOut()
        await #expect(throws: CloudOAuthRefreshError.invalidGrant) { try await oauth.refresh(login) }

        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let mac = try CorptieCloudService.nativeOAuth(clientID: "corptie-macos",
            developmentBaseURL: endpoint.baseURL.absoluteString,
            proofStore: MacAppCredentialStore(directory: directory, environmentId: "test"))
        let signed = try await CloudOAuthTokenClient(configuration: mac)
            .signIn(email: "apple@example.test", password: "fixture-only-password")
        let reopened = try CorptieCloudService.nativeOAuth(clientID: "corptie-macos",
            developmentBaseURL: endpoint.baseURL.absoluteString,
            proofStore: MacAppCredentialStore(directory: directory, environmentId: "test"))
        let saved = try await CloudOAuthTokenClient(configuration: reopened).refresh(signed)
        let macCloud = try CloudDeviceClient(endpoint: reopened.endpoint, accessToken: saved.accessToken)
        #expect(try await macCloud.accountProfile().id == profile.id)
        try await macCloud.signOut()
        let other = try CloudDeviceClient(endpoint: endpoint, accessToken: "test-other")
        for kind in [CloudDevice.Kind.mac, .mobile] {
            let name = kind == .mac ? "Mac mini" : "Phone"
            let token = "test-\(kind.rawValue)"
            let old = try CloudDeviceClient(endpoint: endpoint, accessToken: token)
            let new = try CloudDeviceClient(endpoint: endpoint, accessToken: token + "-new")
            let initial = try await CloudDeviceIdentity.forSignIn(kind: kind, displayName: name, previous: nil, client: old)
            let key = try CloudRelayDeviceKey(rawRepresentation: initial.privateKey)
            let registration = CloudDeviceRegistration(id: initial.id, kind: kind, displayName: name, publicKey: key.publicKeyBase64)
            let first = try await old.register(registration)
            let same = try await CloudDeviceIdentity.forSignIn(kind: kind, displayName: name, previous: initial, client: old)
            #expect(same == initial)
            let switched = try await CloudDeviceIdentity.forSignIn(kind: kind, displayName: name, previous: initial, client: other)
            #expect(switched.id != initial.id && switched.privateKey != initial.privateKey)
            let wrong = try CloudDeviceIdentity(id: initial.id, kind: kind, displayName: name,
                                                privateKey: CloudRelayDeviceKey().privateKeyData)
            await #expect(throws: CredentialVaultError.self) {
                try await CloudDeviceIdentity.forSignIn(kind: kind, displayName: name, previous: wrong, client: new)
            }

            var request = URLRequest(url: URL(string: "ws://127.0.0.1:\(fixture.port)/v1/relay?role=client&deviceId=\(first.id)")!)
            try CloudDPoP.authorize(&request, accessToken: token)
            let socket = URLSession.shared.webSocketTask(with: request)
            socket.resume()
            defer { socket.cancel() }
            guard case .string(let ready) = try await socket.receive(), ready.contains("ready") else {
                Issue.record("Original session did not establish a relay")
                return
            }

            let next = try await CloudDeviceIdentity.forSignIn(kind: kind, displayName: name + " 2", previous: switched, remembered: initial, client: new)
            #expect(next.id == initial.id && next.privateKey == initial.privateKey)
            #expect(next.displayName == name + " 2")
            await #expect(throws: (any Error).self) { try await socket.receive() }
            await #expect(throws: (any Error).self) { try await old.register(registration) }
            let updated = try await new.register(.init(id: next.id, kind: kind, displayName: next.displayName,
                                                       publicKey: key.publicKeyBase64))
            #expect(updated.createdAt == first.createdAt && updated.id == first.id)
            let directory = try await new.list().filter { $0.revokedAt == nil }
            #expect(directory == [updated])
            _ = try await new.revokeCurrent()
            let afterRevocation = try await CloudDeviceIdentity.forSignIn(kind: kind, displayName: name, previous: nil, remembered: next, client: new)
            #expect(afterRevocation.id != first.id && afterRevocation.privateKey != initial.privateKey)
        }
    }
    #endif
}

private final class OfflineDirectory: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() { client?.urlProtocol(self, didFailWithError: URLError(.notConnectedToInternet)) }
    override func stopLoading() {}
}
