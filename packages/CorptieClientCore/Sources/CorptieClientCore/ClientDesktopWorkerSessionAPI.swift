import Foundation

/// The desktop command surface is local. Paired devices use the authenticated
/// client gateway, which journals their commands separately.
public struct ClientDesktopWorkerSessionAPI: Sendable {
    private let transport: BackendTransport

    public init(transport: BackendTransport) throws {
        guard transport.endpoint.isLoopback, transport.workspaceScope == nil else {
            throw ClientConnectionError.outsideEndpoint
        }
        self.transport = transport
    }

    private func send(_ path: [String], method: String = "GET", body: Data? = nil,
                      query: [URLQueryItem] = [], source: String? = nil, creationID: String? = nil) async throws -> Data {
        var request = try transport.endpoint.request(path: path, query: query)
        request.httpMethod = method
        if let body {
            request.httpBody = body
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        if let source {
            request.setValue(try ClientSessionOwnershipContract.requireLogicalID(source),
                             forHTTPHeaderField: "X-Corptie-Logical-Session-Id")
        }
        if let creationID { request.setValue(creationID, forHTTPHeaderField: "X-Corptie-Operation-Id") }
        let (data, response) = try await transport.httpResponse(for: request)
        guard (200..<300).contains(response.statusCode) else {
            // A saved reservation is recoverable. Never encourage a duplicate creation.
            if let creationID, let saved = try? JSONDecoder().decode(SavedWorker.self, from: data),
               saved.workerSessionId == creationID {
                throw ClientServiceFailure(statusCode: response.statusCode, code: "WORKER_SESSION_SAVED")
            }
            throw BackendTransport.serviceFailure(data, status: response.statusCode)
        }
        return data
    }

    private struct SavedWorker: Decodable { let workerSessionId: String }

    private func owner(_ id: String?, _ path: String...) throws -> [String] {
        ["sessions", try ClientSessionOwnershipContract.requireLogicalID(id)] + path
    }

    private func worker(_ id: String) throws -> [String] {
        ["worker-sessions", try ClientSessionOwnershipContract.requireLogicalID(id)]
    }

    public func page(projectID: String?, cursor: String?) async throws -> Data {
        let path = (projectID.map { ["projects", $0] } ?? []) + ["worker-sessions"]
        var query = [URLQueryItem(name: "limit", value: "50"), URLQueryItem(name: "includeCompleted", value: "true")]
        if let cursor { query.append(URLQueryItem(name: "cursor", value: cursor)) }
        return try await send(path, query: query)
    }

    public func detail(_ id: String) async throws -> Data {
        try await send(worker(id))
    }

    public func snapshots(_ id: String) async throws -> Data {
        try await send(worker(id) + ["snapshots"])
    }

    public func update(_ id: String?, changes: ClientWorkerSessionUpdate) async throws -> Data {
        try await send(owner(id, "management"), method: "PATCH", body: JSONEncoder().encode(changes))
    }

    public func archive(_ id: String?, archived: Bool) async throws -> Data {
        try await send(owner(id, "actions", "archive"), method: "POST",
                       body: JSONEncoder().encode(ClientWorkerSessionArchive(archived: archived)))
    }

    public func restart(_ id: String) async throws {
        let key = "task-restart:" + UUID().uuidString.lowercased()
        _ = try await send(worker(id) + ["restart"], method: "POST", body: JSONEncoder().encode(["idempotencyKey": key]))
    }

    public func inspectDeletion(_ id: String?) async throws -> Data {
        try await send(owner(id, "deletion"))
    }

    public func delete(_ id: String?, expectedWorkerSessionID: String, projectID: String, force: Bool,
                       deleteWorktree: Bool, artifactDisposition: String, options: ClientWorkerSessionDeletionOptions) async throws -> Data {
        struct Deletion: Encodable {
            let expectedWorkerSessionId, expectedProjectId, mode, artifactDisposition, idempotencyKey: String
            let acknowledgeDataLoss: Bool?
            let deleteWorktree, stopRunning, cancelStartup, cancelIntegration: Bool
            let selection: ClientDeletionSelection
        }
        let path = try owner(id, "actions", "delete")
        guard let selection = options.selection, id == expectedWorkerSessionID, !projectID.isEmpty,
              selection.workerSessionId == expectedWorkerSessionID, selection.projectId == projectID
        else { throw ClientConnectionError.invalidResponse }
        let body = Deletion(expectedWorkerSessionId: expectedWorkerSessionID, expectedProjectId: projectID,
            mode: force ? "force" : "safe", artifactDisposition: artifactDisposition,
            idempotencyKey: "task-delete:\(expectedWorkerSessionID):\(UUID().uuidString)",
            acknowledgeDataLoss: force ? true : nil, deleteWorktree: deleteWorktree, stopRunning: options.stopRunning,
            cancelStartup: options.cancelStartup, cancelIntegration: options.cancelIntegration, selection: selection)
        return try await send(path, method: "POST", body: JSONEncoder().encode(body))
    }

    public func deletionProgress(_ operationID: String) async throws -> Data {
        try await send(["worker-session-deletion-operations", operationID])
    }

    public func restore(_ id: String?) async throws -> Data {
        try await send(owner(id, "actions", "restore"), method: "POST", body: Data("{}".utf8))
    }

    public func worktree(_ id: String?) async throws -> Data {
        try await send(owner(id, "worktree"))
    }

    public func reclaimWorktree(_ id: String?) async throws -> Data {
        try await send(owner(id, "worktree", "reclaim"), method: "POST", body: Data("{}".utf8))
    }

    public func rejectAcceptance(_ id: String?) async throws -> Data {
        try await send(owner(id, "reject-acceptance"), method: "POST", body: JSONEncoder().encode(["rejected": true]))
    }

    public func assess(_ id: String?, assessment: some Encodable & Sendable) async throws -> Data {
        try await send(owner(id, "acceptance-assessment"), method: "PUT", body: JSONEncoder().encode(assessment))
    }

    public func revise(_ id: String?, revision: Int, sourceSessionID: String, title: String,
                       summary: String, sourceMessageID: String?) async throws -> Data {
        struct Revision: Encodable {
            let expectedRevision: Int
            let createdBySessionId, executionSummary: String
            let next: [String: String]
            let sourceMessageId: String?
        }
        let body = Revision(expectedRevision: revision, createdBySessionId: sourceSessionID,
                            executionSummary: summary, next: ["title": title], sourceMessageId: sourceMessageID)
        return try await send(owner(id, "revisions"), method: "POST", body: JSONEncoder().encode(body))
    }

    public func create(_ input: ClientWorkerSessionCreation, sourceSessionID: String?) async throws -> Data {
        guard let sourceSessionID else {
            return try await send(["desktop", "worker-sessions", "create"], method: "POST",
                                  body: JSONEncoder().encode(input.directUserRequest), creationID: input.requestId)
        }
        struct Creation: Encodable {
            let input: ClientWorkerSessionCreation
            let sourceSessionId: String
            enum Keys: CodingKey { case sourceSessionId }
            func encode(to encoder: Encoder) throws {
                try input.directUserRequest.encode(to: encoder)
                var values = encoder.container(keyedBy: Keys.self)
                try values.encode(sourceSessionId, forKey: .sourceSessionId)
            }
        }
        let body = Creation(input: input, sourceSessionId: sourceSessionID)
        return try await send(["worker-sessions"], method: "POST", body: JSONEncoder().encode(body),
                              source: sourceSessionID, creationID: input.requestId)
    }

    public func start(_ id: String, sourceSessionID: String, command: some Encodable & Sendable) async throws -> Data {
        try await send(worker(id) + ["start"], method: "POST", body: JSONEncoder().encode(command), source: sourceSessionID)
    }
}
