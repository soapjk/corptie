import Foundation

public struct ClientSessionStartup: Codable, Sendable, Equatable {
    public struct Failure: Codable, Sendable, Equatable {
        public let code: String
        public let retryable: Bool
    }
    public struct CleanupFailure: Codable, Sendable, Equatable {
        public let phase: String
        public let code: String?
        public var reasonKey: String {
            switch (phase, code) {
            case ("compensate_session", "EPERM"): "清理原会话时权限不足。"
            case ("compensate_worktree", "NOT_MERGED_INTO_MAIN"): "回收工作树时，分支尚未合入主分支。"
            case ("compensate_session", _): "原会话清理尚未完成。"
            default: "工作树清理尚未完成。"
            }
        }
    }
    public let cleanupFailure: CleanupFailure?
    public struct Cleanup: Codable, Sendable, Equatable {
        public let operationId: String
        public let state: String
        public let errorCode: String?
        public let retryable: Bool
        public var statusTitle: String {
            switch state {
            case "succeeded": "创建失败，已清理"
            case "failed": "创建失败，清理受阻"
            default: "创建失败，正在清理"
            }
        }
    }
    public let cleanup: Cleanup?
    public var logicalSessionId: String? = nil
    public let workerSessionId: String
    public let projectId: String
    public let parentWorkerSessionId: String?
    public let status: String
    public let phase: String?
    public let startupOperationId: String?
    public let sessionId: String?
    public let canRetry: Bool
    public let error: Failure?

    public var reasonKey: String {
        Self.failureReasonKey(error?.code)
    }
    public static func failureReasonKey(_ code: String?) -> String {
        switch code {
        case "PARENT_WORKTREE_DIRTY": "父任务工作区存在未提交改动，请先提交或处理，再重试启动。"
        case "TASK_HIERARCHY_BUSY": "父分支正在执行任务或 Git 操作，请处理完成后重试。"
        case "PARENT_WORKTREE_REQUIRED", "TASK_DELIVERY_BINDING_CHANGED": "父任务工作区不可用或绑定已改变，需要先恢复父任务。"
        case "TASK_PARENT_INVALID", "TASK_PARENT_UNAVAILABLE": "父任务不可用，不能重试启动。"
        case "TASK_PARENT_VERSION_CONFLICT": "旧服务仍要求父任务版本，请更新服务后重试。"
        case "TASK_HIERARCHY_CHANGED": "任务层级已变化，请重新检查当前操作。"
        case "START_WORKTREE_PREPARATION_FAILED": "准备工作区失败，请检查本机 Git 与工作区路径后重试。"
        default: "会话启动失败，请核对错误代码和启动记录。"
        }
    }
}

/// Exact-operation retry; no automatic mutation retry or polling.
public struct ClientSessionStartupAPI: Sendable {
    public enum Route: Sendable { case desktop, paired }
    private let transport: BackendTransport
    private let route: Route
    private let logicalSessionID: String?
    private let sourceSessionId: String?
    public init(transport: BackendTransport, route: Route, sourceSessionId: String? = nil, logicalSessionID: String? = nil) {
        self.transport = transport; self.route = route; self.sourceSessionId = sourceSessionId; self.logicalSessionID = logicalSessionID
    }
    private func target(_ workerSessionId: String) throws -> String {
        guard logicalSessionID == nil || logicalSessionID == workerSessionId else {
            throw ClientConnectionError.invalidResponse
        }
        return try ClientSessionOwnershipContract.requireLogicalID(workerSessionId)
    }

    private func path(_ workerSessionId: String, operation: String) throws -> [String] {
        let prefix = route == .paired ? ["client", "v1"] : []
        return prefix + ["sessions", try target(workerSessionId), operation]
    }

