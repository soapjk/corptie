import Foundation

public enum SessionCreationScene: String, CaseIterable, Sendable {
    case chat, task, childTask, shadow, projectChat, temporaryProcessing
}

public struct SessionModelSelection: Codable, Equatable, Sendable {
    public var providerId: String?
    public var model: String?
    public var reasoningLevel: String?
    public var serviceTier: String?

    public init(providerId: String? = nil, model: String? = nil, reasoningLevel: String? = nil, serviceTier: String? = nil) {
        self.providerId = providerId
        self.model = model
        self.reasoningLevel = reasoningLevel
        self.serviceTier = serviceTier
    }
}

public struct TaskCreationDefaults: Codable, Equatable, Sendable {
    public var providerId: String?
    public var model: String?
    public var reasoningLevel: String?
    public var serviceTier: String?
    public private(set) var scenes: [String: SessionModelSelection]?

    public init(providerId: String? = nil, model: String? = nil, reasoningLevel: String? = nil, serviceTier: String? = nil) {
        self.providerId = providerId; self.model = model; self.reasoningLevel = reasoningLevel
        self.serviceTier = serviceTier
    }

    // Pin legacy shared selections before editing that Task for the first time.
    public subscript(scene: SessionCreationScene) -> SessionModelSelection {
        get {
            if scene != .task, let selection = scenes?[scene.rawValue] { return selection }
            if scene == .shadow { return .init() }
            return .init(providerId: providerId, model: model, reasoningLevel: reasoningLevel, serviceTier: serviceTier)
        }
        set {
            guard self[scene] != newValue else { return }
            var values = scenes ?? [:]
            if scene == .task {
                for other in SessionCreationScene.allCases where other != .task && other != .shadow {
                    values[other.rawValue] = self[other]
                }
                providerId = newValue.providerId
                model = newValue.model
                reasoningLevel = newValue.reasoningLevel
                serviceTier = newValue.serviceTier
            } else {
                values[scene.rawValue] = newValue
            }
            scenes = values
        }
    }
}

public struct TaskCreationSettings: Decodable, Sendable {
    public struct Provider: Decodable, Identifiable, Sendable {
        public let id: String
        public let name: String
        public let available: Bool
        public let supportsPermissions: Bool
        public let supportsBackground: Bool
        public let supportsModels: Bool
        public let supportsReasoning: Bool
        public let supportsServiceTier: Bool?
    }
    public struct Model: Decodable, Identifiable, Sendable {
        public let id: String
        public let name: String
        public let reasoningLevels: [String]
        public let defaultReasoningLevel: String?
        public let serviceTiers: [ClientModelServiceTier]?
    }
    public let schemaVersion: Int
    public let serverId: String
    public let revision: String
    public let readOnly: Bool
    public let permissions: ComposerPermissionChoice
    public let permissionOverrides: [String: ComposerPermissionChoice]
    public let value: TaskCreationDefaults
    public let defaultProviderId: String?
    public let selectedProviderId: String?
    public let providers: [Provider]
    public let models: [Model]
    public let currentModel: String?
    public let currentReasoningLevel: String?
    public let modelError: String?
}
