import Foundation

public struct ProviderEngine: Decodable, Sendable, Identifiable {
    public struct Program: Decodable, Identifiable, Sendable {
        public let id: String
        public let path: String
        public let version: String?
        public let state: String
        public let sources: [String]
        public let recommended: Bool
        public let effective: Bool

        public var title: String {
            if let version, !version.isEmpty { return version.hasPrefix("v") ? version : "v" + version }
            switch state {
            case "timeout": return "读取超时"
            case "missing": return "未找到程序"
            case "unavailable": return "程序不可用"
            default: return "未提供版本"
            }
        }
    }

    public struct Account: Decodable, Sendable, Identifiable {
        public let id: String
        public let name: String
        public let current: Bool
        public let selectable: Bool
    }

    public struct Source: Decodable, Sendable, Identifiable {
        public let id: String
        public let name: String
        public let available: Bool
    }

    public let id: String
    public let name: String
    public let enabled: Bool
    public let controlled: Bool
    public let programId: String?
    public let accountId: String?
    public let sourceId: String?
    public let programs: [Program]
    public let accounts: [Account]
    public let supportsAccountManagement: Bool?
    public let sources: [Source]

    public var selection: ProviderEngineSelection {
        .init(enabled: enabled, programId: programId, accountId: accountId, sourceId: sourceId)
    }
}

public struct ProviderEngineSelection: Equatable, Sendable, Encodable {
    public var enabled: Bool?
    public var programId: String?
    public var accountId: String?
    public var sourceId: String?

    public func difference(from original: Self) -> Self {
        .init(enabled: enabled == original.enabled ? nil : enabled,
              programId: programId == original.programId ? nil : programId,
              accountId: accountId == original.accountId ? nil : accountId,
              sourceId: sourceId == original.sourceId ? nil : sourceId)
    }

    public func rebased(from original: Self, onto latest: Self) -> Self {
        let edits = difference(from: original)
        return .init(enabled: edits.enabled ?? latest.enabled, programId: edits.programId ?? latest.programId,
                     accountId: edits.accountId ?? latest.accountId, sourceId: edits.sourceId ?? latest.sourceId)
    }
}

public struct ProviderEngineChange: Encodable, Sendable {
    public let providerId: String
    public let before: ProviderEngineSelection
    public let values: ProviderEngineSelection

    public init(engine: ProviderEngine, selection: ProviderEngineSelection) {
        providerId = engine.id
        before = engine.selection
        values = selection.difference(from: before)
    }
}

public struct ProviderEngineCatalog: Decodable, Sendable {
    public struct Outcome: Decodable, Sendable {
        public let providerId: String
        public let field: String
        public let state: String
    }
    public let serverId: String
    public let defaultProviderId: String?
    public let engines: [ProviderEngine]
    public let outcomes: [Outcome]?
    public let pickedProgramId: String?
    public let message: String?
}

public struct ProviderQuotaOverview: Decodable, Sendable {
    public struct Period: Decodable, Sendable {
        public let start: Double?
        public let end: Double?
        public let remaining: Double?
        public let total: Double?
    }

    public struct Account: Decodable, Sendable, Identifiable {
        public let id: String
        public let name: String
        public let current: Bool
        public let state: String
        public let plan: String?
        public let period: Period?
        public let observedAt: Double?
        public let usage: ClientHostAccountUsage?
        public var observedDate: Date? { observedAt.map { Date(timeIntervalSince1970: $0 / 1000) } }
    }

    public struct Group: Decodable, Sendable, Identifiable {
        public let id: String
        public let name: String
        public let state: String
        public let accounts: [Account]
    }

    public let serverId: String
    public let groups: [Group]
}

public struct ClientProviderSettingsAPI: Sendable {
    private let transport: BackendTransport
    private let expectedHost: String?
    private let path = ["client", "v1", "provider-settings"]

