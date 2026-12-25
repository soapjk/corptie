import Foundation

public struct ClientTaskDefaultsAPI: Sendable {
    private let transport: BackendTransport
    private let path = ["client", "v1", "provider-settings", "task-creation"]

    public init(transport: BackendTransport) { self.transport = transport }

    public func readTaskDefaults(providerId: String? = nil) async throws -> TaskCreationSettings {
        let query = providerId.map { [URLQueryItem(name: "providerId", value: $0)] } ?? []
        return try await perform(transport.endpoint.request(path: path, query: query))
    }

    public func saveTaskDefaults(_ value: CreationSettingsDraft) async throws -> TaskCreationSettings {
        var request = try transport.endpoint.request(path: path)
        request.httpMethod = "PUT"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(value)
        return try await perform(request)
    }

    private func perform(_ request: URLRequest) async throws -> TaskCreationSettings {
        let (data, _) = try await transport.data(for: request)
        let value = try ClientDecodingDiagnostics.decode(TaskCreationSettings.self, from: data,
            context: request.url?.path ?? "task-creation")
        guard !value.serverId.isEmpty, value.schemaVersion == 2 else { throw ClientConnectionError.invalidResponse }
        if let id = transport.workspaceScope?.hostID, UUID(uuidString: value.serverId) != id {
            throw ClientConnectionError.outsideEndpoint
        }
        return value
    }
}
