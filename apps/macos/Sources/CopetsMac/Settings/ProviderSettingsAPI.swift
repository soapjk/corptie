import CorptieClientCore

@MainActor enum ProviderSettingsAPI {
    static func readTaskDefaults() async throws -> TaskCreationSettings {
        let api = ClientTaskDefaultsAPI(transport: try await DesktopSessionSync.authenticatedTransport())
        return try await api.readTaskDefaults()
    }

    static func saveTaskDefaults(_ value: CreationSettingsDraft) async throws -> TaskCreationSettings {
        let api = ClientTaskDefaultsAPI(transport: try await DesktopSessionSync.authenticatedTransport())
        return try await api.saveTaskDefaults(value)
    }
}
