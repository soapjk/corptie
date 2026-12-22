import Foundation

public struct ClientWorkerSessionHierarchyAPI: Sendable {
    public enum Surface: Sendable { case local, pairedDevice }
    private let transport: BackendTransport
    private let surface: Surface

    public init(transport: BackendTransport, surface: Surface) {
        self.transport = transport; self.surface = surface
    }
    func deliveryRequest<R: Decodable>(path: [String], query: [URLQueryItem] = [], body: Data? = nil) async throws -> R {
        let prefix = surface == .pairedDevice ? ["client", "v1"] : []
        var request = try transport.endpoint.request(path:prefix + path,query:query)
        if let body { request.httpMethod="POST"; request.httpBody=body; request.setValue("application/json",forHTTPHeaderField:"Content-Type") }
        let (data, _) = try await transport.data(for:request)
        return try JSONDecoder().decode(R.self,from:data)
    }
    public func acceptance(logicalSessionID: String?) async throws -> TaskIntegrationAcceptanceStatus {
        try await deliveryRequest(path: ClientSessionOwnershipContract.path(logicalSessionID,
            operation: "integration-acceptance", paired: false))
    }
    public func prepareManualAcceptance(logicalSessionID: String?, requestID: String, revision: Int, bindingRevision: Int) async throws -> TaskIntegrationUserApproval {
        struct Body: Encodable { let requestId: String; let expectedHierarchyRevision: Int; let expectedBindingRevision: Int }
        return try await deliveryRequest(path: ClientSessionOwnershipContract.path(logicalSessionID,
            operation: "integration-acceptance-intents", paired: false), body: JSONEncoder().encode(Body(
                requestId: requestID, expectedHierarchyRevision: revision, expectedBindingRevision: bindingRevision)))
    }
    public func confirmManualAcceptance(_ approval: TaskIntegrationUserApproval, requestID: String, acknowledgedFailure: Bool) async throws -> TaskIntegrationAcceptanceStatus {
        struct Body: Encodable { let requestId: String; let snapshotId: String; let confirmationToken: String; let acknowledgedAutomatedFailure: Bool }
        return try await deliveryRequest(path: ClientSessionOwnershipContract.path(approval.parentLogicalSessionId,
            operation: "integration-acceptance-confirmations", paired: false), body: JSONEncoder().encode(Body(requestId: requestID,
            snapshotId: approval.snapshotId, confirmationToken: approval.confirmationToken, acknowledgedAutomatedFailure: acknowledgedFailure)))
    }
    public func captureIntegrationSnapshot(logicalSessionID: String?, requestID: String, revision: Int, bindingRevision: Int) async throws -> TaskIntegrationSnapshot {
        struct Body: Encodable { let requestId: String; let expectedHierarchyRevision: Int; let expectedBindingRevision: Int }
        let prefix = surface == .pairedDevice ? ["client", "v1"] : []
        var request = try transport.endpoint.request(path: prefix + ["sessions",try ClientSessionOwnershipContract.requireLogicalID(logicalSessionID),"integration-snapshots"])
        request.httpMethod="POST"; request.setValue("application/json",forHTTPHeaderField:"Content-Type")
        request.httpBody=try JSONEncoder().encode(Body(requestId:requestID,expectedHierarchyRevision:revision,expectedBindingRevision:bindingRevision))
        let (data, _) = try await transport.data(for: request)
        return try JSONDecoder().decode(TaskIntegrationSnapshot.self, from: data)
    }

    public func page(projectID: String, parentLogicalSessionID: String?, cursor: String? = nil,
                     query: String? = nil, includeCompleted: Bool = true,
                     includeArchived: Bool = false, pageSize: Int = 50) async throws -> ClientWorkerSessionHierarchyPage {
        guard [50, 100].contains(pageSize) else { throw ClientConnectionError.invalidResponse }
        if let parentLogicalSessionID { _ = try ClientSessionOwnershipContract.requireLogicalID(parentLogicalSessionID) }
        var parameters = [URLQueryItem(name: "parentLogicalSessionId", value: parentLogicalSessionID ?? "root"),
                          URLQueryItem(name: "limit", value: String(pageSize)),
                          URLQueryItem(name: "includeCompleted", value: String(includeCompleted)),
                          URLQueryItem(name: "includeArchived", value: String(includeArchived))]
        if let cursor { parameters.append(URLQueryItem(name: "cursor", value: cursor)) }
        if let query { parameters.append(URLQueryItem(name: "q", value: query)) }
        let prefix = surface == .pairedDevice ? ["client", "v1"] : []
        let request = try transport.endpoint.request(path: prefix + ["projects", projectID, "session-hierarchy"], query: parameters)
        let (data, _) = try await transport.data(for: request)
        let page = try JSONDecoder().decode(ClientWorkerSessionHierarchyPage.self, from: data)
        let node: (ClientWorkerSession) -> TaskHierarchyIndex.Node = {
            .init(id: $0.logicalSessionId ?? "", projectId: $0.projectId, parentWorkerSessionId: $0.parentLogicalSessionId)
        }
        try page.scope.validate(schemaVersion: page.schemaVersion, projectID: projectID, parentID: parentLogicalSessionID,
            tasks: page.tasks.map(node), ancestors: page.ancestors.map(node), hasMore: page.hasMore,
            cursor: cursor, nextCursor: page.nextCursor, query: query)
        return page
    }
}

