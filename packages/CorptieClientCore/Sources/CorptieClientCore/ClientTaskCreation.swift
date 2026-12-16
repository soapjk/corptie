import Foundation

public struct ClientTaskCreation: Codable, Sendable {
    public let requestId: String
    public let projectId: String
    public let title: String
    public let mainRoleId: String
    public let providerId: String
    public var priority: String?
    public var model: String?
    public var reasoningLevel: String?
    public var parentTaskId: String?
    public var parentLogicalSessionId: String?

    // Decode legacy requests, but new requests never use the parent's general
    // resource revision as a creation precondition.
    public func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(requestId, forKey: .requestId)
        try encodeFields(to: encoder)
    }

    /// The desktop bridge derives the actor from the loopback connection.
    /// Its existing task ID doubles as the operation's idempotency key.
    public struct DirectUserRequest: Encodable, Sendable {
        let input: ClientTaskCreation
        private enum Keys: CodingKey { case id, idempotencyKey }
        public func encode(to encoder: Encoder) throws {
            var values = encoder.container(keyedBy: Keys.self)
            try values.encode(input.requestId, forKey: .id)
            try values.encode(input.requestId, forKey: .idempotencyKey)
            try input.encodeFields(to: encoder)
        }
    }

    public var directUserRequest: DirectUserRequest { DirectUserRequest(input: self) }

    private func encodeFields(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(projectId, forKey: .projectId)
        try values.encode(title, forKey: .title)
        try values.encode(mainRoleId, forKey: .mainRoleId)
        try values.encode(providerId, forKey: .providerId)
        try values.encodeIfPresent(priority, forKey: .priority)
        try values.encodeIfPresent(model, forKey: .model)
        try values.encodeIfPresent(reasoningLevel, forKey: .reasoningLevel)
        if parentTaskId != nil || parentLogicalSessionId != nil {
            try values.encode(ClientSessionOwnershipContract.requireLogicalID(parentLogicalSessionId), forKey: .parentLogicalSessionId)
        }
    }

    public init(requestId: String, projectId: String, title: String, mainRoleId: String, providerId: String) {
        self.requestId = requestId
        self.projectId = projectId
        self.title = title
        self.mainRoleId = mainRoleId
        self.providerId = providerId
    }
    // Legacy transport names remain stable; business code uses Role.
    enum CodingKeys: String, CodingKey {
        case requestId
        case projectId
        case title
        case mainRoleId = "mainAgentId"
        case providerId
        case priority
        case model
        case reasoningLevel
        case parentLogicalSessionId
        case parentTaskId
    }
}

public struct ClientTaskCreationResult: Codable, Sendable, Equatable {
    public var logicalSessionId: String? = nil
    public let taskId: String
    public let sessionId: String
    public let projectId: String
    public var startupOperationId: String?
    public var deliverySessionID: String { logicalSessionId.flatMap { $0.isEmpty ? nil : $0 } ?? sessionId }
    public init(taskId: String, sessionId: String, projectId: String, startupOperationId: String? = nil) {
        self.taskId = taskId; self.sessionId = sessionId; self.projectId = projectId
        self.startupOperationId = startupOperationId
    }
}

public struct ClientTaskCreationOptions: Decodable, Sendable {
    public struct Resource: Decodable, Sendable, Identifiable {
        public let id: String
        public let name: String
    }
    public struct Provider: Decodable, Sendable, Identifiable {
        public let id: String
        public let name: String
        public let available: Bool
        public let reason: String?
        public let supportsModels: Bool
        public let supportsReasoning: Bool?
        public let supportsServiceTier: Bool?
        public let supportsAccountUsage: Bool?
        public let supportsPermissions: Bool?
    }
    public let schemaVersion: Int
    public let sourceSessionId: String
    public let project: Resource
    public let roles: [Resource]
    public let providers: [Provider]
    public let providerId: String?
    public let defaultProviderId: String?
    public let taskDefaults: SessionModelSelection?
    public let childTaskDefaults: SessionModelSelection?
    public let permissionDefaults: ComposerPermissionChoice?
    public let models: [ClientComposerConfiguration.Model]
    public let currentModel: String?
    public let currentReasoningLevel: String?
    public let priorities: [String]
    public let taskHierarchyCapabilities: TaskHierarchyCapabilities?
    // Legacy transport names remain stable; business code uses Role.
    enum CodingKeys: String, CodingKey {
        case schemaVersion
        case sourceSessionId
        case project
        case roles = "agents"
        case providers
        case providerId
        case defaultProviderId
        case taskDefaults, childTaskDefaults, permissionDefaults
        case models
        case currentModel
        case currentReasoningLevel
        case priorities
        case taskHierarchyCapabilities
    }
}

extension ClientTaskCreation {
    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        requestId = try values.decode(String.self, forKey: .requestId)
        projectId = try values.decode(String.self, forKey: .projectId)
        title = try values.decode(String.self, forKey: .title)
        mainRoleId = try values.decode(String.self, forKey: .mainRoleId)
        providerId = try values.decode(String.self, forKey: .providerId)
        priority = try values.decodeIfPresent(String.self, forKey: .priority)
        model = try values.decodeIfPresent(String.self, forKey: .model)
        reasoningLevel = try values.decodeIfPresent(String.self, forKey: .reasoningLevel)
        parentTaskId = try values.decodeIfPresent(String.self, forKey: .parentTaskId)
        parentLogicalSessionId = try values.decodeIfPresent(String.self, forKey: .parentLogicalSessionId)
    }
}

extension ClientTaskCreationResult {
    private enum CodingKeys: String, CodingKey {
        case taskId, logicalSessionId, sessionId, projectId, startupOperationId
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        taskId = try values.decode(String.self, forKey: .taskId)
        logicalSessionId = try values.decodeIfPresent(String.self, forKey: .logicalSessionId)
        sessionId = try values.decode(String.self, forKey: .sessionId)
        projectId = try values.decode(String.self, forKey: .projectId)
        startupOperationId = try values.decodeIfPresent(String.self, forKey: .startupOperationId)
    }
}

extension ClientTaskCreationOptions {
    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        schemaVersion = try values.decode(Int.self, forKey: .schemaVersion)
        sourceSessionId = try values.decode(String.self, forKey: .sourceSessionId)
        project = try values.decode(Resource.self, forKey: .project)
        roles = try values.decode([Resource].self, forKey: .roles)
        providers = try values.decode([Provider].self, forKey: .providers)
        providerId = try values.decodeIfPresent(String.self, forKey: .providerId)
        defaultProviderId = try values.decodeIfPresent(String.self, forKey: .defaultProviderId)
        taskDefaults = try values.decodeIfPresent(SessionModelSelection.self, forKey: .taskDefaults)
        childTaskDefaults = try values.decodeIfPresent(SessionModelSelection.self, forKey: .childTaskDefaults)
        permissionDefaults = try values.decodeIfPresent(ComposerPermissionChoice.self, forKey: .permissionDefaults)
        models = try values.decode([ClientComposerConfiguration.Model].self, forKey: .models)
        currentModel = try values.decodeIfPresent(String.self, forKey: .currentModel)
        currentReasoningLevel = try values.decodeIfPresent(String.self, forKey: .currentReasoningLevel)
        priorities = try values.decode([String].self, forKey: .priorities)
        taskHierarchyCapabilities = try values.decodeIfPresent(TaskHierarchyCapabilities.self, forKey: .taskHierarchyCapabilities)
    }
}
