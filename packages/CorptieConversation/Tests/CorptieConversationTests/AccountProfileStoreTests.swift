import Foundation
#if os(macOS)
import SwiftUI
#endif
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

    @Test func retryOfInterruptedLoginDoesNotAlsoStartProfileOrDeviceRequests() {
        var retries = 0
        let page = CorptieAccountView(signedIn: false, busy: false, directory: .empty,
            signIn: { Issue.record("Retry must not open login") }, signOut: { Issue.record("Unexpected logout") },
            manageDevices: {}, retry: { retries += 1 }, recovery: .interrupted, directoryState: .unavailable,
            refreshDevices: { Issue.record("Unexpected device refresh") },
            refreshProfile: { Issue.record("Unexpected profile refresh") }, store: AccountProfileStore())
        #expect(page.accountRecovery == .interrupted && !page.expired)
        page.retryAccountConnection()
        #expect(retries == 1)
    }

    @Test func accountInterruptionReplacesOnlySimultaneousFailuresAndYieldsToExpiredLogin() async throws {
        let user = try account("a")
        let source = ProfileResponses([.failure(ClientConnectionError.httpStatus(502)), .success(user),
                                       .failure(ClientServiceFailure(statusCode: 401, code: "GRANT_REVOKED"))])
        let store = AccountProfileStore { _ in try await source.next() }
        func page(_ directory: AccountDirectoryState, recovery: CorptieAccountView.Recovery? = nil) -> CorptieAccountView {
            CorptieAccountView(signedIn: true, busy: false, directory: .empty,
                               signIn: {}, signOut: {}, manageDevices: {}, recovery: recovery,
                               directoryState: directory, store: store)
        }
        store.connect(client: try client("test"), deviceID: UUID())
        await store.refresh()?.value
        #expect(page(.unavailable).accountRecovery == .interrupted)
        #expect(page(.ready).accountRecovery == nil)
        #expect(page(.registrationRequiresLogin).accountRecovery == nil)
        store.retryUnavailableProfile()
        await store.refresh()?.value
        #expect(store.profile == user && page(.unavailable).accountRecovery == nil)
        store.retryUnavailableProfile()
        #expect(store.phase == .ready)
        #expect(await source.count == 2)
        await store.refresh()?.value
        let rejected = page(.unavailable, recovery: .interrupted)
        #expect(rejected.expired && rejected.accountRecovery == nil)
        #expect(store.profile == nil)
    }

    #if os(macOS)
    @Test func editorFitsLongNamesWithoutLoadingAnotherProfile() throws {
        _ = NSApplication.shared
        for (name, scheme) in [("", ColorScheme.light), (String(repeating: "林", count: 100), .dark)] {
            let original = try account("a", name: name)
            let store = AccountProfileStore { _ in
                Issue.record("Laying out the editor must not trigger profile reads")
                return original
            }
            let view = AccountProfileEditor(store: store, profile: original)
                .environment(\.colorScheme, scheme)
            let host = NSHostingView(rootView: view)
            let size = host.fittingSize
            #expect(size.width == 420)
            #expect(size.height > 200 && size.height < 480)
        }
    }

    @Test func accountLayoutUsesTheLoadedProfileAcrossWidthsAndAppearances() async throws {
        _ = NSApplication.shared
        let user = try JSONDecoder().decode(CloudAccountProfile.self, from: Data(
            #"{"sub":"a","name":"林知夏","email":"zhixia.lin@example.test","email_verified":true,"created_at":"2026-03-18T10:00:00.000Z"}"#.utf8))
        let source = ProfileResponses([.success(user)])
        let store = AccountProfileStore { _ in try await source.next() }
        store.connect(client: try client("local-fixture"), deviceID: UUID())
        await store.refresh()?.value
        let devices = try ["MacBook Pro", "iPhone", "iPad Air"].enumerated().map { index, name in
            let json = """
            {"id":"\(UUID().uuidString)","kind":"\(index == 0 ? "mac" : "mobile")","displayName":"\(name)",
             "formFactor":"\(index == 2 ? "tablet" : "phone")","publicKeyAlgorithm":"X25519","publicKey":"key",
             "authEpoch":1,"createdAt":795520000,"updatedAt":795520000,"lastSeenAt":795520000}
            """
            return try JSONDecoder().decode(CloudDevice.self, from: Data(json.utf8))
        }
        for (width, scheme) in [(CGFloat(790), ColorScheme.light), (CGFloat(450), .dark)] {
            let page = CorptieAccountView(signedIn: true, busy: false,
                directory: .prepare(devices, current: devices[0].id, preferred: nil), signIn: {}, signOut: {},
                manageDevices: {}, store: store).environment(\.colorScheme, scheme)
            let host = NSHostingView(rootView: page)
            host.sizingOptions = []
            let window = NSWindow(contentRect: CGRect(x: -10000, y: -10000, width: width, height: 780),
                                  styleMask: .borderless, backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            window.appearance = NSAppearance(named: scheme == .dark ? .darkAqua : .aqua)
            window.contentView = host
            defer { window.close() }
            host.layoutSubtreeIfNeeded()
            await Task.yield()
            host.layoutSubtreeIfNeeded()
            #expect(host.bounds.width == width)
            let bitmap = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
            host.cacheDisplay(in: host.bounds, to: bitmap)
            if let path = ProcessInfo.processInfo.environment["CORPTIE_ACCOUNT_PREVIEW_DIRECTORY"] {
                let png = try #require(bitmap.representation(using: .png, properties: [:]))
                try png.write(to: URL(fileURLWithPath: path).appendingPathComponent("account-\(Int(width)).png"))
            }
        }
        #expect(store.profile == user)
        #expect(await source.count == 1)
    }
    #endif

    @Test func transientUnauthorizedDoesNotInvalidateProfile() async throws {
        let original = try account("a")
        let source = ProfileResponses([.success(original), .failure(ClientConnectionError.httpStatus(401))])
        let store = AccountProfileStore { _ in try await source.next() }
        store.connect(client: try client("test"), deviceID: UUID())
        await store.refresh()?.value
        await store.refresh()?.value
        #expect(store.profile == original && store.phase == .unavailable)
        #expect(!store.requiresProfileLogin)
    }

    @Test func overlappingRefreshesCoalesceAndOfflineRetainsOnlyTheCurrentProfile() async throws {
        let profile = try account("a")
        let responses = ProfileResponses([.success(profile), .failure(URLError(.notConnectedToInternet)),
                                          .success(profile), .failure(ClientServiceFailure(statusCode: 401, code: "GRANT_REVOKED"))])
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
            try await store.save(invalid, generation: generation) { _, _ in Issue.record("Wrong account reached write"); return nil }
            Issue.record("Expected an account mismatch")
        } catch let error as AccountEditError { #expect(error == .accountChanged) }

        let change = try AccountProfileEdit(profile: a, name: " Grace ", picture: "")
        try await store.save(change, generation: generation) { _, _ in
            #expect(store.phase == .saving)
            #expect(store.refresh() == nil)
            #expect(store.profile == a)
            return nil
        }
        #expect(store.profile == updated && store.phase == .ready)
        let missing = try AccountProfileEdit(profile: updated, name: "Missing", picture: "")
        do {
            try await store.save(missing, generation: generation) { _, _ in nil }
            Issue.record("An unconfirmed edit was reported as saved")
        } catch let error as AccountEditError { #expect(error == .unconfirmed) }
        #expect(store.profile == updated && store.phase == .unconfirmed)
    }

    @Test func silentRenewalUsesTheNewCredentialForTheWriteAndReadBack() async throws {
        let original = try account("a")
        let updated = try account("a", name: "Grace")
        let device = UUID(), session = UUID()
        let renewed = try client("renewed")
        let store = AccountProfileStore { client in
            client.sharesAuthorization(with: renewed) ? updated : original
        }
        store.connect(client: try client("old"), deviceID: device, authorizationID: session) { [weak store] in
            store?.connect(client: renewed, deviceID: device, authorizationID: session)
        }
        await store.refresh()?.value
        let generation = store.generation
        let change = try AccountProfileEdit(profile: original, name: "Grace", picture: "")
        try await store.save(change, generation: generation) { client, input in
            #expect(client.sharesAuthorization(with: renewed))
            #expect(input == change)
            return nil
        }
        #expect(store.generation == generation && store.phase == .ready && store.profile == updated)
    }

    @Test func failedAuthorizationBeforeSavingCannotWriteAnotherAccount() async throws {
        let a = try account("a")
        let b = try account("b")
        let device = UUID()
        let next = try client("another")
        let store = AccountProfileStore { client in client.sharesAuthorization(with: next) ? b : a }
        store.connect(client: try client("initial"), deviceID: device, authorizationID: UUID()) { [weak store] in
            store?.connect(client: next, deviceID: device, authorizationID: UUID())
        }
        await store.refresh()?.value
        let edit = try AccountProfileEdit(profile: a, name: "Grace", picture: "")
        do {
            try await store.save(edit, generation: store.generation) { _, _ in
                Issue.record("Account change reached the write")
                return nil
            }
            Issue.record("Expected cancellation")
        } catch is CancellationError {}
        await store.refresh()?.value
        #expect(store.profile == b && store.phase == .ready)
    }

    @Test func legacyCloudKeepsTheDraftUsableAcrossTokenRenewalAndRetry() async throws {
        let original = try account("a")
        let updated = try account("a", name: "Grace")
        let responses = ProfileResponses([.success(original), .success(updated)])
        let store = AccountProfileStore { _ in try await responses.next() }
        let session = UUID(), device = UUID()
        store.connect(client: try client("first"), deviceID: device, authorizationID: session)
        await store.refresh()?.value
        let generation = store.generation
        let change = try AccountProfileEdit(profile: original, name: "Grace", picture: "")
        var attempts = 0
        do {
            try await store.save(change, generation: generation) { _, _ in
                attempts += 1
                throw ClientServiceFailure(statusCode: 403, code: "AUTHORIZATION_DENIED",
                                           message: "Interactive login required")
            }
            Issue.record("Older Cloud cannot save a native profile")
        } catch let error as AccountEditError { #expect(error == .upgrade) }
        #expect(store.phase == .ready && store.profile == original && !store.requiresProfileLogin)
        #expect(attempts == 1)
        #expect(await responses.count == 1)
        let rotated = try client("rotated")
        store.connect(client: rotated, deviceID: device, authorizationID: session)
        #expect(store.generation == generation && store.profile == original)
        try await store.save(change, generation: generation) { client, edit in
            #expect(client.sharesAuthorization(with: rotated))
            #expect(edit == change)
            return nil
        }
        #expect(store.profile == updated && store.phase == .ready)
        #expect(await responses.count == 2)
    }

    @Test func accountMismatchRetiresDraftEvenOnSameDevice() async throws {
        let original = try account("a")
        let store = AccountProfileStore { _ in original }
        let device = UUID()
        store.connect(client: try client("first"), deviceID: device, authorizationID: UUID())
        await store.refresh()?.value
        let owner = store.generation
        let change = try AccountProfileEdit(profile: original, name: "Grace", picture: "")
        do {
            try await store.save(change, generation: owner) { _, _ in
                throw ClientServiceFailure(statusCode: 403, code: "ACCOUNT_SUBJECT_MISMATCH")
            }
            Issue.record("Expected an account change")
        } catch let error as AccountEditError { #expect(error == .accountChanged) }
        #expect(store.generation != owner && store.profile == nil && store.requiresProfileLogin)
    }

    @Test func replacingTheLoginOnOneDeviceCannotCarryOverADraft() async throws {
        let first = try account("a"), second = try account("b")
        let responses = ProfileResponses([.success(first), .success(second)])
        let store = AccountProfileStore { _ in try await responses.next() }
        let device = UUID()
        store.connect(client: try client("first"), deviceID: device, authorizationID: UUID())
        await store.refresh()?.value
        let owner = store.generation
        let edit = try AccountProfileEdit(profile: first, name: "Old draft", picture: "")
        store.connect(client: try client("second"), deviceID: device, authorizationID: UUID())
        #expect(store.generation != owner && store.profile == nil)
        await store.refresh()?.value
        #expect(store.profile == second)
        do {
            try await store.save(edit, generation: owner) { _, _ in
                Issue.record("A draft crossed login boundaries")
                return nil
            }
            Issue.record("Old draft reported success")
        } catch let error as AccountEditError { #expect(error == .accountChanged) }
    }

    @Test func deniedEditKeepsTheProfileButAnExpiredLoginClearsIt() async throws {
        let original = try account("a")
        let store = AccountProfileStore { _ in original }
        store.connect(client: try client("active"), deviceID: UUID())
        await store.refresh()?.value
        let change = try AccountProfileEdit(profile: original, name: "Grace", picture: "")
        let cases: [(Error, AccountEditError)] = [
            (ClientConnectionError.httpStatus(403), .denied),
            (ClientServiceFailure(statusCode: 403, code: "AUTHORIZATION_DENIED",
                                  message: "Invalid account request"), .denied),
            (ClientServiceFailure(statusCode: 403, code: "PROFILE_WRITE_FORBIDDEN"), .restricted),
            (ClientServiceFailure(statusCode: 403, code: "AUTHORIZATION_DENIED",
                                  message: "Profile editing not allowed"), .restricted),
            (ClientServiceFailure(statusCode: 403, code: "RECENT_AUTHENTICATION_REQUIRED"), .upgrade),
            (ClientConnectionError.httpStatus(404), .upgrade),
            (ClientConnectionError.httpStatus(400), .rejected),
            (URLError(.notConnectedToInternet), .offline)
        ]
        for (failure, expected) in cases {
            do {
                try await store.save(change, generation: store.generation) { _, _ in throw failure }
                Issue.record("Expected save to be rejected")
            } catch let error as AccountEditError { #expect(error == expected) }
            #expect(store.profile == original && store.phase == .ready)
        }
        do {
            try await store.save(change, generation: store.generation) { _, _ in throw ClientServiceFailure(statusCode: 401, code: "GRANT_REVOKED") }
            Issue.record("Expired login reported success")
        } catch is CancellationError {}
        #expect(store.requiresProfileLogin && store.profile == nil)
    }

    @Test func lostWriteReplyRequiresReadingBeforeAnotherSubmission() async throws {
        let original = try account("a")
        let updated = try account("a", name: "Grace")
        let responses = ProfileResponses([.success(original), .success(updated)])
        let store = AccountProfileStore { _ in try await responses.next() }
        store.connect(client: try client("current"), deviceID: UUID())
        await store.refresh()?.value
        let change = try AccountProfileEdit(profile: original, name: "Grace", picture: "")
        do {
            try await store.save(change, generation: store.generation) { _, _ in throw URLError(.timedOut) }
            Issue.record("Expected a missing write receipt")
        } catch let error as AccountEditError { #expect(error == .unconfirmed) }
        #expect(store.profile == original && store.phase == .unconfirmed)
        await store.refresh()?.value
        #expect(store.profile == updated && store.phase == .ready)
        #expect(!AccountDisplayName("Grace").hasValidChange(from: updated, picture: ""))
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
            try await store.save(edit, generation: store.generation) { _, _ in nil }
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
            try await store.save(edit, generation: store.generation) { _, _ in
                store.connect(client: try client("two"), deviceID: device)
                await store.refresh()?.value
                return nil
            }
            Issue.record("Expected cancellation")
        } catch is CancellationError {}
        #expect(store.profile == b && store.phase == .ready)
        let count = await responses.count
        #expect(count == 2)
    }

    @Test func normalizedAvatarMustMatchReadBackBeforePublication() async throws {
        let original = try account("a")
        let image = CloudAccountProfile.jpegPrefix + Data([255, 216, 255, 217]).base64EncodedString()
        let input = try AccountProfileEdit(profile: original, name: "New", picture: image)
        #expect(input.changesPicture)
        let responses = ProfileResponses([.success(original), .success(try account("a", name: "New"))])
        let store = AccountProfileStore { _ in try await responses.next() }
        store.connect(client: try client("active"), deviceID: UUID())
        await store.refresh()?.value
        do {
            try await store.save(input, generation: store.generation) { _, _ in image }
            Issue.record("A missing avatar cannot be confirmed")
        } catch let failure as AccountEditError { #expect(failure == .unconfirmed) }
        #expect(store.profile == original)
        #expect(store.phase == .unconfirmed)
    }

    @Test func legacyAvatarsCanBePreservedAndRemovedButNotReplacedByExternalURLs() throws {
        let profile = try JSONDecoder().decode(CloudAccountProfile.self, from: Data(
            #"{"sub":"a","name":"One","picture":"https://example.test/original.jpg"}"#.utf8))
        #expect(try !AccountProfileEdit(profile: profile, name: "Two", picture: profile.picture!).changesPicture)
        let remove = try AccountProfileEdit(profile: profile, name: "Two", picture: "")
        #expect(remove.changesPicture && remove.picture == nil)
        #expect(throws: AccountEditError.invalidPicture) {
            try AccountProfileEdit(profile: profile, name: "Two", picture: "https://example.test/other.jpg")
        }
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

    @Test func displayNameAndSaveUseTheSameNormalizedScalarLimit() throws {
        let profile = try account("a")
        let boundary = String(repeating: "😀", count: 100)
        let displayName = AccountDisplayName("  \(boundary)  ")
        #expect(displayName.count == 100 && displayName.hasValidChange(from: profile, picture: ""))
        #expect(try AccountProfileEdit(profile: profile, name: " \(boundary) ", picture: "").name == boundary)
        #expect(!AccountDisplayName("  Ada ").hasValidChange(from: profile, picture: ""))
        #expect(AccountDisplayName("Ada").hasValidChange(from: profile, picture: "new"))
        #expect(AccountDisplayName("🧑‍💻").count == 3)
        #expect(AccountDisplayName("🧑‍💻").problem == nil)
        for value in ["   ", boundary + "a", "A\u{2028}B", "A\u{2029}B", "A\tB", "A\nB"] {
            #expect(!AccountDisplayName(value).hasValidChange(from: profile, picture: "new"))
            #expect(throws: AccountEditError.invalidName) {
                try AccountProfileEdit(profile: profile, name: value, picture: "")
            }
        }
    }
}
