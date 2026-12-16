import Combine
import Foundation
import CorptieClientCore

/// Provider discovery and model loading have one owner, separate from Session updates.
@MainActor
final class ProviderCatalogStore: ObservableObject {
    @Published private(set) var codexModels: [CodexModel] = []
    @Published private(set) var agentProviders: [AgentProviderDescriptor] = []
    @Published private(set) var defaultSessionProviderId: String?
    private(set) var registryDefaultProviderId: String?
    private(set) var workspaceTaskDefaults: SessionModelSelection?
    private(set) var workspaceChildDefaults: SessionModelSelection?
    @Published private(set) var codexDefaultModel: String?
    @Published private(set) var codexDefaultReasoningLevel: String?
    @Published private(set) var loadedModelProvider: String?
    @Published private(set) var isLoadingCodexModels = false

    private(set) var workspace: RemoteProjectTarget?
    private(set) var workspaceSessionID: String?
    private var workspaceProvider: String?
    private var resolvedSessionID: String?
    private var workspaceVersion: Int?
    private(set) var roles: [Role] = []
    private var configuredCreationModel: String?
    var creationProviders: [AgentProviderDescriptor] {
        agentProviders.filter { $0.supports("session.create") && $0.isExecutionEnabled }
    }
    func creationDefaultModel(for provider: String) -> String? {
        provider == defaultSessionProviderId ? configuredCreationModel : nil
    }
    let api: ClientProviderCatalogAPI
    private let publishError: (String?) -> Void

    /// Historic storage names are kept for existing callers. Detail never
    /// presents another Provider's catalog while a new catalog is loading.
    func models(for provider: String?) -> [CodexModel] {
        matchesLoadedProvider(provider) ? codexModels : []
    }
    func defaultReasoning(for provider: String?) -> String? {
        matchesLoadedProvider(provider) ? codexDefaultReasoningLevel : nil
    }
    func defaultModel(for provider: String?) -> String? {
        matchesLoadedProvider(provider) ? codexDefaultModel : nil
    }
    private func matchesLoadedProvider(_ provider: String?) -> Bool {
        guard let provider, let loadedModelProvider else { return false }
        if provider == loadedModelProvider { return true }
        guard let canonical = agentProviders.canonicalProviderId(for: provider) else { return false }
        return canonical == agentProviders.canonicalProviderId(for: loadedModelProvider)
    }

    init(baseURL: URL, urlSession: URLSession = .shared, publishError: @escaping (String?) -> Void) {
        self.api = ClientProviderCatalogAPI(baseURL: baseURL, urlSession: urlSession)
        self.publishError = publishError
    }

    func loadWorkspace(_ target: RemoteProjectTarget) async throws {
        workspace = target
        let options = try await ClientSessionAPI(transport: target.transport).projectTaskOptions(projectID: target.id)
        try Task.checkCancellation()
        roles = options.roles.map { Role(roleId: $0.id, name: $0.name, description: "", status: "available",
            systemPrompt: "", capabilities: [], createdAt: "", updatedAt: "") }
        defaultSessionProviderId = options.defaultProviderId
        workspaceTaskDefaults = options.taskDefaults
        workspaceChildDefaults = options.childTaskDefaults
        configuredCreationModel = options.currentModel
        agentProviders = options.providers.map {
            .init(workspaceProvider: $0.id, name: $0.name, available: $0.available, models: $0.supportsModels,
                  reasoning: $0.supportsReasoning, serviceTier: $0.supportsServiceTier == true,
                  accountUsage: $0.supportsAccountUsage == true)
        }
    }

    func bind(_ target: RemoteProjectTarget, session: TaskSession) {
        let provider = session.external?.provider
        if workspace?.transport !== target.transport || workspaceSessionID != session.id
            || workspaceProvider != provider || workspaceVersion != session.external?.routingVersion {
            loadedModelProvider = nil
            codexModels = []
            codexDefaultModel = nil
            codexDefaultReasoningLevel = nil
        }
        workspace = target
        workspaceSessionID = session.id
        resolvedSessionID = session.workspaceSessionID
        workspaceProvider = provider
        workspaceVersion = session.external?.routingVersion
        var descriptors = session.workspaceConfiguration?.providers.map { AgentProviderDescriptor(sessionProvider: $0) } ?? []
        if let provider, !provider.isEmpty, !descriptors.contains(where: { $0.matches(provider) }) {
            // Legacy hosts expose only per-Session actions. Usage support is unspecified.
            descriptors.append(.init(workspaceProvider: provider, name: provider, available: true,
                models: session.canSwitchModelNow || session.canSwitchReasoningNow || session.actions?.switchServiceTier != nil,
                reasoning: session.canSwitchReasoningNow))
        }
        if agentProviders != descriptors { agentProviders = descriptors }
    }

