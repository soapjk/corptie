import CryptoKit
import Foundation
import Security

/// The signing key belongs to this app installation. The keychain persists it
/// before the first network request, even if the upgrade response gets lost.
public enum CloudDPoP {
    public static func authorize(_ request: inout URLRequest, accessToken: String? = nil, allowKeyCreation: Bool = false) throws {
        guard let url = request.url, var target = URLComponents(url: url, resolvingAgainstBaseURL: false)
        else { throw CloudOAuthError.invalidConfiguration }
        if target.scheme == "wss" { target.scheme = "https" }
        if target.scheme == "ws" { target.scheme = "http" }
        target.query = nil
        target.fragment = nil
        guard let uri = target.string else { throw CloudOAuthError.invalidConfiguration }
        let key = try signingKey(for: url, allowCreation: allowKeyCreation)
        guard let publicKey = SecKeyCopyPublicKey(key),
              let point = SecKeyCopyExternalRepresentation(publicKey, nil) as Data?,
              point.count == 65, point.first == 4 else { throw CloudOAuthError.signingUnavailable }
        let jwk = ["kty": "EC", "crv": "P-256", "x": encode(point[1..<33]), "y": encode(point[33..<65])]
        let header: [String: Any] = ["alg": "ES256", "typ": "dpop+jwt", "jwk": jwk]
        var claims: [String: Any] = [
            "htm": request.httpMethod ?? "GET", "htu": uri,
            "iat": Int(Date().timeIntervalSince1970), "jti": UUID().uuidString
        ]
        if let accessToken {
            claims["ath"] = encode(Data(SHA256.hash(data: Data(accessToken.utf8))))
        }
        let input = try encode(JSONSerialization.data(withJSONObject: header)) + "."
            + encode(JSONSerialization.data(withJSONObject: claims))
        guard let signature = SecKeyCreateSignature(key, .ecdsaSignatureMessageX962SHA256,
                                                    Data(input.utf8) as CFData, nil) as Data?
        else { throw CloudOAuthError.signingUnavailable }
        let raw = try P256.Signing.ECDSASignature(derRepresentation: signature).rawRepresentation
        request.httpShouldHandleCookies = false
        request.setValue(accessToken.map { "DPoP " + $0 }, forHTTPHeaderField: "Authorization")
        request.setValue(input + "." + encode(raw), forHTTPHeaderField: "DPoP")
    }

    private static func encode(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    private static let lock = NSLock()
    private static let keyType = kSecAttrKeyTypeECSECPrimeRandom as String
    #if DEBUG
    // Isolated URLProtocol fixtures and loopback tests never access user keys.
    private static let fixture = P256.Signing.PrivateKey().x963Representation
    #endif

    private static func signingKey(for url: URL, allowCreation: Bool) throws -> SecKey {
        #if DEBUG
        if let host = url.host, host.hasSuffix(".test") || ["localhost", "127.0.0.1", "::1"].contains(host) {
            let attributes: [String: Any] = [
                kSecAttrKeyType as String: keyType, kSecAttrKeyClass as String: kSecAttrKeyClassPrivate
            ]
            guard let key = SecKeyCreateWithData(fixture as CFData, attributes as CFDictionary, nil)
            else { throw CloudOAuthError.signingUnavailable }
            return key
        }
        #endif
        return try lock.withLock {
            let tag = Data("com.corptie.cloud.sender.v1".utf8)
            let query: [String: Any] = [
                kSecClass as String: kSecClassKey, kSecAttrKeyType as String: keyType,
                kSecAttrKeyClass as String: kSecAttrKeyClassPrivate, kSecAttrApplicationTag as String: tag,
                kSecUseDataProtectionKeychain as String: true, kSecReturnRef as String: true
            ]
            var item: CFTypeRef?
            let result = SecItemCopyMatching(query as CFDictionary, &item)
            if result == errSecSuccess, let item { return item as! SecKey }
            if result == errSecItemNotFound && !allowCreation { throw CloudOAuthRefreshError.invalidGrant }
            guard result == errSecItemNotFound, let acl = SecAccessControlCreateWithFlags(
                nil, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly, .privateKeyUsage, nil
            ) else { throw CloudOAuthError.signingUnavailable }
            var options: [String: Any] = [
                kSecAttrKeyType as String: keyType, kSecAttrKeySizeInBits as String: 256,
                kSecUseDataProtectionKeychain as String: true,
                kSecPrivateKeyAttrs as String: [
                    kSecAttrIsPermanent as String: true, kSecAttrApplicationTag as String: tag,
                    kSecAttrAccessControl as String: acl
                ] as [String: Any]
            ]
            #if !targetEnvironment(simulator)
            options[kSecAttrTokenID as String] = kSecAttrTokenIDSecureEnclave
            #endif
            guard let key = SecKeyCreateRandomKey(options as CFDictionary, nil)
            else { throw CloudOAuthError.signingUnavailable }
            return key
        }
    }
}