extension ClientWorkerSessionHierarchyPage.Scope {
    public func validate(schemaVersion: Int, projectID: String, parentID: String?,
                         tasks: [TaskHierarchyIndex.Node], ancestors: [TaskHierarchyIndex.Node],
                         hasMore: Bool, cursor: String?, nextCursor: String?, query: String? = nil) throws {
        let searching = query?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
        let expectedMode = searching ? "search" : (parentID == nil ? "roots" : "children")
        guard schemaVersion == ClientSessionOwnershipContract.version, projectId == projectID,
              mode == expectedMode, hasMore ? (nextCursor?.isEmpty == false && nextCursor != cursor && !tasks.isEmpty) : nextCursor == nil,
              try ClientSessionOwnershipContract.workerOwner(id: parentWorkerSessionId, logicalSessionID: parentLogicalSessionId) == parentID
        else { throw ClientConnectionError.invalidResponse }
        var seen = Set<String>()
        for row in tasks + ancestors {
            let id = try ClientSessionOwnershipContract.requireLogicalID(row.id)
            if let parent = row.parentWorkerSessionId { _ = try ClientSessionOwnershipContract.requireLogicalID(parent) }
            guard row.projectId == projectID, seen.insert(id).inserted,
                  id != row.parentWorkerSessionId else { throw ClientConnectionError.invalidResponse }
        }
        guard TaskHierarchyIndex(nodes: tasks, ancestors: ancestors).invalidNodeIDs.isEmpty,
              (searching && parentID == nil) || tasks.allSatisfy({ $0.parentWorkerSessionId == parentID })
        else { throw ClientConnectionError.invalidResponse }
    }
}


/// Each host owns one instance. An inventory replacement can invalidate a
/// cached page without changing the parent revision.
public struct TaskChildrenState: Sendable {
    public struct Request: Sendable {
        fileprivate let token = UUID()
        fileprivate let id: String
        fileprivate let project: String
        fileprivate let logicalID: String?
        fileprivate let version: Int
        public let cursor: String?
    }

    public private(set) var cursors: [String: String] = [:]
    public private(set) var errors: [String: String] = [:]
    public private(set) var versions: [String: Int] = [:]
    private var requests: [String: Request] = [:]
    private var owners: [String: Request] = [:]
    private var members: [String: Set<String>] = [:]
    public var loading: Set<String> { Set(requests.keys) }
    public func isLoading(_ id: String) -> Bool { requests[id] != nil }

    public init() {}

    public mutating func begin(id: String, project: String, logicalID: String?, version: Int,
                               more: Bool, force: Bool, contains: (String) -> Bool) -> Request? {
        if let owner = owners[id], owner.project != project || owner.logicalID != logicalID {
            invalidate(id)
        }
        guard requests[id] == nil else { return nil }
        let valid = versions[id] == version && (members[id]?.allSatisfy(contains) ?? false)
        if !more && !force && valid && errors[id] == nil { return nil }
        if more && cursors[id] == nil { return nil }
        if !more || !valid { cursors[id] = nil }
        let request = Request(id: id, project: project, logicalID: logicalID, version: version, cursor: cursors[id])
        owners[id] = request
        requests[id] = request
        errors[id] = nil
        return request
    }

    public func isCurrent(_ request: Request) -> Bool {
        requests[request.id]?.token == request.token
    }

    public mutating func finish(_ request: Request) {
        if isCurrent(request) { requests[request.id] = nil }
    }

    public mutating func invalidate(_ id: String) {
        requests[id] = nil
        owners[id] = nil
        versions[id] = nil
        cursors[id] = nil
        members[id] = nil
        errors[id] = nil
    }

    public mutating func accept(_ request: Request, page: ClientWorkerSessionHierarchyPage, currentVersion: Int) -> Bool {
        guard isCurrent(request) else { return false }
        let id = request.id
        let parent = page.ancestors.first { $0.logicalSessionId == request.logicalID }
        let version = parent?.hierarchy?.revision ?? parent?.resourceVersion ?? request.version
        guard parent?.id == id, currentVersion <= version,
              request.cursor == nil || version == request.version else {
            cursors[id] = nil
            errors[id] = "子任务列表已更新，请重试。"
            return false
        }
        if request.cursor == nil { members[id] = [] }
        members[id, default: []].formUnion(page.tasks.map(\.id))
        versions[id] = version
        cursors[id] = page.nextCursor
        return true
    }

    public mutating func fail(_ request: Request, error: Error, fallback: String) {
        guard isCurrent(request) else { return }
        let id = request.id
        let failure = error as? ClientServiceFailure
        switch failure?.code {
        case "INVALID_SESSION_CURSOR":
            cursors[id] = nil
            errors[id] = "子任务分页已失效，请重新加载。"
        case "SESSION_PARENT_UNAVAILABLE":
            cursors[id] = nil
            errors[id] = failure?.statusCode == 409 ? "任务层级不完整，请刷新任务列表。" : "父任务会话不可用，请刷新任务列表。"
        default:
            errors[id] = "加载子任务失败：" + fallback
        }
    }
}
