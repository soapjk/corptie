import Testing
@testable import CorptieMac

struct CorptieTaskAcceptanceInteractionTests {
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
            suggestion: CorptieWorkerSessionCompletionSuggestion(
                recommended: true,
                sourceSessionId: "session:acceptance",
                assessedAt: "2026-08-20T00:00:00Z",
                taskRevision: 1,
                results: [result]
            )
        )
        #expect(CorptieWorkerSessionAcceptanceReviewState.resolve(item) == .passed)
        #expect(CorptieWorkerSessionAcceptanceReviewState.resolve(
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
        #expect(CorptieWorkerSessionAcceptanceReviewState.resolve(item) == .manuallyRejected)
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
    assessment: CorptieWorkerSessionAcceptanceAssessment?,
    suggestion: CorptieWorkerSessionCompletionSuggestion?
) -> CorptieWorkerSession {
    CorptieWorkerSession(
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
    results: [CorptieWorkerSessionAcceptanceResult]
) -> CorptieWorkerSessionAcceptanceAssessment {
    CorptieWorkerSessionAcceptanceAssessment(
        status: status,
        taskRevision: 1,
        sourceSessionId: "session:acceptance",
        assessedAt: "2026-08-20T00:00:00Z",
        results: results
    )
}

private func acceptanceResult(verdict: String) -> CorptieWorkerSessionAcceptanceResult {
    CorptieWorkerSessionAcceptanceResult(
        criterion: "Criterion",
        verdict: verdict,
        evidence: [
            CorptieWorkerSessionAcceptanceEvidence(summary: "Verified", reference: "swift test")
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
        workerSessionId: nil,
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
