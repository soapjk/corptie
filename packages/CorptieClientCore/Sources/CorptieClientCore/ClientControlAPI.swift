import Foundation

public enum ClientControlKind: String, CaseIterable, Decodable, Sendable {
    case automations, repositories, roles = "agents", skills
}

/// Summary-only contract. Optional fields belong to the corresponding resource,
/// not to an executor; only Session IDs may be used to address commands.
public struct ClientControlItem: Decodable, Sendable, Identifiable, Equatable {
    public let id: String
    public let name: String
    public let description: String?
    public let avatarReference: String?
    public let status: String?
    public let sourceType: String?
    public let installationMode: String?
    public let logicalSessionId: String?
    public let sessionId: String?
    public let scheduleType: String?
    public let nextRunAt: String?
    public let expiresAt: String?
    public let lastRunStatus: String?
    public let availability: String?
    public let worktreeCount: Int?
    public let updatedAt: String?

    /// The confirmed ID may arrive before the next inventory push. Keep only the public summary.
    public static func createdRole(id: String, draft: ClientRoleDraft) -> Self {
        Self(id: id, name: draft.name, description: draft.description, avatarReference: draft.avatarReference,
             status: "available", sourceType: nil, installationMode: nil, logicalSessionId: nil, sessionId: nil,
             scheduleType: nil, nextRunAt: nil, expiresAt: nil, lastRunStatus: nil, availability: nil,
             worktreeCount: nil, updatedAt: nil)
    }
}

public struct ClientRepositoryDetail: Decodable, Sendable, Equatable {
    public struct Worktree: Decodable, Sendable, Identifiable, Equatable {
        public let id: String
        public let branchName: String?
        public let isMain: Bool
        public let availability: String
        public let state: String
        public let dirty: Bool?
        public let aheadOfMain: Int?
        public let behindMain: Int?
        public let pendingIntegration: Bool
    }
    public struct Job: Decodable, Sendable, Identifiable, Equatable {
        public let id: String
        public let status: String
    }
    public let schemaVersion: Int
    public let repository: ClientControlItem
    public let worktrees: [Worktree]
    public let latestJob: Job?
}

public struct ClientControlAPI: Sendable {
    private let transport: BackendTransport
    public init(transport: BackendTransport) { self.transport = transport }
    public func list(_ kind: ClientControlKind, cursor: String? = nil) async throws -> ClientInventoryPage<ClientControlItem> {
        try await list(kind, cursor: cursor, activeForLogicalSession: nil)
    }
    public func activeAutomations(logicalSessionID: String, cursor: String? = nil) async throws -> ClientInventoryPage<ClientControlItem> {
        guard !logicalSessionID.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw ClientConnectionError.invalidResponse
        }
        let page = try await list(.automations, cursor: cursor, activeForLogicalSession: logicalSessionID)
        guard page.items.allSatisfy({ $0.logicalSessionId == logicalSessionID && $0.status == "active" && !$0.id.isEmpty }),
              Set(page.items.map(\.id)).count == page.items.count,
              !page.hasMore || (!page.items.isEmpty && page.nextCursor != cursor) else {
            throw ClientConnectionError.invalidResponse
        }
        return page
    }
    private func list(_ kind: ClientControlKind, cursor: String?, activeForLogicalSession: String?) async throws -> ClientInventoryPage<ClientControlItem> {
        let query = [URLQueryItem(name: "limit", value: "50")]
            + (cursor.map { [URLQueryItem(name: "cursor", value: $0)] } ?? [])
            + (activeForLogicalSession.map { [URLQueryItem(name: "activeForLogicalSession", value: $0)] } ?? [])
        let request = try transport.endpoint.request(path: ["client", "v1", "control", kind.rawValue], query: query)
        let (data, _) = try await transport.data(for: request)
        let page = try JSONDecoder().decode(ClientInventoryPage<ClientControlItem>.self, from: data)
        guard page.schemaVersion == 1, page.hasMore == (page.nextCursor != nil), page.items.count <= 50 else {
            throw ClientConnectionError.invalidResponse
        }
        return page
    }
    public func repository(_ id: String) async throws -> ClientRepositoryDetail {
        let request = try transport.endpoint.request(path: ["client", "v1", "control", "repositories", id])
        let (data, _) = try await transport.data(for: request)
        let detail = try JSONDecoder().decode(ClientRepositoryDetail.self, from: data)
        guard detail.schemaVersion == 1, detail.repository.id == id else { throw ClientConnectionError.invalidResponse }
        return detail
    }
}

public struct ClientAutomationDetail: Decodable, Sendable, Equatable {
    public enum Action: String, Decodable, Sendable, CaseIterable { case run, resume, cancel }
    public struct Run: Decodable, Sendable, Equatable {
        public let runId: String
        public let status: String
        public let scheduledFor: String?
        public let startedAt: String?
        public let completedAt: String?
    }
    public let id: String
    public let logicalSessionId: String
    public let resourceVersion: Int
    public let status: String
    public let actions: [Action]
    public let runs: [Run]
}

extension ClientControlAPI {
    public func automation(_ item: ClientControlItem) async throws -> ClientAutomationDetail {
        let request = try transport.endpoint.request(path: ["client", "v1", "control", "automations", item.id])
        let (data, _) = try await transport.data(for: request)
        let detail = try JSONDecoder().decode(ClientAutomationDetail.self, from: data)
        guard detail.id == item.id, !detail.logicalSessionId.isEmpty,
              item.logicalSessionId == nil || detail.logicalSessionId == item.logicalSessionId,
              detail.resourceVersion >= 0, detail.runs.count <= 20 else { throw ClientConnectionError.invalidResponse }
        return detail
    }

    private struct AutomationReceipt: Decodable {
        struct Outcome: Decodable { let id: String; let status: String }
        let requestId: String
        let kind: String
        let status: String
        let errorCode: String?
        let commandResult: Outcome?
    }

    /// A single confirmed attempt. A lost receipt is never a reason to send the command again.
    public func perform(_ action: ClientAutomationDetail.Action, on detail: ClientAutomationDetail) async throws -> String {
        guard detail.actions.contains(action) else { throw ClientConnectionError.invalidCredential }
        let requestID = UUID().uuidString
        var request = try transport.endpoint.request(path: ["client", "v1", "control", "automations", detail.id])
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: [
            "action": action.rawValue, "requestId": requestID, "logicalSessionId": detail.logicalSessionId,
            "expectedResourceVersion": detail.resourceVersion, "confirmed": true
        ])
        let (data, _) = try await transport.data(for: request)
        let receipt = try JSONDecoder().decode(AutomationReceipt.self, from: data)
        guard receipt.requestId == requestID, receipt.kind == "automation_" + action.rawValue else {
            throw ClientConnectionError.invalidResponse
        }
        if receipt.status == "rejected" {
            throw ClientServiceFailure(statusCode: 409, code: receipt.errorCode ?? "REQUEST_DENIED")
        }
        guard receipt.status == "completed", let result = receipt.commandResult,
              result.id == detail.id, !result.status.isEmpty else { throw ClientConnectionError.invalidResponse }
        return result.status
    }
}
