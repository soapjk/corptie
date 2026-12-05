import SwiftUI

/// Appearance and reading variants. Workspace structure and execution semantics stay shared.
public enum ConversationSkin: String, CaseIterable, Sendable {
    case codexFlat

    public static let defaultSessionSkin = Self.codexFlat

    public var showsTimelineTimeSeparators: Bool { false }

    public func surface(for role: ConversationSurfaceRole) -> ConversationSurfaceStyle {
        switch role {
        case .assistant, .project: return .plain
        case .user: return .bubble
        case .composer: return .neutral
        case .process, .plan, .structured, .inspector, .interaction: return .legacy
        }
    }
}

public enum ConversationSurfaceRole: Sendable {
    case user, assistant, process, plan, inspector, project, structured, composer, interaction

}

public enum ConversationSurfaceStyle: Equatable, Sendable {
    case legacy, plain, bubble, neutral
}

private struct ConversationSkinKey: EnvironmentKey {
    static let defaultValue = ConversationSkin.codexFlat
}

public extension EnvironmentValues {
    var conversationSkin: ConversationSkin {
        get { self[ConversationSkinKey.self] }
        set { self[ConversationSkinKey.self] = newValue }
    }
}
