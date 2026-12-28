import Foundation
import Security
import CryptoKit
import CorptieClientCore

public struct CloudDeviceIdentity: Codable, Equatable, Sendable {
    public let id: UUID
    public let kind: CloudDevice.Kind
    public let displayName: String
    public let privateKey: Data

    public init(id: UUID = UUID(), kind: CloudDevice.Kind, displayName: String, privateKey: Data) throws {
        guard !displayName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              displayName.count <= 80, privateKey.count == 32 else { throw CredentialVaultError.invalidIdentity }
        self.id = id
        self.kind = kind
        self.displayName = displayName
        self.privateKey = privateKey
    }

    /// Match only against the newly authenticated account. A failed directory
    /// read or renewal must never turn into a second registration.
    public static func forSignIn(kind: CloudDevice.Kind, displayName: String,
                                 previous: Self?, remembered: Self? = nil, client: CloudDeviceClient) async throws -> Self {
        let candidates = [previous, remembered].compactMap { $0 }.filter { $0.kind == kind }
        let devices = candidates.isEmpty ? [] : try await client.list()
        guard let previous = candidates.first(where: { candidate in
            devices.contains { $0.id == candidate.id && $0.revokedAt == nil }
        }), let device = devices.first(where: { $0.id == previous.id }) else {
            return try Self(kind: kind, displayName: displayName, privateKey: CloudRelayDeviceKey().privateKeyData)
        }
        let key = try CloudRelayDeviceKey(rawRepresentation: previous.privateKey)
        guard device.kind == kind, device.publicKeyAlgorithm == "X25519",
              device.publicKey == key.publicKeyBase64 else { throw CredentialVaultError.invalidIdentity }
        let identity = try Self(id: previous.id, kind: kind, displayName: displayName, privateKey: previous.privateKey)
        try Task.checkCancellation()
        try await client.renew(.init(id: identity.id, kind: kind, displayName: displayName,
                                     publicKey: key.publicKeyBase64)) { challengeID, publicKey in
            try identity.renewalProof(challengeID, publicKey)
        }
        return identity
    }

    fileprivate func renewalProof(_ challengeID: UUID, _ publicKey: Data) throws -> Data {
        let key = try CloudRelayDeviceKey(rawRepresentation: privateKey)
        let peer = try Curve25519.KeyAgreement.PublicKey(rawRepresentation: publicKey)
        let shared = try key.privateKey.sharedSecretFromKeyAgreement(with: peer)
        let proof = shared.hkdfDerivedSymmetricKey(
            using: SHA256.self, salt: Data(challengeID.uuidString.lowercased().utf8),
            sharedInfo: Data("corptie-cloud-renewal-v1\n\(id.uuidString.lowercased())".utf8),
            outputByteCount: 32
        )
        return proof.withUnsafeBytes { Data($0) }
    }
}

public struct CloudCredential: Codable, Equatable, Sendable {
    public let tokens: CloudOAuthTokens
    public let identity: CloudDeviceIdentity

    public func refreshedTokens(configuration: CloudOAuthConfiguration) async throws -> CloudOAuthTokens {
        try await CloudOAuthTokenClient(configuration: configuration).refresh(tokens, deviceID: identity.id,
                                                                             proof: identity.renewalProof)
    }

    public init(tokens: CloudOAuthTokens, identity: CloudDeviceIdentity) {
        self.tokens = tokens
        self.identity = identity
    }
}

public enum CloudCredentialStorage: Equatable, Sendable {
    case legacyKeychain
    case dataProtectionKeychain
}

