// Route recovery for deletion is based on the recorded allocation, never a
// Provider name, title, guessed directory, or an unverified Session cwd.
export async function inspectFailedStartupDeletion({ task, session, store, gitWorkspaces, isBusy }) {
  const blocked = (blocker = "NO_WORKSPACE_ROUTE", detail = null) => ({
    status: "unavailable", sessionId: session?.id ?? null, worktree: null, canReclaim: false, blocker, detail
  });
  const {repositoryId, target, owner, allocation, blocker, reservation} = await store.readFailedStartupAllocation(task, session);
  if (blocker) return blocked(blocker);
  if (reservation) return { status: "none", sessionId: reservation.sessionId, reservation,
    worktree: null, canReclaim: false, blocker: null };
  try {
    const inventory = await gitWorkspaces.workerSessionDeletionStatusForWorktree(repositoryId, target.worktreeId, null, task.project_id);
    const worktree = inventory.worktrees.find(row => row.worktreeId === target.worktreeId);
    if (!worktree || worktree.availability !== "available") return blocked("WORKTREE_UNAVAILABLE");
    if (worktree.isMain) return blocked("MAIN_WORKTREE");
    if (worktree.canonicalPath !== allocation.canonicalWorktreePath
      || worktree.branchName !== allocation.headIdentity.branch) return blocked();
    for (const binding of worktree.sessions ?? []) {
      const bound = binding.sessionId ? await store.getSession(binding.sessionId) : null;
      if (!bound || bound.workerSessionId !== task.id) return blocked("SHARED_WITH_ACTIVE_TASK");
      if (await isBusy(bound)) return blocked("SESSION_BUSY");
    }
    return {
      status: "available", sessionId: session?.id ?? null, repositoryId, worktree,
      // This proof authorizes the deletion inspection, not the separate
      // completed-Task reclaim operation, which still requires a live route.
      canReclaim: false,
      blocker: worktree.dirty ? "UNCOMMITTED_CHANGES"
        : worktree.mergedIntoMain === true ? null : "NOT_MERGED_INTO_MAIN",
      startupHeadOid: allocation.sourceCommitOid,
      unchangedStartupBranch: Boolean(allocation.sourceCommitOid && worktree.headOid === allocation.sourceCommitOid),
      ownershipSource: "failed-startup-allocation", startupOperationId: owner.startup_operation_id
    };
  } catch (error) {
    return blocked("WORKTREE_UNAVAILABLE", error.message);
  }
}
