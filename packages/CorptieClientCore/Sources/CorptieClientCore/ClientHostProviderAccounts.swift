import Foundation

public enum ClientProviderAccountAction: Sendable {
    case discover
    case login(accountID: String?)
    case cancelLogin(String)
    case loginStatus(String)
    case rename(accountID: String, name: String)
    case delete(String)
    case importSource(kind: String, path: String, accountID: String?)

    fileprivate var body: [String: Any] {
        switch self {
        case .discover: return ["action": "discover"]
        case .login(let id):
            var fields = ["action": "login"]
            fields["accountId"] = id
            return fields
        case .cancelLogin(let id): return ["action": "cancelLogin", "loginId": id]
        case .loginStatus(let id): return ["action": "loginStatus", "loginId": id]
        case .rename(let id, let name): return ["action": "rename", "accountId": id, "name": name]
        case .delete(let id): return ["action": "delete", "accountId": id]
        case .importSource(let kind, let path, let id):
            var fields: [String: Any] = ["action": "import", "source": ["kind": kind, "path": path]]
            if let id { fields["accountId"] = id }
            return fields
        }
    }
}

public enum ClientHostProviderAccounts {
    public static func list<Response: Decodable & Sendable>(
        transport: BackendTransport, provider: String
    ) async throws -> Response {
        guard transport.endpoint.isLoopback else { throw ClientConnectionError.outsideEndpoint }
        let request = try transport.endpoint.request(path: ["providers", provider, "accounts"])
        let (data, _) = try await transport.data(for: request)
        return try JSONDecoder().decode(Response.self, from: data)
    }

    public static func perform<Response: Decodable & Sendable>(
        transport: BackendTransport, provider: String, action: ClientProviderAccountAction
    ) async throws -> Response {
        let endpoint = transport.endpoint
        guard endpoint.isLoopback else { throw ClientConnectionError.outsideEndpoint }
        var request = try endpoint.request(path: ["providers", provider, "accounts"])
        request.timeoutInterval = 60
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: action.body)
        let (data, _) = try await transport.data(for: request)
        return try JSONDecoder().decode(Response.self, from: data)
    }
}
