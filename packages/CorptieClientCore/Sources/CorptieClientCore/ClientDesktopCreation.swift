import Foundation

/// The request ID owns a desktop creation until its Session has a live route.
/// Older receipt servers only return a logical Session ID for retry.
public struct ClientDesktopCreation: Decodable, Sendable, Equatable {
    public let workerSessionId: String?
    public let projectId: String?
    public let reservedSessionId: String?
    public let logicalSessionId: String?
    public let startupOperationId: String?
    public let status: String
    public let canRetry: Bool
    public let error: ClientSessionStartup.Failure?
    public let errorCode: String?
    private let canDiscard: Bool?
    private let unstarted: Bool?

    public var failedBeforeStartup: Bool {
        status == "failed" && unstarted == true && workerSessionId != nil && projectId != nil
            && reservedSessionId == nil && startupOperationId == nil && (logicalSessionId == nil || logicalSessionId == workerSessionId)
    }

    public var allowsDiscard: Bool {
        status == "failed" && canDiscard == true && workerSessionId != nil && projectId != nil
            && (logicalSessionId == nil || logicalSessionId == workerSessionId)
            && reservedSessionId?.isEmpty == false && startupOperationId?.isEmpty == false
    }
}

public struct ClientDesktopCreationAPI: Sendable {
    private let transport: BackendTransport

    public init(transport: BackendTransport) {
        self.transport = transport
    }

    private func request(_ id: String, action: String? = nil, projectId: String? = nil,
                         startup: String? = nil, reservation: String? = nil) async throws -> Data {
        guard transport.endpoint.isLoopback, transport.workspaceScope == nil else {
            throw ClientConnectionError.invalidEndpoint
        }
        var request = try transport.endpoint.request(path: ["desktop", "creation-operations", id])
        if let action {
            request.httpMethod = "POST"
            request.timeoutInterval = 300
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONEncoder().encode([
                "action": action, "projectId": projectId, "startupOperationId": startup,
                "reservedSessionId": reservation
            ].compactMapValues { $0 })
        }
        return try await transport.data(for: request).0
    }

    public func status(operationId: String, projectId: String, retrying startup: String? = nil) async throws -> ClientDesktopCreation {
        let data = try await request(operationId, action: startup == nil ? nil : "retry", projectId: projectId, startup: startup)
        let value = try JSONDecoder().decode(ClientDesktopCreation.self, from: data)
        guard (value.workerSessionId == operationId && value.projectId == projectId
                && (value.logicalSessionId == nil || value.logicalSessionId == operationId))
                || (startup == nil && value.workerSessionId == nil && value.projectId == nil && value.logicalSessionId == operationId) else {
            throw ClientConnectionError.invalidResponse
        }
        return value
    }

    public func discard(_ creation: ClientDesktopCreation) async throws {
        guard creation.allowsDiscard, let workerSessionId = creation.workerSessionId, let projectId = creation.projectId else {
            throw ClientConnectionError.invalidResponse
        }
        let data = try await request(workerSessionId, action: "discard", projectId: projectId,
                                     startup: creation.startupOperationId, reservation: creation.reservedSessionId)
        struct Receipt: Decodable {
            let deleted: Bool
            let workerSessionId, projectId: String
            let startupOperationId, reservedSessionId: String?
        }
        let result = try JSONDecoder().decode(Receipt.self, from: data)
        guard result.deleted, result.workerSessionId == workerSessionId, result.projectId == projectId,
              result.startupOperationId == creation.startupOperationId, result.reservedSessionId == creation.reservedSessionId else {
            throw ClientConnectionError.invalidResponse
        }
    }
}
