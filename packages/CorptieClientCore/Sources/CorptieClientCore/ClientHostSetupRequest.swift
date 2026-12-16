import Foundation

public struct ClientHostSetupRequest: Sendable {
    private let path: [String]
    private let query: [URLQueryItem]
    private let body: Data?

    private init(_ path: [String], query: [URLQueryItem] = [], body: Data? = nil) {
        self.path = path
        self.query = query
        self.body = body
    }

    public static func status(launch: Bool = false) -> Self {
        Self(["first-run"], query: launch ? [.init(name: "view", value: "launch")] : [])
    }
    public static let health = Self(["health"])
    public static let complete = Self(["first-run", "complete"], body: Data("{}".utf8))
    public static func completeWithAssistant(language: String) throws -> Self {
        try command(["complete"], ["prepareAssistant": true, "language": language])
    }

    private static func command(_ path: [String], _ fields: [String: Any]) throws -> Self {
        try Self(["first-run"] + path, body: JSONSerialization.data(withJSONObject: fields))
    }

    public static func settings(_ providers: [[String: Any]]) throws -> Self {
        try command(["settings"], ["providers": providers])
    }
    public static func programs(provider: String) throws -> Self {
        try command(["programs"], ["providerId": provider])
    }
    public static func credentials(provider: String, kind: String, path: String) throws -> Self {
        try command(["credentials"], ["providerId": provider, "kind": kind, "path": path])
    }
    public static func check(provider: String, path: String, id: String, selectionMode: String?,
                             model: String?, environment: [String: String]?) throws -> Self {
        var fields: [String: Any] = ["providerId": provider, "path": path, "checkId": id]
        fields["selectionMode"] = selectionMode
        fields["model"] = model
        fields["environment"] = environment
        return try command(["check"], fields)
    }
    public static func cancelCheck(provider: String, id: String) throws -> Self {
        try command(["check", "cancel"], ["providerId": provider, "checkId": id])
    }

    public func perform<Response: Decodable & Sendable>(using transport: BackendTransport) async throws -> Response {
        guard transport.endpoint.isLoopback else { throw ClientConnectionError.outsideEndpoint }
        var request = try transport.endpoint.request(path: path, query: query)
        request.timeoutInterval = path == ["health"] ? 3 : 60
        if let body {
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = body
        }
        let (data, _) = try await transport.data(for: request)
        return try JSONDecoder().decode(Response.self, from: data)
    }
}
