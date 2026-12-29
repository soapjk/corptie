import Foundation

/// Read-only join for the Work outline. A list's currentSessionId addresses a
/// Session row, never a logical owner. This projection grants no command route.
public struct TaskActivityBinding: Sendable {
    public enum Key: Hashable, Sendable {
        case logical(String)
        case row(String)
    }

    public let key: Key
    private let workerSessionID: String
    private let projectID: String
    private let purpose: SessionPurpose

    public init?(workerSessionID: String, projectID: String, logicalSessionID: String?, currentSessionID: String?,
                 archived: Bool, lifecycleState: String, purpose: SessionPurpose?, processingSource: String? = nil) {
        let purpose = purpose ?? .ordinary
        guard !archived, purpose.supportsActivityBinding(workerSessionID: workerSessionID, processingSource: processingSource),
              !workerSessionID.isEmpty, !projectID.isEmpty else { return nil }
        self.workerSessionID = workerSessionID
        self.projectID = projectID
        self.purpose = purpose
        if let logicalSessionID, !logicalSessionID.isEmpty {
            key = .logical(logicalSessionID)
        } else if let currentSessionID, !currentSessionID.isEmpty {
            key = .row(currentSessionID)
        } else {
            return nil
        }
    }

    /// Call only with the exact row or unique logical projection selected by
    /// `key`. A previous runtime projection may share the worker ID.
    public func matches(workerSessionID: String?, projectID: String?, kind: String?, purpose: SessionPurpose?,
                        archived: Bool, lifecycleState: String?) -> Bool {
        guard !archived, projectID == self.projectID,
              (purpose ?? .ordinary) == self.purpose, kind == nil || kind == "worker" else { return false }
        // Integration workers must carry the explicit worker ID on both sides.
        if self.purpose == .temporaryProcessing { return kind == "worker" && workerSessionID == self.workerSessionID }
        if let workerSessionID { return workerSessionID == self.workerSessionID }
        // A uniquely resolved worker projection may omit a redundant owner field.
        if case .logical = key { return kind == "worker" }
        return false
    }
}

/// Execution of the Session bound to a Task; distinct from the Task lifecycle.
public enum TaskSessionActivity: String, Equatable, Sendable, CaseIterable {
    case noSession, processing, waitingForInput, idle, paused, interrupted, failed, unknown

    public static func resolve(hasBinding: Bool, sessionExecutionStatus: String?,
                               taskExecutionStatus: String?) -> Self {
        guard hasBinding else { return .noSession }
        let raw = sessionExecutionStatus ?? taskExecutionStatus
        if raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "paused" { return .paused }
        switch SessionExecutionState(executionStatus: raw) {
        case .running: return .processing
        case .blocked: return .waitingForInput
        case .complete: return .idle
        case .cancelled: return .interrupted
        case .failed: return .failed
        case nil: return .unknown
        }
    }

    public var labelKey: String {
        switch self {
        case .noSession: "No Session"
        case .processing: "Processing"
        case .waitingForInput: "Waiting for Input"
        case .idle: "Idle"
        case .paused: "Paused"
        case .interrupted: "Interrupted"
        case .failed: "Failed"
        case .unknown: "Unknown"
        }
    }

    public enum IndicatorTone: Sendable { case connected, green, orange, red, secondary }

    /// Retain the desktop lifecycle fallback only when no runtime state is known.
    public func indicatorTone(lifecycleState: String = "") -> IndicatorTone {
        switch self {
        case .processing: return .connected
        case .waitingForInput, .paused: return .orange
        case .failed: return .red
        case .idle, .interrupted: return .secondary
        case .noSession, .unknown:
            switch lifecycleState.lowercased() {
            case "completed", "complete": return .green
            case "blocked", "failed": return .red
            case "running", "in_progress", "active": return .connected
            default: return .secondary
            }
        }
    }
}
