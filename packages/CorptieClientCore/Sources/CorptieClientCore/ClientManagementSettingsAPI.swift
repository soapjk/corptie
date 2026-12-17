import Foundation

/// User-entered role settings are loaded on demand, never in the control or timeline streams.
public struct ClientRoleSettings: Decodable, Sendable, Identifiable, Equatable {
    public let id: String
    public let name: String
    public let description: String
    public let systemPrompt: String
    public let avatarReference: String?
    public let skillIds: [String]
    public let mcpIds: [String]
    public let updatedAt: String
}

public struct ClientRoleDraft: Encodable, Sendable {
    public let requestId: String
    public var name: String
    public var description: String
    public var systemPrompt: String
    public var skillIds: [String]
    public var avatarReference: String?
    public let expectedUpdatedAt: String?
    public let expectedSkillIds: [String]?

    public init(_ role: ClientRoleSettings? = nil) {
        requestId = UUID().uuidString
        name = role?.name ?? ""
        description = role?.description ?? ""
        systemPrompt = role?.systemPrompt ?? ""
        skillIds = role?.skillIds ?? []
        expectedUpdatedAt = role?.updatedAt
        expectedSkillIds = role?.skillIds
        // An omitted avatar preserves a custom upload on the host.
        avatarReference = nil
    }
}

public struct ClientProxyProfile: Codable, Sendable, Identifiable, Equatable {
    public let id: String
    public var enabled: Bool
    // nil indicates a protected host value. Never echo or replace it.
    public var httpProxy: String?
    public var httpsProxy: String?
    public var allProxy: String?
    public var noProxy: String?
    public let revision: String
}

public struct ClientGatewaySettings: Decodable, Sendable, Equatable {
    public struct Bot: Identifiable, Decodable, Sendable, Equatable {
        public let id: String
        public let name: String
        public let enabled: Bool
        public let running: Bool
        public let connected: Bool
    }
    public let bots: [Bot]
    public let trustedWorkspaceCount: Int
}

public struct ClientMCPSetting: Identifiable, Decodable, Sendable, Equatable {
    public let id: String
    public let name: String
    public let enabled: Bool
}

public struct ClientSettingsMemory: Identifiable, Decodable, Sendable, Equatable {
    public let id: String
    public let content: String
    public let kind: String
    public let ownerType: String
    public let version: Int
    public let reviewable: Bool
}

public struct ClientSettingsMemoryPage: Decodable, Sendable {
    public let items: [ClientSettingsMemory]
    public let nextCursor: String?
}

public struct ClientMemoryJob: Identifiable, Decodable, Sendable {
    public let id: String
    public let status: String
    public let updatedAt: String
}

public struct ClientManagementSettingsAPI: Sendable {
    private let transport: BackendTransport
    public init(transport: BackendTransport) { self.transport = transport }

    private struct Response<Value: Decodable>: Decodable {
        let schemaVersion: Int
        let value: Value
    }

    private struct Receipt: Decodable { let id: String }
    private struct Toggle: Encodable { let enabled: Bool }
    private struct Deletion: Encodable { let expectedUpdatedAt: String }
    private struct MemoryChange: Encodable {
        let action: String
        let expectedVersion: Int
        let content: String?
    }
    public enum MemoryAction: String, Sendable { case confirm, reject, edit, revoke }

    public func role(_ id: String) async throws -> ClientRoleSettings {
        let role: ClientRoleSettings = try await request(["roles", id])
        guard role.id == id else { throw ClientConnectionError.invalidResponse }
        return role
    }

    public func saveRole(_ draft: ClientRoleDraft, id: String?) async throws -> String {
        let receipt: Receipt = try await request(["roles"] + (id.map { [$0] } ?? []), body: JSONEncoder().encode(draft))
        guard !receipt.id.isEmpty, id == nil || receipt.id == id else { throw ClientConnectionError.invalidResponse }
        return receipt.id
    }

    public func deleteRole(_ role: ClientRoleSettings) async throws {
        try await change(["roles", role.id, "delete"], id: role.id, input: Deletion(expectedUpdatedAt: role.updatedAt))
    }

    public func proxies() async throws -> [ClientProxyProfile] { try await request(["proxy"]) }

    public func saveProxy(_ profile: ClientProxyProfile) async throws -> ClientProxyProfile {
        let saved: ClientProxyProfile = try await request(["proxy"], body: JSONEncoder().encode(profile))
        guard saved.id == profile.id else { throw ClientConnectionError.invalidResponse }
        return saved
    }

    public func gateway() async throws -> ClientGatewaySettings { try await request(["gateway"]) }

    public func setBot(_ id: String, enabled: Bool) async throws -> ClientGatewaySettings.Bot {
        let bot: ClientGatewaySettings.Bot = try await request(["gateway", id], body: JSONEncoder().encode(Toggle(enabled: enabled)))
        guard bot.id == id, bot.enabled == enabled else { throw ClientConnectionError.invalidResponse }
        return bot
    }

    public func mcpServers() async throws -> [ClientMCPSetting] { try await request(["mcps"]) }

    public func setMCP(_ id: String, enabled: Bool, roleID: String? = nil) async throws {
        let path = roleID.map { ["roles", $0, "mcps", id] } ?? ["mcps", id]
        try await change(path, id: id, input: Toggle(enabled: enabled))
    }

    public func memories(roleID: String? = nil, review: Bool = false, query: String = "",
                         cursor: String? = nil) async throws -> ClientSettingsMemoryPage {
        var fields = [URLQueryItem(name: "status", value: review ? "candidate" : "active")]
        if let roleID { fields.append(URLQueryItem(name: "roleId", value: roleID)) }
        if let cursor { fields.append(URLQueryItem(name: "cursor", value: cursor)) }
        if !query.isEmpty { fields.append(URLQueryItem(name: "query", value: query)) }
        let page: ClientSettingsMemoryPage = try await request(["memory"], query: fields)
        guard page.items.count <= 50, Set(page.items.map(\.id)).count == page.items.count,
              page.nextCursor == nil || (!page.items.isEmpty && page.nextCursor != cursor) else {
            throw ClientConnectionError.invalidResponse
        }
        return page
    }

    public func updateMemory(_ item: ClientSettingsMemory, action: MemoryAction, content: String? = nil) async throws {
        try await change(["memory", item.id], id: item.id, input: MemoryChange(
            action: action.rawValue, expectedVersion: item.version, content: content))
    }

    public func jobs() async throws -> [ClientMemoryJob] { try await request(["memory-jobs"]) }

    private func change(_ path: [String], id: String, input: some Encodable) async throws {
        let receipt: Receipt = try await request(path, body: JSONEncoder().encode(input))
        guard receipt.id == id else { throw ClientConnectionError.invalidResponse }
    }

    private func request<Value: Decodable>(_ path: [String], query: [URLQueryItem] = [], body: Data? = nil) async throws -> Value {
        var request = try transport.endpoint.request(path: ["client", "v1", "settings"] + path, query: query)
        request.cachePolicy = .reloadIgnoringLocalCacheData
        if let body {
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = body
        }
        let (data, _) = try await transport.data(for: request)
        let response = try JSONDecoder().decode(Response<Value>.self, from: data)
        guard response.schemaVersion == 1 else { throw ClientConnectionError.invalidResponse }
        return response.value
    }
}
