import Testing
@testable import CorptieMac

struct ManagedWorktreeDeletionPolicyTests {
    @Test func eligibilityRequiresMergedCleanAvailableUnassociatedSafeWorktree() {
        let eligible = worktree(id: "eligible")
        let worktrees = [
            worktree(id: "main", isMain: true),
            eligible,
            worktree(id: "unmerged", merged: false),
            worktree(id: "dirty", dirty: true),
            worktree(id: "occupied", associations: [association(workerSessionId: nil)]),
            worktree(id: "owned", associations: [association(workerSessionId: "task:one")]),
            worktree(id: "locked", isLocked: true),
            worktree(id: "operating", operationState: "rebase")
        ]

        #expect(ManagedWorktreeDeletionPolicy.eligibleWorktrees(from: worktrees) == [eligible])
        #expect(ManagedWorktreeDeletionPolicy.blocker(for: worktrees[2])?.code == "NOT_MERGED_INTO_MAIN")
        #expect(ManagedWorktreeDeletionPolicy.blocker(for: worktrees[3])?.code == "UNCOMMITTED_CHANGES")
        #expect(ManagedWorktreeDeletionPolicy.blocker(for: worktrees[4])?.code == "WORKTREE_IN_USE")
        #expect(ManagedWorktreeDeletionPolicy.blocker(for: worktrees[5])?.code == "TASK_ASSOCIATED")
        #expect(ManagedWorktreeDeletionPolicy.blocker(for: worktrees[5])?.reason.contains("CorptieTask") == true)
        #expect(ManagedWorktreeDeletionPolicy.blocker(for: worktrees[5])?.reason.contains("task:one") == true)
        #expect(ManagedWorktreeDeletionPolicy.blocker(for: worktrees[5])?.reason.contains("Complete or move it") == true)
    }

    @Test func linkedMaintenanceCheckoutCannotBeCleanedEvenWhenMergedAndIdle() {
        var linked = worktree(id: "develop")
        linked.isProjectMaintenance = true
        #expect(!linked.isMain)
        #expect(ManagedWorktreeDeletionPolicy.blocker(for: linked)?.code == "PROJECT_MAINTENANCE_WORKTREE")
        #expect(ManagedWorktreeDeletionPolicy.eligibleWorktrees(from: [linked]).isEmpty)
    }

    @Test func cleanupProgressShowsExactOrdinalAndQuotedGitCommands() {
        let progress = WorktreeCleanupProgress.deleting(
            worktree(id: "feature's worktree"),
            mainPath: "/repo path",
            currentIndex: 2,
            total: 3
        )

        #expect(progress.currentIndex == 2)
        #expect(progress.completed == 1)
        #expect(progress.fraction == 1.0 / 3.0)
        #expect(progress.command == "git -C '/repo path' worktree remove '/repo/feature'\\''s worktree' && git -C '/repo path' branch -d 'feature'\\''s worktree'")
    }

    @Test func backendScanBlockerIsAuthoritativeForCleanupEligibility() {
        let blocker = ManagedWorktreeDeletionBlocker(
            code: "TASK_ASSOCIATED",
            reason: "Blocked by CorptieTask “Follow-up” (task:new)."
        )
        let blocked = worktree(id: "blocked", deletionBlocker: blocker)

        #expect(ManagedWorktreeDeletionPolicy.blocker(for: blocked) == blocker)
        #expect(ManagedWorktreeDeletionPolicy.eligibleWorktrees(from: [blocked]).isEmpty)
    }

    private func association(workerSessionId: String?) -> ManagedWorktreeAssociation {
        .init(
            logicalSessionId: "logical:one", sessionId: "session:one", title: "Session",
            active: true, workerSessionId: workerSessionId, taskTitle: workerSessionId == nil ? nil : "CorptieTask"
        )
    }

    private func worktree(
        id: String,
        isMain: Bool = false,
        merged: Bool = true,
        dirty: Bool? = false,
        associations: [ManagedWorktreeAssociation] = [],
        isLocked: Bool = false,
        operationState: String? = nil,
        deletionBlocker: ManagedWorktreeDeletionBlocker? = nil
    ) -> ManagedWorktree {
        .init(
            worktreeId: id, path: "/repo/\(id)", isMain: isMain, availability: "available",
            headOid: "head", branchName: id, isDetached: false, isLocked: isLocked, lockReason: nil,
            isPrunable: false, pruneReason: nil, state: "ready", dirty: dirty, statusSummary: "",
            diffStat: "", changedFiles: [], operationState: operationState, conflictFiles: [],
            mergedIntoMain: merged, synchronizedWithMain: true, aheadOfMain: 0, behindMain: 0,
            pendingIntegration: false, associations: associations, deletionBlocker: deletionBlocker
        )
    }
}
