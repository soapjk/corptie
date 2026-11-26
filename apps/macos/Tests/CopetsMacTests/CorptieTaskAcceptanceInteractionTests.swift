import Testing
@testable import CorptieMac

struct CorptieTaskAcceptanceInteractionTests {
    @Test func completionRetrySkipsAnAlreadyCompletedCorptieTask() {
        for status in ["done", "complete", "completed"] {
            #expect(CorptieTaskCompletionBackgroundDecision.resolve(status: status) == .alreadyCompleted)
        }
        #expect(CorptieTaskCompletionBackgroundDecision.resolve(status: "in_progress") == .submit)
        for status in ["in_progress", "doing", "running"] {
            #expect(CorptieTaskCompletionBackgroundDecision.requiresExplicitUserConfirmation(status: status))
        }
        #expect(!CorptieTaskCompletionBackgroundDecision.requiresExplicitUserConfirmation(status: "review"))
    }

    @Test func statusOverrideUsesBackgroundSubmissionOnlyAfterTheRequiredConfirmation() {
        #expect(CorptieTaskEditSubmissionPolicy.submitsInBackground(statusChanged: true))
        #expect(!CorptieTaskEditSubmissionPolicy.submitsInBackground(statusChanged: false))
    }

    @Test func passedAssessmentPresentsItsConclusionDetails() {
        let result = acceptanceResult(verdict: "passed")
        let presentation = CorptieTaskAutomaticAcceptancePresentation.resolve(
            assessment: acceptanceAssessment(status: "passed", results: [result]),
            suggestion: nil
        )

        #expect(presentation.state == .passed)
        #expect(presentation.results == [result])
    }

    @Test func failedAssessmentPresentsItsConclusionDetails() {
        let result = acceptanceResult(verdict: "failed")
        let presentation = CorptieTaskAutomaticAcceptancePresentation.resolve(
            assessment: acceptanceAssessment(status: "not_proven", results: [result]),
            suggestion: nil
        )

        #expect(presentation.state == .notPassed)
        #expect(presentation.results == [result])
    }

    @Test func missingAssessmentPresentsExplicitEmptyStateData() {
        let presentation = CorptieTaskAutomaticAcceptancePresentation.resolve(
            assessment: nil,
            suggestion: nil
        )

        #expect(presentation.state == .notAssessed)
        #expect(presentation.results.isEmpty)
    }

    @Test func acceptanceReviewIsAvailableOnlyForAPassingSuggestion() {
        let result = acceptanceResult(verdict: "passed")
        let item = makeAcceptanceCorptieTask(
            assessment: acceptanceAssessment(status: "passed", results: [result]),
            suggestion: CorptieTaskCompletionSuggestion(
                recommended: true,
                sourceSessionId: "session:acceptance",
                assessedAt: "2026-08-20T00:00:00Z",
                taskRevision: 1,
                results: [result]
            )
        )
        #expect(CorptieTaskAcceptanceReviewState.resolve(item) == .passed)
        #expect(CorptieTaskAcceptanceReviewState.resolve(
            makeAcceptanceCorptieTask(assessment: nil, suggestion: nil)
        ) == .unavailable)
    }

    @Test func rejectedAssessmentPresentsTheManualRejectionState() {
        let item = makeAcceptanceCorptieTask(
            assessment: acceptanceAssessment(
                status: "rejected",
                results: [acceptanceResult(verdict: "passed")]
            ),
            suggestion: nil
        )
        #expect(CorptieTaskAcceptanceReviewState.resolve(item) == .manuallyRejected)
    }

    @Test func projectDiscussionOpensItsExistingBoundSession() {
        let existing = makeProjectSession(id: "session:discussion", projectId: "project:one")
        #expect(ProjectDiscussionRouteDecision.resolve(
            projectId: "project:one",
            sessions: [existing]
        ) == .open(sessionId: existing.id))
    }

    @Test func projectDiscussionUsesCreationFlowWhenNoBoundSessionExists() {
        let other = makeProjectSession(id: "session:other", projectId: "project:other")
        #expect(ProjectDiscussionRouteDecision.resolve(
            projectId: "project:one",
            sessions: [other]
        ) == .create)
    }
}

private func makeAcceptanceCorptieTask(
    assessment: CorptieTaskAcceptanceAssessment?,
    suggestion: CorptieTaskCompletionSuggestion?
) -> CorptieTask {
    CorptieTask(
        id: "task:acceptance",
        projectId: "project:one",
        title: "Acceptance",

        priority: "medium",
        lifecycleState: "in_progress",
        mainRoleId: nil,
        currentSessionId: nil,
        executionStatus: "idle",
        acceptanceAssessment: assessment,
        completionSuggestion: suggestion,
        createdAt: "2026-08-20T00:00:00Z",
        updatedAt: "2026-08-20T00:00:00Z"
    )
}

private func acceptanceAssessment(
    status: String,
    results: [CorptieTaskAcceptanceResult]
) -> CorptieTaskAcceptanceAssessment {
    CorptieTaskAcceptanceAssessment(
        status: status,
        taskRevision: 1,
        sourceSessionId: "session:acceptance",
        assessedAt: "2026-08-20T00:00:00Z",
        results: results
    )
}

private func acceptanceResult(verdict: String) -> CorptieTaskAcceptanceResult {
    CorptieTaskAcceptanceResult(
        criterion: "Criterion",
        verdict: verdict,
        evidence: [
            CorptieTaskAcceptanceEvidence(summary: "Verified", reference: "swift test")
        ]
    )
}

private func makeProjectSession(id: String, projectId: String) -> TaskSession {
    TaskSession(
        id: id,
        title: id,
        agent: "Agent",
        roleId: "agent:one",
        sessionKind: .projectChat,
        projectId: projectId,
        taskId: nil,
        status: .complete,
        progress: 1,
        summary: "",
        suggestedOptions: nil,
        suggestedPrompt: nil,
        activityStatus: nil,
        updatedAt: "2026-08-19T00:00:00Z",
        accent: .cyan,
        archived: false,
        pinned: false,
        sortOrder: nil,
        capabilities: nil,
        external: nil,
        actions: nil,
    )
}
