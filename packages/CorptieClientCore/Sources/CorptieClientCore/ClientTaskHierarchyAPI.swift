import Foundation

public struct ClientTaskHierarchyAPI: Sendable {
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
                     includeArchived: Bool = false) async throws -> ClientTaskHierarchyPage {
        if let parentLogicalSessionID { _ = try ClientSessionOwnershipContract.requireLogicalID(parentLogicalSessionID) }
        var parameters = [URLQueryItem(name: "parentLogicalSessionId", value: parentLogicalSessionID ?? "root"),
                          URLQueryItem(name: "limit", value: "50"),
                          URLQueryItem(name: "includeCompleted", value: String(includeCompleted)),
                          URLQueryItem(name: "includeArchived", value: String(includeArchived))]
        if let cursor { parameters.append(URLQueryItem(name: "cursor", value: cursor)) }
        if let query { parameters.append(URLQueryItem(name: "q", value: query)) }
        let prefix = surface == .pairedDevice ? ["client", "v1"] : []
        let request = try transport.endpoint.request(path: prefix + ["projects", projectID, "session-hierarchy"], query: parameters)
        let (data, _) = try await transport.data(for: request)
        let page = try JSONDecoder().decode(ClientTaskHierarchyPage.self, from: data)
        let node: (ClientTask) -> TaskHierarchyIndex.Node = {
            .init(id: $0.logicalSessionId ?? "", projectId: $0.projectId, parentTaskId: $0.parentLogicalSessionId)
        }
        try page.scope.validate(schemaVersion: page.schemaVersion, projectID: projectID, parentID: parentLogicalSessionID,
            tasks: page.tasks.map(node), ancestors: page.ancestors.map(node), hasMore: page.hasMore,
            cursor: cursor, nextCursor: page.nextCursor, query: query)
        return page
    }
}

extension ClientTaskHierarchyPage.Scope {
    public func validate(schemaVersion: Int, projectID: String, parentID: String?,
                         tasks: [TaskHierarchyIndex.Node], ancestors: [TaskHierarchyIndex.Node],
                         hasMore: Bool, cursor: String?, nextCursor: String?, query: String? = nil) throws {
        let searching = query?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
        let expectedMode = searching ? "search" : (parentID == nil ? "roots" : "children")
        guard schemaVersion == ClientSessionOwnershipContract.version, projectId == projectID,
              mode == expectedMode, hasMore ? (nextCursor?.isEmpty == false && nextCursor != cursor && !tasks.isEmpty) : nextCursor == nil,
              parentLogicalSessionId == parentID else { throw ClientConnectionError.invalidResponse }
        var seen = Set<String>()
        for row in tasks + ancestors {
            let id = try ClientSessionOwnershipContract.requireLogicalID(row.id)
            if let parent = row.parentTaskId { _ = try ClientSessionOwnershipContract.requireLogicalID(parent) }
            guard row.projectId == projectID, seen.insert(id).inserted,
                  id != row.parentTaskId else { throw ClientConnectionError.invalidResponse }
        }
        guard TaskHierarchyIndex(nodes: tasks, ancestors: ancestors).invalidNodeIDs.isEmpty,
              (searching && parentID == nil) || tasks.allSatisfy({ $0.parentTaskId == parentID })
        else { throw ClientConnectionError.invalidResponse }
    }
}
