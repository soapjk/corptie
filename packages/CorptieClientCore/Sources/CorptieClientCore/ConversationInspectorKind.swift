import Foundation

public enum ConversationInspectorKind: String, Sendable {
    case chat, project, task, legacy
    public static func resolve(sessionKind: String?, taskID: String?, projectID: String?) -> Self {
        switch sessionKind {
        case "assistantChat": return .chat
        case "projectChat", "workChat": return .project
        case "worker": return .task
        default: return .legacy
        }
    }
}
