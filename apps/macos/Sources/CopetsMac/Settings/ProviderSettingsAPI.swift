import CorptieClientCore

@MainActor enum ProviderSettingsAPI {
    static func readTaskDefaults(providerId: String? = nil) async throws -> TaskCreationSettings {
        try await ClientTaskDefaultsAPI(baseURL: CorptieAppEnvironment.backendBaseURL).readTaskDefaults(providerId: providerId)
    }

    static func saveTaskDefaults(_ value: TaskCreationDefaults) async throws -> TaskCreationSettings {
        try await ClientTaskDefaultsAPI(baseURL: CorptieAppEnvironment.backendBaseURL).saveTaskDefaults(value)
    }
}