    func fetchModels(for provider: String, forceRefresh: Bool) async throws -> CodexModelsResponse {
        guard let workspace else { return try await api.models(for: provider, forceRefresh: forceRefresh) }
        let client = ClientSessionAPI(transport: workspace.transport)
        if let workspaceSessionID {
            guard let scope = workspace.transport.workspaceScope, let resolvedSessionID else {
                throw ClientConnectionError.invalidCredential
            }
            let version = workspaceVersion
            let active = workspaceProvider
            guard active == provider || agentProviders.contains(where: { $0.id == provider && $0.isExecutionEnabled }) else {
                throw ClientConnectionError.invalidCredential
            }
            let selection = try await client.workspaceComposer(owner: scope.resourceID(workspaceSessionID),
                sessionID: resolvedSessionID, provider: provider, version: version, browsing: provider != active)
            guard self.workspace?.transport === workspace.transport, self.workspaceSessionID == workspaceSessionID,
                  self.resolvedSessionID == resolvedSessionID, self.workspaceVersion == version, active == workspaceProvider
            else { throw CancellationError() }
            return .init(currentModel: selection.currentModel, currentReasoningLevel: selection.currentReasoningLevel,
                         models: selection.models)
        }
        let options = try await client.projectTaskOptions(projectID: workspace.id, providerID: provider)
        guard options.project.id == workspace.id, options.providerId == provider else { throw ClientConnectionError.invalidResponse }
        return .init(currentModel: options.currentModel, currentReasoningLevel: options.currentReasoningLevel, models: options.models)
    }

    func modelLoadError(_ error: Error, provider: String) -> String {
        guard let workspace else { return error.localizedDescription }
        if let issue = ProjectAccessIssue(error) { return issue.message }
        if let failure = error as? ClientServiceFailure, failure.code == "ENOENT" || failure.code == "ENOTDIR" {
            return L10nFormat("设备「%@」无法读取 %@ 模型。请检查该设备的 Provider 程序和工作目录。", workspace.host.label,
                              providerDisplayName(for: provider) ?? provider)
        }
        return error.localizedDescription
    }

    func loadProviders() async {
        guard workspace == nil else { return }
        do {
            let catalog = try await api.providers()
            registryDefaultProviderId = catalog.registryDefaultProviderId ?? catalog.defaultProviderId
            agentProviders = catalog.providers
            defaultSessionProviderId = catalog.providers.canonicalProviderId(for: catalog.defaultProviderId)
            publishError(nil)
        } catch {
            ClientFailureDiagnostics.log(error, operation: "ProviderCatalogStore." + #function)
            publishError(error.localizedDescription)
        }
    }

    func providerDisplayName(for providerIdentity: String?) -> String? {
        guard let providerIdentity else { return nil }
        let fallback = providerIdentity.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !fallback.isEmpty else { return nil }
        return agentProviders.displayName(for: fallback) ?? fallback
    }

    func acceptModels(_ decoded: CodexModelsResponse, for provider: String) {
        loadedModelProvider = provider
        codexDefaultModel = decoded.currentModel
        codexDefaultReasoningLevel = decoded.currentReasoningLevel
        codexModels = decoded.models
    }

    func loadModels(for provider: String, forceRefresh: Bool = false) async {
        if isLoadingCodexModels {
            return
        }
        isLoadingCodexModels = true
        defer { isLoadingCodexModels = false }

        do {
            let decoded = try await fetchModels(for: provider, forceRefresh: forceRefresh)
            acceptModels(decoded, for: provider)
            publishError(nil)
        } catch {
            ClientFailureDiagnostics.log(error, operation: "ProviderCatalogStore." + #function)
            publishError(error.localizedDescription)
        }
    }
}
