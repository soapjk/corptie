import Foundation

public struct FoundationModelConfiguration: Codable, Equatable, Sendable {
    public init() {}
    public var mode = "default"
    public var providerId = ""
    public var model = ""
    public var reasoning = ""
    public var baseURL = ""
    public var hasApiKey = false
}

struct FoundationSettings: Decodable, Sendable {
    let serverId: String
    let revision: String
    let readOnly: Bool
    let canEditAPI: Bool
    let refreshFailed: Bool?
    let value: FoundationModelConfiguration
}

struct ClientFoundationModelAPI: Sendable {
    let transport: BackendTransport
    func configuration() async throws -> FoundationSettings { try await perform(nil) }

    /// nil retains the credential on its current origin. An empty string clears it.
    func save(_ configuration: FoundationModelConfiguration, before: FoundationSettings, apiKey: String?) async throws -> FoundationSettings {
        struct Body: Encodable {
            let serverId: String
            let revision: String
            let value: [String: String]
            let apiKey: String?
        }
        let input = Body(serverId: before.serverId, revision: before.revision,
            value: ["mode": configuration.mode, "providerId": configuration.providerId, "model": configuration.model,
                    "reasoning": configuration.reasoning, "baseURL": configuration.baseURL], apiKey: apiKey)
        return try await perform(JSONEncoder().encode(input))
    }

    private func perform(_ body: Data?) async throws -> FoundationSettings {
        var request = try transport.endpoint.request(path: ["client", "v1", "provider-settings", "foundation-model"])
        if let body {
            request.httpMethod = "PUT"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = body
        }
        let (data, _) = try await transport.data(for: request)
        return try JSONDecoder().decode(FoundationSettings.self, from: data)
    }
}
