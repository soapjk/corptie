import SwiftUI
import CorptieClientCore
import CorptieConversation

// MARK: - CorptieWorkerSession 混合看板

enum ProjectDiscussionRouteDecision: Equatable {
    case open(sessionId: String)
    case create

    static func resolve(projectId: String, sessions: [TaskSession]) -> Self {
        if let session = sessions.first(where: {
            $0.projectId == projectId && $0.resolvedSessionKind == .projectChat
        }) {
            return .open(sessionId: session.id)
        }
        return .create
    }
}

struct CorptieTaskAutomaticAcceptancePresentation: Equatable {
    enum State: Equatable {
        case passed
        case notPassed
        case notAssessed
    }

    let state: State
    let results: [CorptieWorkerSessionAcceptanceResult]

    static func resolve(
        assessment: CorptieWorkerSessionAcceptanceAssessment?,
        suggestion: CorptieWorkerSessionCompletionSuggestion?
    ) -> Self {
        if let assessment {
            return Self(
                state: assessment.status == "passed" ? .passed : .notPassed,
                results: assessment.results
            )
        }
        if let suggestion, suggestion.recommended {
            return Self(state: .passed, results: suggestion.results)
        }
        return Self(state: .notAssessed, results: [])
    }
}

enum CorptieWorkerSessionAcceptanceReviewState: Equatable {
    case passed
    case manuallyRejected
    case unavailable

    static func resolve(_ task: CorptieWorkerSession) -> Self {
        if task.acceptanceAssessment?.status == "rejected" {
            return .manuallyRejected
        }
        if task.completionSuggestion?.recommended == true {
            return .passed
        }
        return .unavailable
    }
}

typealias CorptieTaskBoundSessionActivity = TaskSessionActivity

extension TaskSessionActivity {
    static func resolve(task: CorptieWorkerSession, sessions: [TaskSession]) -> Self {
        let currentSessionId = task.currentSessionId
        let boundSession = ConsoleTaskSelectionPolicy.session(for: task, in: sessions)

        return Self.resolve(hasBinding: currentSessionId?.isEmpty == false || boundSession != nil,
            sessionExecutionStatus: boundSession?.executionTaskStatus.rawValue,
            taskExecutionStatus: task.executionStatus)
    }

    @MainActor var label: String {
        L10n(labelKey)
    }

    var color: Color {
        switch self {
        case .processing: .blue
        case .waitingForInput, .paused: .orange
        case .idle, .interrupted: .secondary
        case .failed: .red
        case .noSession, .unknown: .secondary
        }
    }
}
