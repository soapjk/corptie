import Foundation

/// The request ID owns a desktop creation until its Session has a live route.
/// Older receipt servers only return a logical Session ID for retry.
public struct ClientDesktopCreation: Decodable, Sendable, Equatable {
    public let taskId: String?
    public let projectId: String?
    public let reservedSessionId: String?
    public let logicalSessionId: String?
    public let startupOperationId: String?
    public let status: String
    public let canRetry: Bool
    public let error: ClientTaskStartup.Failure?
    public let errorCode: String?
    private let canDiscard: Bool?
    private let unstarted: Bool?

    public var failedBeforeStartup: Bool {
        status == "failed" && unstarted == true && taskId != nil && projectId != nil
            && reservedSessionId == nil && startupOperationId == nil && logicalSessionId == nil
    }

    public var allowsDiscard: Bool {
        status == "failed" && canDiscard == true && taskId != nil && projectId != nil && logicalSessionId == nil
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
        guard (value.taskId == operationId && value.projectId == projectId)
                || (startup == nil && value.taskId == nil && value.projectId == nil && value.logicalSessionId != nil) else {
            throw ClientConnectionError.invalidResponse
        }
        return value
    }

    public func discard(_ creation: ClientDesktopCreation) async throws {
        guard creation.allowsDiscard, let taskId = creation.taskId, let projectId = creation.projectId else {
            throw ClientConnectionError.invalidResponse
        }
        let data = try await request(taskId, action: "discard", projectId: projectId,
                                     startup: creation.startupOperationId, reservation: creation.reservedSessionId)
        struct Receipt: Decodable {
            let deleted: Bool
            let taskId, projectId: String
            let startupOperationId, reservedSessionId: String?
        }
        let result = try JSONDecoder().decode(Receipt.self, from: data)
        guard result.deleted, result.taskId == taskId, result.projectId == projectId,
              result.startupOperationId == creation.startupOperationId, result.reservedSessionId == creation.reservedSessionId else {
            throw ClientConnectionError.invalidResponse
        }
    }
}
