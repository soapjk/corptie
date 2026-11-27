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
    public let taskId: String?
    public let messageId: String?
    public let projectTitle: String?
    public let taskTitle: String?
    public let archived: Bool
}

public struct ClientUnifiedSearchAPI: Sendable {
    private let transport: BackendTransport
    public init(transport: BackendTransport) { self.transport = transport }
    public func search(query: String, scope: String = "all", projectID: String? = nil,
                       cursor: String? = nil) async throws -> UnifiedSearchPage {
        var items = [URLQueryItem(name: "q", value: query), URLQueryItem(name: "scope", value: scope)]
        if let projectID { items.append(URLQueryItem(name: "projectId", value: projectID)) }
        if let cursor { items.append(URLQueryItem(name: "cursor", value: cursor)) }
        let request = try transport.endpoint.request(path: ["client", "v1", "search"], query: items)
        let (data, _) = try await transport.data(for: request)
        return try JSONDecoder().decode(UnifiedSearchPage.self, from: data)
    }
}

extension UnifiedSearchHit {
    private enum CodingKeys: String, CodingKey {
        case id, kind, resourceId, title, snippet, createdAt
        case projectId, sessionId, taskId, messageId, projectTitle, taskTitle
        case archived
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        let wireKind = try values.decode(String.self, forKey: .kind)
        kind = wireKind == "work" ? "project" : wireKind
        resourceId = try values.decode(String.self, forKey: .resourceId)
        title = try values.decode(String.self, forKey: .title)
        snippet = try values.decode(String.self, forKey: .snippet)
        createdAt = try values.decode(String.self, forKey: .createdAt)
        projectId = try values.contains(.projectId)
            ? values.decodeIfPresent(String.self, forKey: .projectId)
            : decoder.container(keyedBy: LegacyProjectKey.self).decodeIfPresent(String.self, forKey: .workId)
        sessionId = try values.decodeIfPresent(String.self, forKey: .sessionId)
        taskId = try values.decodeIfPresent(String.self, forKey: .taskId)
        messageId = try values.decodeIfPresent(String.self, forKey: .messageId)
        projectTitle = try values.contains(.projectTitle)
            ? values.decodeIfPresent(String.self, forKey: .projectTitle)
            : decoder.container(keyedBy: LegacyProjectKey.self).decodeIfPresent(String.self, forKey: .workTitle)
        taskTitle = try values.decodeIfPresent(String.self, forKey: .taskTitle)
        archived = try values.decode(Bool.self, forKey: .archived)
    }
}
