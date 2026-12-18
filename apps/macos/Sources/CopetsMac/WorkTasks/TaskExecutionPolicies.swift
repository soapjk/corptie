import SwiftUI
import CorptieClientCore
import CorptieConversation

enum CorptieTaskExecutionStartDecision: Equatable {
    case restoreWorkspace
    case resume(sessionId: String)
    case createSession(roleId: String)
    case chooseAgent

    static func resolve(workspaceRetired: Bool, currentSessionId: String?, mainRoleId: String?) -> Self {
        if workspaceRetired {
            return .restoreWorkspace
        }
        if let currentSessionId = normalized(currentSessionId) {
            return .resume(sessionId: currentSessionId)
        }
        if let mainRoleId = normalized(mainRoleId) {
            return .createSession(roleId: mainRoleId)
        }
        return .chooseAgent
    }

    private static func normalized(_ value: String?) -> String? {
        guard let value = value?.trimmingCharacters(in: .whitespacesAndNewlines),
              !value.isEmpty else {
            return nil
        }
        return value
    }
}
