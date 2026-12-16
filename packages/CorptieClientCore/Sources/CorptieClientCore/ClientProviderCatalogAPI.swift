import Foundation

public struct ClientProviderModels: Decodable, Sendable {
    public init(currentModel: String?, currentReasoningLevel: String?, catalog: [ClientCatalogModel]) {
        self.currentModel = currentModel
        self.currentReasoningLevel = currentReasoningLevel
        models = catalog
    }

    public init(currentModel: String?, currentReasoningLevel: String?, models: [ClientComposerConfiguration.Model]) {
        self.currentModel = currentModel
        self.currentReasoningLevel = currentReasoningLevel
        self.models = models.map { ClientCatalogModel(id: $0.id, name: $0.name, description: nil,
            defaultReasoningLevel: $0.defaultReasoningLevel, reasoningLevels: $0.reasoningLevels, serviceTiers: $0.serviceTiers) }
    }

    public let currentModel: String?
    public let currentReasoningLevel: String?
    public let models: [ClientCatalogModel]
}

public struct ClientCatalogModel: Identifiable, Decodable, Equatable, Sendable {
    public let id: String
    public let name: String
    public let description: String?
    public let defaultReasoningLevel: String?
    public let reasoningLevels: [String]?
    public let serviceTiers: [ClientModelServiceTier]?
    public init(id: String, name: String, description: String?, defaultReasoningLevel: String?,
                reasoningLevels: [String]?, serviceTiers: [ClientModelServiceTier]?) {
        self.id = id
        self.name = name
        self.description = description
        self.defaultReasoningLevel = defaultReasoningLevel
        self.reasoningLevels = reasoningLevels
        self.serviceTiers = serviceTiers
    }
}

public struct ClientModelServiceTier: Decodable, Equatable, Sendable {
    public let id: String
    public let name: String

    public init(id: String, name: String) {
        self.id = id
        self.name = name
    }
}

/// Only the advertised tier ID is shared across sessions. The current choice
/// and permission to change it always belong to the active session.
public struct ComposerServiceTier: Equatable, Sendable {
    public let isOn: Bool
    public let available: Bool
    public let reason: String?
    private let advertisedID: String?

    public init?(tiers: [ClientModelServiceTier]?, current: String?, available: Bool, reason: String? = nil) {
        let id = Self.fastID(tiers)
        let enabled = Self.isFast(current)
        // If the catalog changes, keep an explicit way back to standard speed.
        guard reason != "CAPABILITY_UNSUPPORTED", id != nil || enabled else { return nil }
        self.advertisedID = id
        self.isOn = enabled
        self.available = available
        self.reason = reason
    }

    public func selection(enabled: Bool) -> String? {
        guard available, isOn != enabled else { return nil }
        return enabled ? advertisedID : "default"
    }

    public static func fastID(_ tiers: [ClientModelServiceTier]?) -> String? {
        tiers?.first(where: { $0.id == "fast" })?.id
            ?? tiers?.first(where: { $0.id == "priority" })?.id
    }

    public static func isFast(_ tier: String?) -> Bool { tier == "fast" || tier == "priority" }
}

public struct ClientCatalogProvider: Identifiable, Decodable, Equatable, Sendable {
    public init(sessionProvider: ClientSessionCapabilities.Workspace.Provider) {
        id = sessionProvider.id
        displayName = sessionProvider.name
        executionEnabled = sessionProvider.available
        transport = "workspace"
        aliases = []
        capabilities = sessionProvider.capabilities
        runtime = .init(lifecycle: "managed")
        configuration = .init(fields: [])
    }

    public init(workspaceProvider id: String, name: String, available: Bool, models: Bool,
                reasoning: Bool? = nil, serviceTier: Bool = false, accountUsage: Bool = false,
                permissions: Bool = false) {
        self.id = id
        displayName = name
        executionEnabled = available
        transport = "workspace"
        aliases = []
        var features = ["session.create"]
        if models { features += ["configuration.model.list", "configuration.model.switch"] }
        if reasoning ?? models { features.append("configuration.reasoning.switch") }
        if serviceTier { features.append("configuration.serviceTier.switch") }
        if accountUsage { features.append("usage.account.read") }
        if permissions { features.append("configuration.permissions.update") }
        capabilities = features
        runtime = .init(lifecycle: "managed")
        configuration = .init(fields: [])
    }

    public var executionEnabled: Bool? = nil
    public var isExecutionEnabled: Bool { executionEnabled != false }
    public let id: String
    public let displayName: String
    public let transport: String
    public let aliases: [String]
    public let capabilities: [String]
    public let runtime: ClientCatalogRuntime
    public let configuration: ClientCatalogConfiguration

    public func supports(_ capability: String) -> Bool {
        capabilities.contains(capability)
    }

    public func matches(_ providerIdentity: String?) -> Bool {
        guard let providerIdentity else { return false }
        let normalized = providerIdentity.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !normalized.isEmpty else { return false }
        return id.lowercased() == normalized
            || aliases.contains(where: { $0.lowercased() == normalized })
    }
}

public struct ClientCatalogRuntime: Decodable, Equatable, Sendable {
    public let lifecycle: String
}

public struct ClientCatalogConfiguration: Decodable, Equatable, Sendable {
    public let fields: [ClientCatalogField]
}

public struct ClientCatalogField: Identifiable, Decodable, Equatable, Sendable {
    public let id: String
    public let type: String
    public let label: String?
    public let required: Bool?
    public let defaultValue: String?
}

public struct ClientProviderDirectory: Decodable, Sendable {
    public let defaultProviderId: String?
    public let registryDefaultProviderId: String?
    public let providers: [ClientCatalogProvider]
}

public struct ClientProviderCatalogAPI: Sendable {
    private let baseURL: URL
    private let urlSession: URLSession
    private let directoryReads = ClientSharedRead<String, ClientProviderDirectory>()
    private let modelReads = ClientSharedRead<URL, ClientProviderModels>()

    public init(baseURL: URL, urlSession: URLSession = .shared) {
        self.baseURL = baseURL
        self.urlSession = urlSession
    }

    public func providers() async throws -> ClientProviderDirectory {
        try await directoryReads.value(for: "providers") {
            try await self.read(self.baseURL.appending(path: "providers"))
        }
    }

    public func models(for provider: String, forceRefresh: Bool) async throws -> ClientProviderModels {
        var components = URLComponents(
            url: baseURL.appending(path: "providers/\(provider)/models"),
            resolvingAgainstBaseURL: false
        )!
        if forceRefresh {
            components.queryItems = [URLQueryItem(name: "refresh", value: "true")]
        }
        guard let url = components.url else { throw URLError(.badURL) }
        return try await modelReads.value(for: url) { try await self.read(url) }
    }

    private func read<Response: Decodable & Sendable>(_ url: URL) async throws -> Response {
        let (data, response) = try await urlSession.data(from: url)
        guard let http = response as? HTTPURLResponse, http.statusCode == 200 else {
            throw URLError(.badServerResponse)
        }
        return try JSONDecoder().decode(Response.self, from: data)
    }
}
