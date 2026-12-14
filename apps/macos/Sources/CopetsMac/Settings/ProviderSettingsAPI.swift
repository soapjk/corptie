import CorptieClientCore

@MainActor enum ProviderSettingsAPI {
    private static let api = ClientTaskDefaultsAPI(transport: CorptieAppEnvironment.backendTransport, paired: false)

    static func readTaskDefaults(providerId: String? = nil) async throws -> TaskCreationSettings {
        try await api.readTaskDefaults(providerId: providerId)
    }

    static func saveTaskDefaults(_ value: TaskCreationDefaults) async throws -> TaskCreationSettings {
        try await api.saveTaskDefaults(value)
    }
}
