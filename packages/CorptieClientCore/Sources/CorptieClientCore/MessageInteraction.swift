import Foundation
import CryptoKit
import Security

public struct MessageInteraction: Codable, Sendable, Equatable {
    public let definitionKey: String
    public let spec: ClientInspectorValue
}

public struct InteractionEndpoint: Sendable {
    public let client: SessionSyncClient
    public let sessionID: String
    public let scope: String

    public init(client: SessionSyncClient, sessionID: String, scope: String) {
        self.client = client
        self.sessionID = sessionID
        self.scope = scope
    }

    public func request(messageID: String, definitionKey: String, input: ClientInspectorValue) async throws -> ClientInspectorValue {
        let kind = try input.required("kind")
        if kind == "local" || kind == "stage" {
            let key = [scope,sessionID,messageID,definitionKey].joined(separator: "\0")
            return try await InteractionLocalStore.shared.access(key, event: input)
        }
        return try await client.interaction(sessionID, messageID, definitionKey, kind, input)
    }
}

// One small protected item per dirty card. Separate from evictable timeline checkpoints.
private actor InteractionLocalStore {
    static let shared = InteractionLocalStore()
    func access(_ scope: String, event: ClientInspectorValue) throws -> ClientInspectorValue {
        let key = SHA256.hash(data: Data(scope.utf8)).map { String(format:"%02x", $0) }.joined()
        let query: [String: Any] = [kSecClass as String:kSecClassGenericPassword,
            kSecAttrService as String:"com.corptie.interaction", kSecAttrAccount as String:key]
        if event["kind"].text == "local" {
            var value: CFTypeRef?
            let status = SecItemCopyMatching(query.merging([kSecReturnData as String:true]) { _,new in new } as CFDictionary,&value)
            if status == errSecItemNotFound { return .object([:]) }
            guard status == errSecSuccess, let data = value as? Data else { throw ClientConnectionError.invalidResponse }
            return try JSONDecoder().decode(ClientInspectorValue.self, from: data)
        }
        let preference = event["override"].text ?? ""
        if event["draft"] == .null && preference.isEmpty {
            let status = SecItemDelete(query as CFDictionary)
            guard status == errSecSuccess || status == errSecItemNotFound else { throw ClientConnectionError.invalidResponse }
        } else {
            let record = ClientInspectorValue.object(["override": .string(preference), "draft":event["draft"]])
            let data = try JSONEncoder().encode(record)
            guard data.count <= 16384 else { throw ClientConnectionError.invalidResponse }
            let attrs: [String: Any] = [kSecValueData as String:data,
                kSecAttrAccessible as String:kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]
            var status = SecItemUpdate(query as CFDictionary,attrs as CFDictionary)
            if status == errSecItemNotFound {
                status = SecItemAdd(query.merging(attrs) { _,new in new } as CFDictionary,nil)
            }
            guard status == errSecSuccess else { throw ClientConnectionError.invalidResponse }
        }
        return .object([:])
    }
}
