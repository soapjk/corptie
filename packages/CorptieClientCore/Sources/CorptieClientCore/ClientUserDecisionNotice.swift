import Foundation

/// A host-authored notification; approval remains an explicit conversation action.
public struct ClientUserDecisionNotice: Decodable, Equatable, Sendable {
    public let id: String
    public let sessionId: String
    public let title: String
    public let body: String
    public let occurredAt: String
    public var jobId: String? = nil
    public var messageId: String? = nil
    public var resolved: Bool? = nil
    public var notification: OperationNotificationEvent? {
        guard resolved != true, let date = ClientAutomationNotificationBatch.date(occurredAt) else { return nil }
        var event = OperationNotificationEvent(id: id, category: .worktree, outcome: .attention,
            name: title, summary: body, sessionID: sessionId, jobID: jobId, occurredAt: date)
        event.decisionMessageID = messageId
        return event
    }
}
