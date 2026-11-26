import Testing
@testable import CorptieMac

struct RepositoryWorktreeCleanupPolicyTests {
    @Test func keepsOnlyMergedCleanAvailableWorktreesWithoutSessions() {
        let eligible = RepositoryWorktreeCleanupPolicy.eligibleWorktrees(from: [
            worktree(id: "main", isMain: true),
            worktree(id: "eligible"),
            worktree(id: "unmerged", merged: false),
            worktree(id: "dirty", dirty: true),
            worktree(id: "unknown-dirty-state", dirty: nil),
            worktree(id: "missing", availability: "missing"),
            worktree(id: "owned", sessions: [
                RepositoryWorktreeSession(
                    logicalSessionId: "logical:one",
                    sessionId: "session:one",
                    title: "Session",
                    active: false
                )
            ])
        ])

        #expect(eligible.map(\.worktreeId) == ["eligible"])
    }

    private func worktree(
        id: String,
        isMain: Bool = false,
        availability: String = "available",
        merged: Bool = true,
        dirty: Bool? = false,
        sessions: [RepositoryWorktreeSession] = []
    ) -> RepositoryWorktreeStatus {
        RepositoryWorktreeStatus(
            worktreeId: id,
            path: "/repo/\(id)",
            isMain: isMain,
            availability: availability,
            headOid: "0123456789",
            branchName: id,
            state: "ready",
            dirty: dirty,
            mergedIntoMain: merged,
            synchronizedWithMain: true,
            serviceContainsChanges: false,
            aheadOfMain: 0,
            behindMain: 0,
            pendingIntegration: false,
            sessions: sessions,
            gitHubPush: nil
        )
    }
}