    public func status(workerSessionId: String) async throws -> ClientSessionStartup {
        try await request(workerSessionId: workerSessionId, operation: nil)
    }
    public func deliveryStatus(workerSessionId: String) async throws -> ClientChildDeliveryStatus {
        let request = try transport.endpoint.request(path: path(workerSessionId, operation: "child-delivery"))
        let (data, _) = try await transport.data(for: request)
        let result = try JSONDecoder().decode(ClientChildDeliveryStatus.self, from: data)
        guard result.workerSessionId == workerSessionId else { throw ClientConnectionError.invalidResponse }
        return result
    }
    public func requestReclamation(workerSessionId: String, preserving startup: (id: String, operation: String)? = nil) async throws -> String {
        var request = try transport.endpoint.request(path: path(workerSessionId, operation: "child-delivery"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(startup.map { ["action":"preserve_worktrees","startupId":$0.id,"operationId":$0.operation] } ?? ["action":"request_reclamation"])
        let (data, _) = try await transport.data(for: request)
        struct Receipt: Decodable { let batchId: String?; let operationId: String?; let workerSessionId: String }
        let receipt = try JSONDecoder().decode(Receipt.self, from: data)
        guard receipt.workerSessionId == workerSessionId else { throw ClientConnectionError.invalidResponse }
        return receipt.batchId ?? receipt.operationId ?? receipt.workerSessionId
    }
    public func retry(workerSessionId: String, startupOperationId: String) async throws -> ClientSessionStartup {
        try await request(workerSessionId: workerSessionId, operation: startupOperationId)
    }
    private func request(workerSessionId: String, operation: String?) async throws -> ClientSessionStartup {
        var request: URLRequest
        var fields: [String: String] = [:]
        if route == .paired, let sourceSessionId, !sourceSessionId.isEmpty {
            // A conversation-created child has a distinct, authenticated source.
            let worker = try target(workerSessionId)
            let query = operation == nil ? [URLQueryItem(name: "workerSessionId", value: worker)] : []
            request = try transport.endpoint.request(path: ["client", "v1", "sessions", sourceSessionId, "session-startup"], query: query)
            fields["workerSessionId"] = worker
        } else {
            // Direct desktop and project creation authenticate the user/device
            // via the original creation receipt. No Session actor is supplied.
            request = try transport.endpoint.request(path: path(workerSessionId, operation: "startup-recovery"))
        }
        if let operation {
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            fields["startupOperationId"] = operation
            request.httpBody = try JSONEncoder().encode(fields)
        }
        let (data, _) = try await transport.data(for: request)
        let value = try JSONDecoder().decode(ClientSessionStartup.self, from: data)
        guard value.workerSessionId == workerSessionId, value.logicalSessionId == nil || value.logicalSessionId == workerSessionId else {
            throw ClientConnectionError.invalidResponse
        }
        return value
    }
}

extension ClientSessionStartup {
    private enum CodingKeys: String, CodingKey {
        case logicalSessionId, workerSessionId, projectId, parentWorkerSessionId, status, phase, startupOperationId
        case sessionId, canRetry, error, cleanupFailure, cleanup
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        logicalSessionId = try values.decodeIfPresent(String.self, forKey: .logicalSessionId)
        workerSessionId = try values.decode(String.self, forKey: .workerSessionId)
        projectId = try values.decode(String.self, forKey: .projectId)
        parentWorkerSessionId = try values.decodeIfPresent(String.self, forKey: .parentWorkerSessionId)
        status = try values.decode(String.self, forKey: .status)
        phase = try values.decodeIfPresent(String.self, forKey: .phase)
        startupOperationId = try values.decodeIfPresent(String.self, forKey: .startupOperationId)
        sessionId = try values.decodeIfPresent(String.self, forKey: .sessionId)
        cleanup = try values.decodeIfPresent(Cleanup.self, forKey: .cleanup)
        canRetry = try values.decode(Bool.self, forKey: .canRetry)
        error = try values.decodeIfPresent(Failure.self, forKey: .error)
        cleanupFailure = try values.decodeIfPresent(CleanupFailure.self, forKey: .cleanupFailure)
    }
}
