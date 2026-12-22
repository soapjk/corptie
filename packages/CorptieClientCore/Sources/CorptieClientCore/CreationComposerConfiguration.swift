import Foundation

public struct ComposerPermissionChoice: Decodable, Equatable, Sendable {
    public let sandbox: String
    public let approval: String
    enum CodingKeys: String, CodingKey { case sandbox, approval = "approvalPolicy" }

    public init(sandbox: String, approval: String) {
        self.sandbox = sandbox
        self.approval = approval
    }

    public static let choices = [
        Self(sandbox: "read-only", approval: "on-request"),
        Self(sandbox: "workspace-write", approval: "on-request"),
        Self(sandbox: "danger-full-access", approval: "never")
    ]
}

public extension ClientCatalogProvider {
    init(task provider: ClientWorkerSessionCreationOptions.Provider) {
        self.init(workspaceProvider: provider.id, name: provider.name, available: provider.available,
                  models: provider.supportsModels, reasoning: provider.supportsReasoning,
                  serviceTier: provider.supportsServiceTier == true, accountUsage: provider.supportsAccountUsage == true,
                  permissions: provider.supportsPermissions == true)
    }

    init(chat provider: ClientChatCreationOptions.Provider, settings: TaskCreationSettings.Provider?) {
        // Older hosts only reported model capabilities through the settings catalog.
        let details = settings?.id == provider.id ? settings : nil
        self.init(workspaceProvider: provider.id, name: provider.name, available: provider.available,
                  models: provider.supportsModels ?? details?.supportsModels ?? true,
                  reasoning: provider.supportsReasoning ?? details?.supportsReasoning ?? false,
                  serviceTier: provider.supportsServiceTier ?? details?.supportsServiceTier ?? false,
                  accountUsage: provider.supportsAccountUsage == true, permissions: provider.supportsPermissions == true)
    }
}

public extension ClientProviderModels {
    init(task options: ClientWorkerSessionCreationOptions) {
        self.init(currentModel: options.currentModel, currentReasoningLevel: options.currentReasoningLevel,
                  models: options.models)
    }

    /// Live previews use the Provider's catalog without any saved defaults for new conversations.
    init(settings: TaskCreationSettings, scene: SessionCreationScene? = nil) {
        let saved = scene.map { settings.value[$0] } ?? SessionModelSelection()
        let applies = saved.providerId == settings.selectedProviderId
        self.init(currentModel: (applies ? saved.model : nil) ?? settings.currentModel,
                  currentReasoningLevel: (applies ? saved.reasoningLevel : nil) ?? settings.currentReasoningLevel,
                  catalog: settings.models.map {
            .init(id: $0.id, name: $0.name, description: nil, defaultReasoningLevel: $0.defaultReasoningLevel,
                  reasoningLevels: $0.reasoningLevels, serviceTiers: $0.serviceTiers)
        })
    }
}

public extension SessionModelSelection {
    // A missing override follows the host. Never imply that the first row or
    // the provider name is the model that will be used.
    func effectiveModel(in catalog: ClientProviderModels?) -> String? {
        for candidate in [model, catalog?.currentModel] {
            if let id = candidate?.trimmingCharacters(in: .whitespacesAndNewlines), !id.isEmpty { return id }
        }
        return nil
    }

    func modelName(in catalog: ClientProviderModels?) -> String? {
        guard let id = effectiveModel(in: catalog) else { return nil }
        let name = catalog?.models.first { $0.id == id }?.name.trimmingCharacters(in: .whitespacesAndNewlines)
        return name.flatMap { $0.isEmpty ? nil : $0 } ?? id
    }

    func choosing(provider: String, model: String?) -> Self {
        if providerId == provider && self.model == model { return self }
        return .init(providerId: provider, model: model)
    }
}

/// Captured before creating the session. A retry reads back the current
/// settings and resumes on the same receipt, before the first message.
public struct ClientCreationConfiguration: Sendable {
    public let provider: String
    public let permission: ComposerPermissionChoice?
    public let reasoning: String?
    public let serviceTier: String?

    public init(provider: ClientCatalogProvider, permission: ComposerPermissionChoice?, selection: SessionModelSelection) {
        self.provider = provider.id
        self.permission = provider.supports("configuration.permissions.update") ? permission : nil
        reasoning = provider.supports("configuration.reasoning.switch") ? selection.reasoningLevel : nil
        serviceTier = provider.supports("configuration.serviceTier.switch") ? selection.serviceTier : nil
    }

    public func apply(api: ClientSessionAPI, requestID: String, sessionID: String, owner: String?) async throws {
        guard permission != nil || reasoning != nil || serviceTier != nil else { return }
        let workspace = api.transport.workspaceScope != nil
        let info = try await api.capabilities(sessionId: owner ?? sessionID, includeWorkspace: workspace)
        guard info.sessionId == sessionID, info.providerId == provider,
              owner == nil || info.logicalSessionId == owner else { throw ClientConnectionError.invalidResponse }
        let route = info.logicalSessionId ?? sessionID
        if let permission {
            if workspace {
                guard let target = info.workspace, let version = target.routingVersion else {
                    throw ClientConnectionError.invalidResponse
                }
                if target.sandbox != permission.sandbox || target.approvalPolicy != permission.approval {
                    try require(target.updatePermissions)
                    try await api.setWorkspacePermissions(owner: route, sessionID: sessionID, version: version,
                        sandbox: permission.sandbox, approvalPolicy: permission.approval)
                }
            } else {
                try await api.setInitialPermissions(permission, requestID: requestID, owner: route,
                    sessionID: sessionID, provider: provider)
            }
        }
        func configure(_ setting: ClientHostSessionSetting, _ fields: [String: String]) async throws -> ClientComposerConfiguration {
            if workspace {
                guard let version = info.workspace?.routingVersion else { throw ClientConnectionError.invalidResponse }
                return try await api.workspaceComposer(owner: route, sessionID: sessionID, provider: provider,
                    version: version, setting: setting)
            }
            let result = try await api.composer(sessionId: route, update: fields)
            guard result.sessionId == sessionID else { throw ClientConnectionError.invalidResponse }
            return result
        }
        if let reasoning, info.currentReasoningLevel != reasoning {
            try require(info.switchReasoning)
            let result = try await configure(.reasoning(reasoning), ["reasoningLevel": reasoning])
            guard result.currentReasoningLevel == reasoning else { throw ClientConnectionError.invalidResponse }
        }
        if let serviceTier, (info.currentServiceTier ?? "default") != serviceTier {
            try require(info.switchServiceTier)
            let result = try await configure(.serviceTier(serviceTier), ["serviceTier": serviceTier])
            guard result.currentServiceTier == serviceTier else { throw ClientConnectionError.invalidResponse }
        }
    }

    private func require(_ action: ClientSessionCapabilities.Action?) throws {
        guard action?.available == true else {
            throw ClientServiceFailure(statusCode: 409, code: action?.reason ?? "CAPABILITY_UNSUPPORTED")
        }
    }
}
