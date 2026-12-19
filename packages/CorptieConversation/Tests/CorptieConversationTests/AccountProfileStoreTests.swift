import Foundation
import Testing
import CorptieClientCore
@testable import CorptieConversation

/// Mimic a service which can return after its task has been cancelled.
private actor PendingProfileRead {
    private var response: CheckedContinuation<CloudAccountProfile, Never>?
    private var started: CheckedContinuation<Void, Never>?

    func read() async -> CloudAccountProfile {
        await withCheckedContinuation { continuation in
            response = continuation
            started?.resume()
            started = nil
        }
    }

    func waitForRequest() async {
        guard response == nil else { return }
        await withCheckedContinuation { started = $0 }
    }

    func finish(_ value: CloudAccountProfile) {
        response?.resume(returning: value)
        response = nil
    }
}

private actor ProfileResponses {
    private var results: [Result<CloudAccountProfile, Error>]
    private(set) var count = 0

    init(_ results: [Result<CloudAccountProfile, Error>]) { self.results = results }

    func next() throws -> CloudAccountProfile {
        count += 1
        guard !results.isEmpty else { throw ClientConnectionError.invalidResponse }
        return try results.removeFirst().get()
    }
}

@MainActor
struct AccountProfileStoreTests {
    private func account(_ id: String, name: String = "Ada") throws -> CloudAccountProfile {
        let data = try JSONEncoder().encode(["sub": id, "name": name])
        return try JSONDecoder().decode(CloudAccountProfile.self, from: data)
    }

    private func client(_ value: String) throws -> CloudDeviceClient {
        let endpoint = try BackendEndpoint(URL(string: "https://cloud.example.test")!)
        return try CloudDeviceClient(endpoint: endpoint, accessToken: value)
    }

    @Test func overlappingRefreshesCoalesceAndOfflineRetainsOnlyTheCurrentProfile() async throws {
        let profile = try account("a")
        let responses = ProfileResponses([.success(profile), .failure(URLError(.notConnectedToInternet)),
                                          .success(profile), .failure(ClientConnectionError.httpStatus(401))])
        let store = AccountProfileStore { _ in try await responses.next() }
        let auth = try client("first")
        let device = UUID()
        store.connect(client: auth, deviceID: device)
        store.connect(client: auth, deviceID: device)
        let first = store.refresh()
        await store.refresh()?.value
        await first?.value
        let count = await responses.count
        #expect(count == 1)
        #expect(store.phase == .ready && store.profile == profile)
        await store.refresh()?.value
        #expect(store.phase == .offline && store.profile == profile)
        await store.refresh()?.value
        #expect(store.phase == .ready)
        await store.refresh()?.value
        #expect(store.profile == nil && store.phase == .needsLogin)
        #expect(store.accountEndpoint == nil)
        #expect(store.refresh() == nil)
    }

    @Test func lateResultsCannotCrossAnAccountChangeEvenOnTheSameDevice() async throws {
        let a = try account("a")
        let b = try account("b", name: "B")
        let old = try client("old")
        let fresh = try client("fresh")
        let suspended = PendingProfileRead()
        let store = AccountProfileStore { client in
            if client.sharesAuthorization(with: old) { return await suspended.read() }
            return b
        }
        let device = UUID()
        store.connect(client: old, deviceID: device)
        let original = store.refresh()
        await suspended.waitForRequest()
        store.connect(client: fresh, deviceID: device)
        #expect(store.profile == nil)
        await store.refresh()?.value
        #expect(store.profile == b)
        await suspended.finish(a)
        await original?.value
        #expect(store.phase == .ready && store.profile == b)
    }

    @Test func logoutRetiresAnOutstandingReadAndAReplacementTokenRefreshes() async throws {
        let suspended = PendingProfileRead()
        let account = try self.account("a")
        let auth = try client("first")
        let store = AccountProfileStore { client in
            if client.sharesAuthorization(with: auth) { return await suspended.read() }
            return account
        }
        let device = UUID()
        store.connect(client: auth, deviceID: device)
        let pending = store.refresh()
        await suspended.waitForRequest()
        store.disconnect()
        await suspended.finish(account)
        await pending?.value
        #expect(store.profile == nil && store.phase == .signedOut)
        store.connect(client: try client("second"), deviceID: device)
        await store.refresh()?.value
        #expect(store.profile == account)
        store.connect(client: try client("third"), deviceID: device)
        #expect(store.profile == nil && store.phase == .loading)
        await store.refresh()?.value
        #expect(store.profile == account)
        store.disconnect()
        #expect(store.profile == nil && store.avatar == nil)
    }

