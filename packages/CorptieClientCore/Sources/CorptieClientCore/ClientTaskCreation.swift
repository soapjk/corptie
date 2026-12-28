import Foundation

public struct ClientWorkerSessionCreation: Codable, Sendable {
    public let requestId: String
    public let projectId: String
    public let title: String
    public let mainRoleId: String
    public let providerId: String
    public var model: String?
    public var reasoningLevel: String?
    public var permissions: ComposerPermissionChoice?
    public var parentWorkerSessionId: String?

    public static func restoredParent(worker: String?, logical: String?, legacy: String?) throws -> String? {
        if let worker, let logical, worker != logical { throw ClientConnectionError.invalidResponse }
        if let current = worker ?? logical { return current }
        // A historical key cannot authorize a write even if the text looks like a Session ID.
        if let legacy, (try? ClientSessionOwnershipContract.requireLogicalID(legacy)) != nil {
            throw ClientConnectionError.invalidResponse
        }
        return legacy
    }

    // The journal stores the worker ID. Both HTTP routes resolve the logical parent.
    public func encode(to encoder: Encoder) throws {
        try encodeRequest(to: encoder, parentKey: .parentWorkerSessionId)
    }

    private enum MessageKey: CodingKey { case initialMessage }

    struct PairedRequest: Encodable {
        let input: ClientWorkerSessionCreation
        var initialMessage: ClientCreationMessage?

        func encode(to encoder: Encoder) throws {
            try input.encodeRequest(to: encoder, parentKey: .parentLogicalSessionId)
            var values = encoder.container(keyedBy: MessageKey.self)
            try values.encodeIfPresent(initialMessage, forKey: .initialMessage)
        }
    }

    var pairedRequest: PairedRequest { PairedRequest(input: self) }

    private func encodeRequest(to encoder: Encoder, parentKey: CodingKeys) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(requestId, forKey: .requestId)
        try encodeFields(to: encoder, parentKey: parentKey)
    }

    /// The desktop bridge derives the actor from the loopback connection.
    /// The reserved worker session ID doubles as the idempotency key.
    public struct DirectUserRequest: Encodable, Sendable {
        let input: ClientWorkerSessionCreation
        public var initialMessage: ClientCreationMessage?
        private enum Keys: CodingKey { case id, idempotencyKey, initialMessage }
        public func encode(to encoder: Encoder) throws {
            var values = encoder.container(keyedBy: Keys.self)
            try values.encode(input.requestId, forKey: .id)
            try values.encode(input.requestId, forKey: .idempotencyKey)
            try values.encodeIfPresent(initialMessage, forKey: .initialMessage)
            try input.encodeFields(to: encoder, parentKey: .parentLogicalSessionId)
        }
    }

    public var directUserRequest: DirectUserRequest { DirectUserRequest(input: self) }

    private func encodeFields(to encoder: Encoder, parentKey: CodingKeys) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(projectId, forKey: .projectId)
        try values.encode(title, forKey: .title)
        try values.encode(mainRoleId, forKey: .mainRoleId)
        try values.encode(providerId, forKey: .providerId)
        try values.encodeIfPresent(model, forKey: .model)
        try values.encodeIfPresent(reasoningLevel, forKey: .reasoningLevel)
        try values.encodeIfPresent(permissions, forKey: .permissions)
        if let parentWorkerSessionId {
            try values.encode(ClientSessionOwnershipContract.requireLogicalID(parentWorkerSessionId), forKey: parentKey)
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
        case model
        case reasoningLevel
        case permissions
        case parentWorkerSessionId
        case parentLogicalSessionId
        // An unresolved historical parent cannot authorize a new child.
        case parentTaskId
    }
}

public struct ClientWorkerSessionCreationResult: Codable, Sendable, Equatable {
    /// Old offline receipts may have only a runtime row. Keep it navigable
    /// without using the row ID or an obsolete task key as write authority.
    public let workerSessionId: String?
    public var logicalSessionId: String? { workerSessionId }
    public let sessionId: String
    public let projectId: String
    public var startupOperationId: String?
    public var deliverySessionID: String { workerSessionId ?? sessionId }
    public init(workerSessionId: String, sessionId: String, projectId: String, startupOperationId: String? = nil) {
        self.workerSessionId = workerSessionId; self.sessionId = sessionId; self.projectId = projectId
        self.startupOperationId = startupOperationId
    }
}

public struct ClientWorkerSessionCreationOptions: Decodable, Sendable {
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
    public let defaultRoleId: String?

    // Project history only applies to a new top-level TaskSession. Child
    // creation keeps its implicit selection when there is a single choice.
    public func suggestedRoleID(forChild: Bool) -> String? {
        forChild && roles.count != 1 ? nil : defaultRoleId
    }

