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

public struct ClientFoundationModelAPI: Sendable {
    private let endpoint: URL
    private let session: URLSession

    public init(baseURL: URL, session: URLSession = .shared) {
        endpoint = baseURL.appending(path: "settings/foundation-model")
        self.session = session
    }

    public func configuration() async throws -> FoundationModelConfiguration {
        try await perform(URLRequest(url: endpoint))
    }

    /// nil retains the saved credential, an empty string clears it.
    public func save(_ configuration: FoundationModelConfiguration, apiKey: String?) async throws -> FoundationModelConfiguration {
        let encoded = try JSONEncoder().encode(configuration)
        guard var body = try JSONSerialization.jsonObject(with: encoded) as? [String: Any] else {
            throw ClientConnectionError.invalidResponse
        }
        body["apiKey"] = apiKey
        var request = URLRequest(url: endpoint)
        request.httpMethod = "PUT"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        return try await perform(request)
    }

    private func perform(_ request: URLRequest) async throws -> FoundationModelConfiguration {
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw ClientConnectionError.invalidResponse }
        guard http.statusCode == 200 else { throw ClientConnectionError.httpStatus(http.statusCode) }
        return try JSONDecoder().decode(FoundationModelConfiguration.self, from: data)
    }
}