public actor CloudCredentialVault {
    private let service: String
    private let storage: CloudCredentialStorage

    public init(
        service: String = "com.corptie.client.cloud-credentials",
        storage: CloudCredentialStorage = .legacyKeychain
    ) {
        self.service = service
        self.storage = storage
    }

    // Only the installed macOS app uses this path. Never remove the legacy item
    // during migration: it is the recovery copy until the new signed build has
    // proved it can read the credential across restarts and upgrades.
    public func loadMigrating(
        configuration: CloudOAuthConfiguration,
        legacyService: String
    ) async throws -> CloudCredential? {
        if let saved = try load(configuration: configuration) { return saved }
        guard storage == .dataProtectionKeychain else { return nil }
        let legacy = CloudCredentialVault(service: legacyService, storage: .legacyKeychain)
        guard let saved = try await legacy.load(configuration: configuration) else { return nil }
        try save(saved, configuration: configuration)
        guard try load(configuration: configuration) == saved else {
            throw CredentialVaultError.invalidIdentity
        }
        return saved
    }

    public func removeIncludingLegacy(
        configuration: CloudOAuthConfiguration,
        legacyService: String
    ) async throws {
        if storage == .dataProtectionKeychain {
            let legacy = CloudCredentialVault(service: legacyService, storage: .legacyKeychain)
            try await legacy.remove(configuration: configuration)
        }
        try remove(configuration: configuration)
    }

    public func save(_ credential: CloudCredential, configuration: CloudOAuthConfiguration) throws {
        try store(JSONEncoder().encode(credential), query: query(configuration))
    }

    private func store(_ data: Data, query: [String: Any]) throws {
        let attributes: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        ]
        let status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if status == errSecItemNotFound {
            let inserted = SecItemAdd(query.merging(attributes, uniquingKeysWith: { _, new in new }) as CFDictionary, nil)
            guard inserted == errSecSuccess else { throw CredentialVaultError.keychain(inserted) }
        } else if status != errSecSuccess {
            throw CredentialVaultError.keychain(status)
        }
    }

    public func load(configuration: CloudOAuthConfiguration) throws -> CloudCredential? {
        guard let data = try read(query(configuration)) else { return nil }
        let credential = try JSONDecoder().decode(CloudCredential.self, from: data)
        guard credential.identity.privateKey.count == 32 else { throw CredentialVaultError.invalidIdentity }
        return credential
    }

    // This device-only item contains no session token and cannot sign in on its own.
    private func identityQuery(_ configuration: CloudOAuthConfiguration, subject: String) throws -> [String: Any] {
        guard !subject.isEmpty else { throw CredentialVaultError.invalidIdentity }
        var request = try query(configuration)
        let account = Data(SHA256.hash(data: Data(subject.utf8))).base64EncodedString()
        request[kSecAttrService as String] = service + ".device." + account
        return request
    }

    public func identity(configuration: CloudOAuthConfiguration, subject: String) throws -> CloudDeviceIdentity? {
        guard let data = try read(identityQuery(configuration, subject: subject)) else { return nil }
        return try JSONDecoder().decode(CloudDeviceIdentity.self, from: data)
    }

    public func remember(_ identity: CloudDeviceIdentity, configuration: CloudOAuthConfiguration, subject: String) throws {
        try store(JSONEncoder().encode(identity), query: identityQuery(configuration, subject: subject))
    }

    private func read(_ query: [String: Any]) throws -> Data? {
        var request = query
        request[kSecReturnData as String] = true
        request[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(request as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else {
            throw status == errSecSuccess ? CredentialVaultError.invalidIdentity : CredentialVaultError.keychain(status)
        }
        return data
    }

    public func remove(configuration: CloudOAuthConfiguration) throws {
        let status = SecItemDelete(try query(configuration) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw CredentialVaultError.keychain(status) }
    }

    nonisolated func query(_ configuration: CloudOAuthConfiguration) throws -> [String: Any] {
        guard let host = configuration.endpoint.baseURL.host?.lowercased() else { throw CredentialVaultError.invalidIdentity }
        let port = configuration.endpoint.baseURL.port ?? (configuration.endpoint.baseURL.scheme == "https" ? 443 : 80)
        let account = "\(configuration.endpoint.baseURL.scheme ?? "")://\(host):\(port)|\(configuration.clientID)"
        var result: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecAttrSynchronizable as String: false
        ]
        if storage == .dataProtectionKeychain {
            result[kSecUseDataProtectionKeychain as String] = true
        }
        return result
    }
}
