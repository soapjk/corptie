import Foundation

/// Provider-neutral visual meaning of one Timeline item. Raw provider item
/// types remain transport details; every client routes UI through this value.
public enum ConversationPresentationKind: String, Equatable, Sendable {
    case userMessage
    case agentMessage
    case collaborationMessage
    case collaborationConfirmation
    case automationEvent
    case systemEvent
    case approval
    case userInput
    case executionPlan
    case unknown

    public static func isCommentary(type: String, presentationRole: String?) -> Bool {
        resolve(type: type, presentationRole: presentationRole) == .agentMessage
            && presentationRole?.lowercased() == "commentary"
    }

    /// Formal messages are the only Timeline items allowed to advance
    /// Project/Task ordering: user messages and final model replies.
    public static func isFormalMessage(type: String, presentationRole: String?) -> Bool {
        switch resolve(type: type, presentationRole: presentationRole) {
        case .userMessage:
            return true
        case .agentMessage:
            return presentationRole?.lowercased() == "final_answer"
        default:
            return false
        }
    }

    public static func resolve(type: String, presentationRole: String?) -> Self {
        switch presentationRole?.lowercased() {
        case "collaboration_confirmation": return .collaborationConfirmation
        case "collaboration": return .collaborationMessage
        case "automation": return .automationEvent
        case "system_event": return .systemEvent
        default: break
        }
        switch type {
        case "collaborationConfirmation": return .collaborationConfirmation
        case "automationEvent": return .automationEvent
        case "userMessage": return .userMessage
        case "agentMessage": return .agentMessage
        case "choice", "approval": return .approval
        case "userInput": return .userInput
        case "plan", "executionPlan", "executionChecklist": return .executionPlan
        default: return .unknown
        }
    }
}

public struct ClientCollaborationPresentation: Equatable, Sendable {
    public let isConfirmation: Bool
    public let isChannelAuthorization: Bool
    public let direction: String?
    public let sourceSession: String?
    public let targetSession: String?
    public let sourceProject: String?
    public let targetProject: String?
    public let sourceWorkerSessionID: String?
    public let targetWorkerSessionID: String?
    public let messageKind: String
    public let status: String
    public let body: String
    public let confirmationID: String?
    public let channelID: String?

    /// Cached first-contact prompts can outlive the server upgrade while a device is offline.
    public static func confirmationStatus(_ status: String?, authorizationKind: String?, recipientSessionId: String?) -> String {
        let value = (status ?? "pending").lowercased()
        if value == "pending", authorizationKind == "session_channel", recipientSessionId?.isEmpty == false {
            return "failed"
        }
        return value
    }

    public var isPendingConfirmation: Bool {
        isConfirmation && isChannelAuthorization && status.lowercased() == "pending" && confirmationID != nil
    }
}

public extension ClientMessage {
    var presentationKind: ConversationPresentationKind {
        .resolve(type: type, presentationRole: presentationRole)
    }

    var collaborationPresentation: ClientCollaborationPresentation? {
        let kind = presentationKind
        guard kind == .collaborationMessage || kind == .collaborationConfirmation else { return nil }
        let rawStatus = collaborationConfirmationStatus ?? collaborationProcessingStatus ?? self.status
        let status = kind == .collaborationConfirmation
            ? ClientCollaborationPresentation.confirmationStatus(rawStatus, authorizationKind: collaborationAuthorizationKind,
                recipientSessionId: collaborationRecipientSessionId)
            : (rawStatus ?? "queued")
        return ClientCollaborationPresentation(
            isConfirmation: kind == .collaborationConfirmation,
            isChannelAuthorization: collaborationAuthorizationKind == "session_channel",
            direction: collaborationDirection,
            sourceSession: displayName(collaborationInitiatorSessionTitle, fallbackID: collaborationInitiatorSessionId),
            targetSession: displayName(collaborationRecipientSessionTitle, fallbackID: collaborationRecipientSessionId),
            sourceProject: displayName(collaborationSourceProjectName, fallbackID: collaborationSourceProjectId),
            targetProject: displayName(collaborationTargetProjectName, fallbackID: collaborationTargetProjectId),
            sourceWorkerSessionID: nonEmpty(collaborationSourceWorkerSessionId),
            targetWorkerSessionID: nonEmpty(collaborationTargetWorkerSessionId),
            messageKind: nonEmpty(collaborationMessageKind) ?? "message",
            status: status,
            body: nonEmpty(presentationText) ?? nonEmpty(text) ?? "协作消息正文不可用",
            confirmationID: nonEmpty(collaborationConfirmationId),
            channelID: nonEmpty(collaborationChannelId)
        )
    }

    private func nonEmpty(_ value: String?) -> String? {
        guard let value = value?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty else {
            return nil
        }
        return value
    }

    /// The message's own failure reason, so a reply card with zero steps can
    /// still explain itself instead of opening to an empty panel.
    var timelineDispatchBlockCode: String? { executionBlock?.code }
    var timelineFailureDetail: String? {
        nonEmpty(processingError) ?? nonEmpty(executionBlock?.message)
    }

    private func displayName(_ value: String?, fallbackID: String?) -> String? {
        nonEmpty(value) ?? nonEmpty(fallbackID)
    }
}
