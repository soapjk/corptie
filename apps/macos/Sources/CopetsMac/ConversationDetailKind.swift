import Foundation
import CorptieClientCore

/// Presentation classification only. Session remains the executor and owner
/// of runtime capabilities; no new backend actor or lifecycle is introduced.
enum ConversationDetailKind: String {
    case chatDetail, projectDetail, taskDetail

    static func resolve(_ kind: SessionKind) -> Self? {
        switch ConversationInspectorKind.resolve(sessionKind: kind.rawValue, workerSessionID: nil, projectID: nil) {
        case .chat: .chatDetail
        case .project: .projectDetail
        case .task: .taskDetail
        case .legacy: nil
        }
    }

    static func nonempty(_ text: String?) -> String? {
        guard let value = text?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty else { return nil }
        return value
    }
}