    public init(transport: BackendTransport, expectedHost: String? = nil) {
        self.transport = transport
        self.expectedHost = expectedHost?.lowercased()
    }

    public func readEngines() async throws -> ProviderEngineCatalog {
        let result: ProviderEngineCatalog = try await perform(["engines"])
        try check(result.serverId)
        return result
    }

    public func addProgram(serverId: String, providerId: String, path: String) async throws -> ProviderEngineCatalog {
        try check(serverId)
        let input = ["serverId": serverId, "providerId": providerId, "path": path]
        let result: ProviderEngineCatalog = try await perform(["engines", "programs"], method: "POST",
            body: JSONEncoder().encode(input))
        guard result.serverId == serverId else { throw ClientConnectionError.outsideEndpoint }
        return result
    }

    public func draftUsage(provider: String, model: String?) async throws -> ClientHostSessionUsage? {
        let overview = try await readQuotaOverview()
        guard let group = overview.groups.first(where: { $0.id == provider }) else { return nil }
        let current = group.accounts.first(where: \.current)
        let usage = current?.usage
        let failed = group.state == "failed" || current?.state == "failed"
        // Account-wide snapshots are scoped by the host, provider group and current row.
        // Reject any conflicting scope before selecting a window for this draft's model.
        guard usage != nil || failed,
              usage?.provider == nil || usage?.provider == provider,
              usage?.model == nil || usage?.model == model else { return nil }
        let account = ClientHostAccountUsage(available: usage?.available, provider: provider, model: model,
            rateLimits: usage?.rateLimits, rateLimitsByLimitId: usage?.rateLimitsByLimitId,
            rateLimitResetCredits: usage?.rateLimitResetCredits)
        return .init(account: account, context: nil, accountFresh: false, accountLoadFailed: failed)
    }

    public func readTokenUsage(_ period: TokenUsagePeriod) async throws -> TokenUsageReport {
        let result: TokenUsageReport = try await perform(["token-usage", String(period.rawValue)])
        try check(result.serverId)
        try result.validate(period: period)
        return result
    }

    public func readQuotaOverview() async throws -> ProviderQuotaOverview {
        let result: ProviderQuotaOverview = try await perform(["quotas"])
        try check(result.serverId)
        return result
    }

    public func refreshQuota(serverId: String, providerId: String? = nil, accountId: String? = nil) async throws -> ProviderQuotaOverview {
        try check(serverId)
        var input = ["serverId": serverId]
        input["providerId"] = providerId
        input["accountId"] = accountId
        let result: ProviderQuotaOverview = try await perform(["quotas", "refresh"], method: "POST",
            body: JSONEncoder().encode(input))
        guard result.serverId == serverId else { throw ClientConnectionError.outsideEndpoint }
        return result
    }

    public func saveChanges(serverId: String, changes: [ProviderEngineChange]) async throws -> ProviderEngineCatalog {
        struct Input: Encodable {
            let serverId: String
            let changes: [ProviderEngineChange]
        }
        try check(serverId)
        let result: ProviderEngineCatalog = try await perform(["engines"], method: "PUT",
            body: JSONEncoder().encode(Input(serverId: serverId, changes: changes)))
        guard result.serverId == serverId else { throw ClientConnectionError.outsideEndpoint }
        return result
    }

    private func check(_ serverID: String) throws {
        guard !serverID.isEmpty, expectedHost == nil || expectedHost == serverID.lowercased() else {
            throw ClientConnectionError.outsideEndpoint
        }
    }

    private func perform<Result: Decodable & Sendable>(_ route: [String], method: String = "GET",
                                                       body: Data? = nil) async throws -> Result {
        var request = try transport.endpoint.request(path: path + route)
        request.httpMethod = method
        request.httpBody = body
        if body != nil { request.setValue("application/json", forHTTPHeaderField: "Content-Type") }
        let (data, _) = try await transport.data(for: request)
        return try JSONDecoder().decode(Result.self, from: data)
    }
}
