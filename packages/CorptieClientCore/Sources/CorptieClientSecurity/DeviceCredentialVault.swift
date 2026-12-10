import Foundation
import Security
import CryptoKit
import CorptieClientCore

public enum CredentialVaultError: Error { case invalidIdentity, keychain(OSStatus) }

/// Separate platform-security target keeps transport and DTOs independent of Keychain.
public actor DeviceCredentialVault {
    private let service: String
    public init(service: String = "com.corptie.client.device-credentials") { self.service = service }

    /// A host-specific signing key survives route changes and is never synced to other devices.
    public func deviceProof(serverId: String, purpose: String, challenge: String) throws -> [String: String] {
        let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service + ".identity", kSecAttrAccount as String: serverId.lowercased(),
            kSecAttrSynchronizable as String: false]
        func loadKey() throws -> Curve25519.Signing.PrivateKey? {
            var result: CFTypeRef?
            let status = SecItemCopyMatching(query.merging([kSecReturnData as String: true]) { _, new in new } as CFDictionary, &result)
            if status == errSecItemNotFound { return nil }
            guard status == errSecSuccess, let data = result as? Data else { throw CredentialVaultError.keychain(status) }
            return try Curve25519.Signing.PrivateKey(rawRepresentation: data)
        }
        let key: Curve25519.Signing.PrivateKey
        if let saved = try loadKey() { key = saved }
        else {
            let generated = Curve25519.Signing.PrivateKey()
            let attributes: [String: Any] = [kSecValueData as String: generated.rawRepresentation,
                kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]
            let status = SecItemAdd(query.merging(attributes) { _, new in new } as CFDictionary, nil)
            if status == errSecDuplicateItem, let saved = try loadKey() { key = saved }
            else if status == errSecSuccess { key = generated }
            else { throw CredentialVaultError.keychain(status) }
        }
        let message = ["corptie-device-v1", purpose, serverId.lowercased(), challenge].joined(separator: "\n")
        return ["key": key.publicKey.rawRepresentation.base64EncodedString(),
                "signature": try key.signature(for: Data(message.utf8)).base64EncodedString()]
    }

    static func account(endpoint: BackendEndpoint, serverId: String) throws -> String {
        guard !serverId.isEmpty, serverId.count <= 256, endpoint.baseURL.scheme == "https" else {
            throw CredentialVaultError.invalidIdentity
        }
        var components = URLComponents(url: endpoint.baseURL, resolvingAgainstBaseURL: false)!
        components.path = ""
        components.host = components.host?.lowercased()
        if components.port == 443 { components.port = nil }
        return String(data: try JSONEncoder().encode([components.string!, serverId]), encoding: .utf8)!
    }

    private func query(endpoint: BackendEndpoint, serverId: String) throws -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: service,
         kSecAttrAccount as String: try Self.account(endpoint: endpoint, serverId: serverId),
         kSecAttrSynchronizable as String: false]
    }

    public func save(_ credentials: DeviceCredentials, endpoint: BackendEndpoint, expectedServerId: String) throws {
        guard credentials.serverId == expectedServerId else { throw CredentialVaultError.invalidIdentity }
        let query = try query(endpoint: endpoint, serverId: expectedServerId)
        let attributes: [String: Any] = [kSecValueData as String: try JSONEncoder().encode(credentials),
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]
        let status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if status == errSecItemNotFound {
            let added = SecItemAdd(query.merging(attributes, uniquingKeysWith: { _, new in new }) as CFDictionary, nil)
            guard added == errSecSuccess else { throw CredentialVaultError.keychain(added) }
        } else if status != errSecSuccess { throw CredentialVaultError.keychain(status) }
    }

    public func load(endpoint: BackendEndpoint, serverId: String) throws -> DeviceCredentials? {
        var query = try query(endpoint: endpoint, serverId: serverId)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess else { throw CredentialVaultError.keychain(status) }
        guard let data = result as? Data else { throw CredentialVaultError.invalidIdentity }
        let credentials = try JSONDecoder().decode(DeviceCredentials.self, from: data)
        guard credentials.serverId == serverId else { throw CredentialVaultError.invalidIdentity }
        return credentials
    }

    public func remove(endpoint: BackendEndpoint, serverId: String) throws {
        let status = SecItemDelete(try query(endpoint: endpoint, serverId: serverId) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw CredentialVaultError.keychain(status) }
    }

    /// The UI must keep the expected server identity from its trusted pairing information.
    public func exchangeAndStore(claim: DevicePairingClaim, endpoint: BackendEndpoint, expectedServerId: String, certificate: String? = nil) async throws -> DeviceCredentials {
        var credentials = try await DevicePairingClient(endpoint: endpoint, certificate: certificate).exchange(claim)
        credentials.certificate = certificate
        try save(credentials, endpoint: endpoint, expectedServerId: expectedServerId)
        return credentials
    }
}
