import Foundation

/// Provider-neutral execution state shared by desktop and device clients.
public enum SessionExecutionState: String, Sendable, CaseIterable {
    case running, blocked, complete, failed, cancelled

    public init?(executionStatus: String?) {
        switch executionStatus?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "running", "working", "processing": self = .running
        case "blocked": self = .blocked
        case "completed", "complete", "idle": self = .complete
        case "failed": self = .failed
        case "cancelled", "canceled", "interrupted": self = .cancelled
        default: return nil
        }
    }

    public var label: String {
        switch self {
        case .running: "Running"
        case .blocked: "Blocked"
        case .complete: "Complete"
        case .failed: "Failed"
        case .cancelled: "Interrupted"
        }
    }
}

/// The same durable turn that supplies Session.executionStatus, also included on historical prompts.
public struct ConversationExecutionTurn: Codable, Hashable, Sendable {
    public let turnId: String
    public let bindingId: String
    public let status: String
    public let startedAt: String?
    public let endedAt: String?

    public var processState: ConversationProcessState? {
        switch SessionExecutionState(executionStatus: status) {
        case .running: .running
        case .blocked: .waiting
        case .complete: .completed
        case .failed: .failed
        case .cancelled: .cancelled
        case nil: nil
        }
    }

    public static func resolve<Item>(_ entry: ConversationEntry<Item>, current: Self?) -> Self? {
        guard case .process(let id, let items) = entry.kind else { return nil }
        let historical = entry.executionTurn
        guard let current, current.turnId == (items.first?.timelineTurnID ?? id),
              historical == nil || historical?.bindingId == current.bindingId else { return historical }
        if historical?.endedAt != nil && current.endedAt == nil { return historical }
        return current
    }
}
