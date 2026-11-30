import Foundation

public enum ClientHostSessionSetting: Sendable {
    case model(String)
    case reasoning(String)
    case permissions(sandbox: String, approvalPolicy: String)
    case serviceTier(String)

    public func apply<Response: Decodable & Sendable>(to sessionID: String, using transport: BackendTransport) async throws -> Response {
        guard transport.endpoint.isLoopback else { throw ClientConnectionError.outsideEndpoint }
        let route: String
        let fields: [String: String]
        switch self {
        case .model(let id):
            route = "model"
            fields = ["model": id]
        case .reasoning(let level):
            route = "reasoning"
            fields = ["reasoningLevel": level]
        case .permissions(let sandbox, let policy):
            route = "permissions"
            fields = ["sandbox": sandbox, "approvalPolicy": policy]
        case .serviceTier(let id):
            route = "service-tier"
            fields = ["serviceTier": id]
        }
        var request = try transport.endpoint.request(path: ["sessions", sessionID, route])
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(fields)
        let (data, _) = try await transport.data(for: request)
        return try JSONDecoder().decode(Response.self, from: data)
    }
}
