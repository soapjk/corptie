import Foundation

public struct SessionForkSelection: Identifiable, Sendable {
    public let sessionID: String
    public let itemID: String
    public init(sessionID: String, itemID: String) { self.sessionID = sessionID; self.itemID = itemID }
    public var id: String { "\(sessionID):\(itemID)" }
}

public struct SessionForkPreview: Decodable, Sendable {
    public let schemaVersion: Int
    public let sourceSessionId: String
    public let sourceItemId: String
    public let sourceBindingId: String
    public let kind: String
    public let suggestedTitle: String
    public let projectName: String?
    public let agentName: String?
    public let providerName: String
    public let model: String?
    public let reasoningLevel: String?
    public let sourceSessionTitle: String
    public let sourceTurnNumber: Int
    public let sourceExcerpt: String
    public let priority: String
    public let hasWorktree: Bool

}

public struct ClientSessionForkAPI: Sendable {
    private let transport: BackendTransport
    private let route: ClientDetailAPI.Route

    public init(transport: BackendTransport, route: ClientDetailAPI.Route) {
        self.transport = transport
        self.route = route
    }

    public static func isForkPoint(type: String, role: String?, turnStatus: String?) -> Bool {
        type == "agentMessage" && role == "final_answer" &&
            ["complete", "completed", "interrupted", "cancelled", "failed"].contains(turnStatus ?? "")
    }

    private func path(_ selection: SessionForkSelection) -> [String] {
        (route == .desktop ? [] : ["client", "v1"]) + ["sessions", selection.sessionID, "fork"]
    }

    public func preview(_ selection: SessionForkSelection) async throws -> SessionForkPreview {
        let request = try transport.endpoint.request(path: path(selection), query: [.init(name: "itemId", value: selection.itemID)])
        let (data, _) = try await transport.data(for: request)
        let preview = try JSONDecoder().decode(SessionForkPreview.self, from: data)
        guard preview.schemaVersion == 1, preview.sourceSessionId == selection.sessionID,
              preview.sourceItemId == selection.itemID, !preview.sourceBindingId.isEmpty else {
            throw ClientConnectionError.invalidResponse
        }
        return preview
    }

    public func create<Result: Decodable>(_ selection: SessionForkSelection, requestID: String, sourceBindingID: String,
                                          title: String, priority: String, returning: Result.Type) async throws -> Result {
        var request = try transport.endpoint.request(path: path(selection))
        request.httpMethod = "POST"
        request.timeoutInterval = 180
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(["requestId": requestID, "itemId": selection.itemID,
            "sourceBindingId": sourceBindingID, "title": title, "priority": priority])
        let (data, _) = try await transport.data(for: request)
        let result = try JSONDecoder().decode(Result.self, from: data)
        if let created = result as? Created, created.sessionID.isEmpty || created.sessionID == selection.sessionID {
            throw ClientConnectionError.invalidResponse
        }
        return result
    }

    public struct Created: Decodable, Sendable {
        public let sessionID: String
    }
}