    @Test func verifiedEditRequiresTheSameSubjectAndAnAuthoritativeReadBack() async throws {
        let a = try account("a")
        let updated = try account("a", name: "Grace")
        let b = try account("b")
        let responses = ProfileResponses([.success(a), .success(updated), .success(updated)])
        let store = AccountProfileStore { _ in try await responses.next() }
        store.connect(client: try client("current"), deviceID: UUID())
        await store.refresh()?.value
        let generation = store.generation
        let invalid = try AccountProfileEdit(profile: b, name: "Different", picture: "")
        do {
            try await store.save(invalid, generation: generation) { Issue.record("Wrong account reached write") }
            Issue.record("Expected an account mismatch")
        } catch let error as AccountEditError { #expect(error == .accountChanged) }

        let change = try AccountProfileEdit(profile: a, name: " Grace ", picture: "")
        try await store.save(change, generation: generation) {
            #expect(store.phase == .saving)
            #expect(store.refresh() == nil)
            #expect(store.profile == a)
        }
        #expect(store.profile == updated && store.phase == .ready)
        let missing = try AccountProfileEdit(profile: updated, name: "Missing", picture: "")
        do {
            try await store.save(missing, generation: generation) {}
            Issue.record("An unconfirmed edit was reported as saved")
        } catch let error as AccountEditError { #expect(error == .unconfirmed) }
        #expect(store.profile == updated && store.phase == .unconfirmed)
    }

    @Test func failedReadBackRequiresRefreshAndRevokedAccessClearsTheProfile() async throws {
        let profile = try account("a")
        let responses = ProfileResponses([.success(profile), .failure(URLError(.timedOut)),
                                          .failure(ClientConnectionError.httpStatus(403))])
        let store = AccountProfileStore { _ in try await responses.next() }
        store.connect(client: try client("current"), deviceID: UUID())
        await store.refresh()?.value
        let edit = try AccountProfileEdit(profile: profile, name: "New name", picture: "")
        do {
            try await store.save(edit, generation: store.generation) {}
            Issue.record("Expected an unconfirmed save")
        } catch let error as AccountEditError { #expect(error == .unconfirmed) }
        #expect(store.phase == .unconfirmed && store.profile == profile)
        await store.refresh()?.value
        #expect(store.phase == .restricted && store.profile == nil)
    }

    @Test func accountSwitchDuringWriteCannotPublishOrRefreshTheOldAccount() async throws {
        let a = try account("a")
        let b = try account("b")
        let responses = ProfileResponses([.success(a), .success(b)])
        let store = AccountProfileStore { _ in try await responses.next() }
        let device = UUID()
        store.connect(client: try client("one"), deviceID: device)
        await store.refresh()?.value
        let edit = try AccountProfileEdit(profile: a, name: "New name", picture: "")
        do {
            try await store.save(edit, generation: store.generation) {
                store.connect(client: try client("two"), deviceID: device)
                await store.refresh()?.value
            }
            Issue.record("Expected cancellation")
        } catch is CancellationError {}
        #expect(store.profile == b && store.phase == .ready)
        let count = await responses.count
        #expect(count == 2)
    }

    @Test func editingRejectsEmptyNamesAndNonPublicAvatarSchemes() throws {
        let profile = try account("a")
        for name in [" ", "A\nB", String(repeating: "a", count: 101)] {
            #expect(throws: AccountEditError.invalidName) {
                try AccountProfileEdit(profile: profile, name: name, picture: "")
            }
        }
        for address in ["file:///a", "http://example.test/a", "https://user:pass@example.test/a"] {
            #expect(throws: AccountEditError.invalidPicture) {
                try AccountProfileEdit(profile: profile, name: "Ada", picture: address)
            }
        }
    }
}
