import Foundation

/// One bounded directory per authenticated transport. Entries contain no session selections or permissions.
actor ClientComposerCatalogs {
    struct Catalog: Sendable {
        let models: [ClientComposerConfiguration.Model]
        let defaultModel: String?
        let defaultReasoningLevel: String?
    }

    private struct Entry {
        let catalog: Catalog
        let expires: ContinuousClock.Instant
    }

    private var entries: [String: Entry] = [:]
    private let reads = ClientSharedRead<String, Catalog?>()

    func catalog(scope: String, load: @escaping @Sendable () async throws -> ClientComposerConfiguration) async throws -> Catalog? {
        if let entry = entries[scope], entry.expires > .now { return entry.catalog }
        return try await reads.value(for: scope) {
            let result = try await load()
            guard result.modelCatalogScope == scope else { return nil }
            let catalog = Catalog(models: result.models, defaultModel: result.defaultModel,
                                  defaultReasoningLevel: result.defaultReasoningLevel)
            await self.remember(catalog, scope: scope)
            return catalog
        }
    }

    func remember(_ result: ClientComposerConfiguration) {
        guard let scope = result.modelCatalogScope else { return }
        remember(Catalog(models: result.models, defaultModel: result.defaultModel,
                         defaultReasoningLevel: result.defaultReasoningLevel), scope: scope)
    }

    private func remember(_ catalog: Catalog, scope: String) {
        if entries[scope] == nil, entries.count >= 16,
           let oldest = entries.min(by: { $0.value.expires < $1.value.expires }) {
            entries.removeValue(forKey: oldest.key)
        }
        entries[scope] = Entry(catalog: catalog, expires: .now.advanced(by: .seconds(60)))
    }
}
