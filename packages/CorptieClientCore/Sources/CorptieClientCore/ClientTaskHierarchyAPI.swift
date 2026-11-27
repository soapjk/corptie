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
    public func acceptance(taskID: String) async throws -> TaskIntegrationAcceptanceStatus {
        let prefix = surface == .pairedDevice ? ["client", "v1"] : []
        let request = try transport.endpoint.request(path: prefix + ["tasks",taskID,"integration-acceptance"])
        let (data, _) = try await transport.data(for: request)
        return try JSONDecoder().decode(TaskIntegrationAcceptanceStatus.self, from: data)
    }
    public func prepareManualAcceptance(taskID: String, requestID: String, revision: Int, bindingRevision: Int) async throws -> TaskIntegrationUserApproval {
        struct Body: Encodable { let requestId: String; let expectedHierarchyRevision: Int; let expectedBindingRevision: Int }
        return try await approvalRequest(taskID: taskID, action: "intents", body: Body(requestId: requestID,
            expectedHierarchyRevision: revision, expectedBindingRevision: bindingRevision))
    }
    public func confirmManualAcceptance(_ approval: TaskIntegrationUserApproval, requestID: String, acknowledgedFailure: Bool) async throws -> TaskIntegrationAcceptanceStatus {
        struct Body: Encodable { let requestId: String; let snapshotId: String; let confirmationToken: String; let acknowledgedAutomatedFailure: Bool }
        return try await approvalRequest(taskID: approval.parentTaskId, action: "confirmations", body: Body(requestId: requestID,
            snapshotId: approval.snapshotId, confirmationToken: approval.confirmationToken, acknowledgedAutomatedFailure: acknowledgedFailure))
    }
    private func approvalRequest<B: Encodable, R: Decodable>(taskID: String, action: String, body: B) async throws -> R {
        let prefix = surface == .pairedDevice ? ["client", "v1"] : []
        var request = try transport.endpoint.request(path: prefix + ["tasks", taskID, "integration-acceptance-\(action)"])
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(body)
        let (data, _) = try await transport.data(for: request)
        return try JSONDecoder().decode(R.self, from: data)
    }
    public func captureIntegrationSnapshot(taskID: String, requestID: String, revision: Int, bindingRevision: Int) async throws -> TaskIntegrationSnapshot {
        struct Body: Encodable { let requestId: String; let expectedHierarchyRevision: Int; let expectedBindingRevision: Int }
        let prefix = surface == .pairedDevice ? ["client", "v1"] : []
        var request = try transport.endpoint.request(path: prefix + ["tasks",taskID,"integration-snapshots"])
        request.httpMethod="POST"; request.setValue("application/json",forHTTPHeaderField:"Content-Type")
        request.httpBody=try JSONEncoder().encode(Body(requestId:requestID,expectedHierarchyRevision:revision,expectedBindingRevision:bindingRevision))
        let (data, _) = try await transport.data(for: request)
        return try JSONDecoder().decode(TaskIntegrationSnapshot.self, from: data)
    }

    public func page(projectID: String, parentTaskID: String? = nil, cursor: String? = nil,
                     query: String? = nil, includeCompleted: Bool = true,
                     includeArchived: Bool = false) async throws -> ClientTaskHierarchyPage {
        var parameters = [URLQueryItem(name: "parentTaskId", value: parentTaskID ?? "root"),
                          URLQueryItem(name: "limit", value: "50"),
                          URLQueryItem(name: "includeCompleted", value: String(includeCompleted)),
                          URLQueryItem(name: "includeArchived", value: String(includeArchived))]
        if let cursor { parameters.append(URLQueryItem(name: "cursor", value: cursor)) }
        if let query { parameters.append(URLQueryItem(name: "q", value: query)) }
        let prefix = surface == .pairedDevice ? ["client", "v1"] : []
        let request = try transport.endpoint.request(path: prefix + ["projects", projectID, "task-hierarchy"], query: parameters)
        let (data, _) = try await transport.data(for: request)
        let page = try JSONDecoder().decode(ClientTaskHierarchyPage.self, from: data)
        guard page.schemaVersion == 1, page.scope.projectId == projectID,
              ["roots", "children", "search"].contains(page.scope.mode),
              page.scope.parentTaskId == parentTaskID else { throw ClientConnectionError.invalidResponse }
        return page
    }
}
