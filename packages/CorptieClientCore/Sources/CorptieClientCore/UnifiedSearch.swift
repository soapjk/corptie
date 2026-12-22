import Foundation

public struct UnifiedSearchPage: Decodable, Sendable {
    public let schemaVersion: Int
    public let query: String
    public let indexState: String
    public let items: [UnifiedSearchHit]
    public let nextCursor: String?
}

public struct UnifiedSearchHit: Decodable, Identifiable, Equatable, Sendable {
    public let id: String
    public let kind: String
    public let resourceId: String
    public let title: String
    public let snippet: String
    public let createdAt: String
    public let projectId: String?
    public let sessionId: String?
    public let workerSessionId: String?
    public let messageId: String?
    public let projectTitle: String?
    public let taskTitle: String?
    public let archived: Bool
}

public struct ClientUnifiedSearchAPI: Sendable {
    private let transport: BackendTransport
    private let path: [String]
    public init(transport: BackendTransport, paired: Bool = true) {
        self.transport = transport
        path = paired ? ["client", "v1", "search"] : ["search"]
    }
    public func search(query: String, scope: String = "all", projectID: String? = nil,
                       cursor: String? = nil) async throws -> UnifiedSearchPage {
        var items = [URLQueryItem(name: "q", value: query), URLQueryItem(name: "scope", value: scope)]
        if let projectID { items.append(URLQueryItem(name: "projectId", value: projectID)) }
        if let cursor { items.append(URLQueryItem(name: "cursor", value: cursor)) }
        let request = try transport.endpoint.request(path: path, query: items)
        let (data, _) = try await transport.data(for: request)
        return try JSONDecoder().decode(UnifiedSearchPage.self, from: data)
    }
}