    public let providers: [Provider]
    public let providerId: String?
    public let defaultProviderId: String?
    public let taskDefaults: SessionModelSelection?
    public let childTaskDefaults: SessionModelSelection?
    public let permissionDefaults: ComposerPermissionChoice?
    public let childPermissionDefaults: ComposerPermissionChoice?
    public let models: [ClientComposerConfiguration.Model]
    public let currentModel: String?
    public let currentReasoningLevel: String?
    public let taskHierarchyCapabilities: TaskHierarchyCapabilities?
    // Legacy transport names remain stable; business code uses Role.
    enum CodingKeys: String, CodingKey {
        case schemaVersion
        case sourceSessionId
        case project
        case roles = "agents"
        case defaultRoleId
        case providers
        case providerId
        case defaultProviderId
        case taskDefaults, childTaskDefaults, permissionDefaults, childPermissionDefaults
        case models
        case currentModel
        case currentReasoningLevel
        case taskHierarchyCapabilities
    }
}

extension ClientWorkerSessionCreation {
    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        requestId = try values.decode(String.self, forKey: .requestId)
        projectId = try values.decode(String.self, forKey: .projectId)
        title = try values.decode(String.self, forKey: .title)
        mainRoleId = try values.decode(String.self, forKey: .mainRoleId)
        providerId = try values.decode(String.self, forKey: .providerId)
        model = try values.decodeIfPresent(String.self, forKey: .model)
        reasoningLevel = try values.decodeIfPresent(String.self, forKey: .reasoningLevel)
        permissions = try values.decodeIfPresent(ComposerPermissionChoice.self, forKey: .permissions)
        parentWorkerSessionId = try Self.restoredParent(
            worker: values.decodeIfPresent(String.self, forKey: .parentWorkerSessionId),
            logical: values.decodeIfPresent(String.self, forKey: .parentLogicalSessionId),
            legacy: values.decodeIfPresent(String.self, forKey: .parentTaskId))
    }
}

extension ClientWorkerSessionCreationResult {
    private enum CodingKeys: String, CodingKey {
        case workerSessionId, sessionId, projectId, startupOperationId
    }
    private enum OwnershipKeys: CodingKey { case logicalSessionId }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        let worker = try values.decodeIfPresent(String.self, forKey: .workerSessionId)
        let owner = try decoder.container(keyedBy: OwnershipKeys.self).decodeIfPresent(String.self, forKey: .logicalSessionId)
        if let worker, let owner, worker != owner { throw ClientConnectionError.invalidResponse }
        workerSessionId = (worker ?? owner).flatMap { $0.isEmpty ? nil : $0 }
        sessionId = try values.decode(String.self, forKey: .sessionId)
        projectId = try values.decode(String.self, forKey: .projectId)
        startupOperationId = try values.decodeIfPresent(String.self, forKey: .startupOperationId)
    }
}

extension ClientWorkerSessionCreationOptions {
    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        schemaVersion = try values.decode(Int.self, forKey: .schemaVersion)
        sourceSessionId = try values.decode(String.self, forKey: .sourceSessionId)
        project = try values.decode(Resource.self, forKey: .project)
        roles = try values.decode([Resource].self, forKey: .roles)
        defaultRoleId = try values.decode(String?.self, forKey: .defaultRoleId)
        try CreationTarget.validate(defaultRoleId, in: roles)
        providers = try values.decode([Provider].self, forKey: .providers)
        providerId = try values.decodeIfPresent(String.self, forKey: .providerId)
        defaultProviderId = try values.decodeIfPresent(String.self, forKey: .defaultProviderId)
        taskDefaults = try values.decodeIfPresent(SessionModelSelection.self, forKey: .taskDefaults)
        childTaskDefaults = try values.decodeIfPresent(SessionModelSelection.self, forKey: .childTaskDefaults)
        childPermissionDefaults = try values.decodeIfPresent(ComposerPermissionChoice.self, forKey: .childPermissionDefaults)
        permissionDefaults = try values.decodeIfPresent(ComposerPermissionChoice.self, forKey: .permissionDefaults)
        models = try values.decode([ClientComposerConfiguration.Model].self, forKey: .models)
        currentModel = try values.decodeIfPresent(String.self, forKey: .currentModel)
        currentReasoningLevel = try values.decodeIfPresent(String.self, forKey: .currentReasoningLevel)
        taskHierarchyCapabilities = try values.decodeIfPresent(TaskHierarchyCapabilities.self, forKey: .taskHierarchyCapabilities)
    }
}
