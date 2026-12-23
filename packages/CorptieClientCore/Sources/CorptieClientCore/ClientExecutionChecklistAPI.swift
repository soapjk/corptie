import Foundation

public struct ExecutionChecklistCommand: Encodable, Sendable {
    public var action: String
    public let planId: String
    public let expectedRevision: Int
    public var operationId: String
    public var itemId: String?
    public var text: String?
    public var condition: String?
    public var status: String?
    public var reason: String?
    public var position: Int?
    public var itemIds: [String]?
    public var workerSessionId: String?
    public var dispatchId: String?
    public init(action: String, planID: String, revision: Int, itemID: String? = nil, text: String? = nil,
                condition: String? = nil, status: String? = nil, reason: String? = nil, position: Int? = nil, itemIDs: [String]? = nil, workerSessionID: String? = nil, dispatchID: String? = nil) {
        self.action = action; planId = planID; expectedRevision = revision; operationId = UUID().uuidString
        itemId = itemID; self.text = text; self.condition = condition; self.status = status
        self.reason = reason; self.position = position
        self.itemIds = itemIDs; self.workerSessionId = workerSessionID; self.dispatchId = dispatchID
    }
}

public struct ClientExecutionChecklistAPI: Sendable {
    public struct Response: Decodable, Sendable {
        public let checklist: ConversationExecutionPlan?
        public let writesAllowed: Bool?
        public var logicalSessionId: String? = nil

        fileprivate func validated(owner: String, planID: String?) throws -> Self {
            guard logicalSessionId == nil || logicalSessionId == owner else { throw ClientConnectionError.invalidResponse }
            if let checklist {
                guard checklist.logicalSessionId == owner, planID == nil || checklist.planId == planID
                else { throw ClientConnectionError.invalidResponse }
            }
            return self
        }
    }
    private let transport: BackendTransport
    private let route: ClientDetailAPI.Route
    public init(transport: BackendTransport, route: ClientDetailAPI.Route = .desktop) { self.transport = transport; self.route = route }
    private var prefix: [String] { route == .desktop ? [] : ["client", "v1"] }
    public func read(logicalSessionID: String?, planID: String? = nil) async throws -> Response {
        let owner = try ClientSessionOwnershipContract.requireLogicalID(logicalSessionID)
        let request = try transport.endpoint.request(path: prefix + ["sessions", owner, "execution-checklist"], query: planID.map { [URLQueryItem(name: "planId", value: $0)] } ?? [])
        let (data, _) = try await transport.data(for: request)
        return try JSONDecoder().decode(Response.self, from: data).validated(owner: owner, planID: planID)
    }
    public func update(logicalSessionID: String?, command: ExecutionChecklistCommand) async throws -> Response {
        let owner = try ClientSessionOwnershipContract.requireLogicalID(logicalSessionID)
        var request = try transport.endpoint.request(path: prefix + ["sessions", owner, "execution-checklist"])
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(command)
        let (data, _) = try await transport.data(for: request)
        return try JSONDecoder().decode(Response.self, from: data).validated(owner: owner, planID: command.planId)
    }
}
