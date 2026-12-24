import Foundation

public struct ComposerPermissionChoice: Codable, Equatable, Sendable {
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

/// Wire-only payload. Creation journals store the command identity, never the first message.
public struct ClientCreationMessage: Encodable, Sendable {
    public static func failureDescription(_ error: Error) -> String {
        if (error as? URLError)?.code == .timedOut { return "请求超时，未收到服务端确认，未自动重试。" }
        if let failure = error as? ClientServiceFailure { return failureDescription(code: failure.code) }
        return error.localizedDescription
    }

    public static func failureDescription(code: String?) -> String {
        switch code {
        case "INVALID_MESSAGE": return "首条消息内容或附件格式无效。"
        case "INVALID_CONFIGURATION": return "会话设置无效。"
        case "BODY_TOO_LARGE": return "创建请求过大，请减小附件。"
        case "INITIAL_MESSAGE_NOT_ACCEPTED": return "服务端未接收首条消息。"
        case "INVALID_CREDENTIAL": return "设备凭据失效，创建请求已停止。"
        case "CAPABILITY_UNSUPPORTED": return "当前执行引擎不支持所选设置或附件。"
        case "STALE_SESSION_ROUTE": return "会话已变化，未发送首条消息。"
        case nil: return "未收到服务端确认，未自动重试。"
        case let code?:
            return ClientSessionStartup.failureReasonKey(code, fallback: "创建请求失败（\(code)）。")
        }
    }

    public enum Attachment: Encodable, Sendable {
        case bytes(String, Data)
        case reference(ClientMessageImageResource.Pin)

        enum CodingKeys: String, CodingKey { case fileName, dataBase64 }

        public func encode(to encoder: Encoder) throws {
            switch self {
            case .bytes(let name, let data):
                var fields = encoder.container(keyedBy: CodingKeys.self)
                try fields.encode(name, forKey: .fileName)
                try fields.encode(data, forKey: .dataBase64)
            case .reference(let pin):
                try pin.encode(to: encoder)
            }
        }
    }

    public let text: String
    public let images: [Attachment]
    public let files: [Attachment]
    public let permissions: ComposerPermissionChoice?
    public let reasoningLevel: String?
    public let serviceTier: String?

    public init(text: String, images: [Attachment] = [], files: [ClientDraftFile] = [],
                permissions: ComposerPermissionChoice? = nil, reasoningLevel: String? = nil, serviceTier: String? = nil) {
        self.text = text
        self.images = images
        self.files = files.map { .bytes($0.fileName, $0.data) }
        self.permissions = permissions
        self.reasoningLevel = reasoningLevel
        self.serviceTier = serviceTier
    }
}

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

    public func message(text: String, images: [ClientDraftImage]) -> ClientCreationMessage {
        ClientCreationMessage(text: text, images: images.map { .bytes($0.fileName, $0.data) },
                              permissions: permission, reasoningLevel: reasoning, serviceTier: serviceTier)
    }
}
