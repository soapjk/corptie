// Project-level scheduling policy shared by every Provider. Plan reservations
// serialize integration jobs; only execution barriers hold Session dispatch.
export function unresolvedMergeTarget(job) {
  if (!["queued", "running", "paused", "cancellation_requested", "replanning"].includes(job?.status)) return null;
  const plan = job.details?.plan;
  if (!plan || plan.operationType === "sync") return null;
  const item = plan.items?.find(item => item.worktreeId === job.details.currentWorktreeId);
  // Other paused jobs can observe the same MERGE_HEAD in dispatchSafety. Only
  // the job whose own merge stopped in conflict owns the target.
  return item?.mergeStatus === "conflict" ? plan.targetWorktreeId ?? plan.mainWorktreeId : null;
}

export function worktreeDispatchBlocker(store, reference) {
  const logical = reference.logicalSession ?? (reference.logicalSessionId ? store.getLogicalSession?.(reference.logicalSessionId) : null)
    ?? store.getLogicalSessionByLegacySessionId?.(reference.sessionId);
  const taskId = logical?.taskId ?? store.getSession?.(logical?.legacySessionId ?? reference.sessionId)?.taskId;
  if(taskId && store.selectOne?.("SELECT 1 FROM child_task_delivery_operations WHERE child_task_id=? AND state IN ('queued','running','waiting') LIMIT 1",[taskId])) {
    return {reason:"CHILD_DELIVERY_IN_PROGRESS",worktreeId:logical?.activeWorkspaceId ?? null,message:"子任务已验收，正在自动交付和清理。"};
  }
  if (taskId && ["deleting", "delete_failed"].includes(store.getTask?.(taskId)?.deletion_status)) return {
    reason: "TASK_DELETION_IN_PROGRESS", worktreeId: logical?.activeWorkspaceId ?? null,
    message: "任务正在删除或等待删除恢复，暂不启动新的执行。"
  };
  if (!logical?.repositoryId || !logical.activeWorkspaceId) return null;
  const workspaceId=logical.activeWorkspaceId;
  const jobs=store.listWorktreeIntegrationJobsForWorktree?.(logical.repositoryId,workspaceId)
    ?? [store.getLatestWorktreeIntegrationJob?.(logical.repositoryId)].filter(Boolean);
  for(const job of jobs) {
    const blocker=integrationDispatchBlocker(store,logical,workspaceId,job);
    if(blocker) return blocker;
  }
  return null;
}

function integrationDispatchBlocker(store,logical,workspaceId,job) {
  const safety = job.details?.dispatchSafety;
  const safetyCurrent = (safety?.verifiedRevision ?? 0) === (job.details?.dispatchRevision ?? 0);
  const blocked = reason => ({ reason, jobId: job.id, worktreeId: workspaceId,
    message: reason === "WORKTREE_CONFLICT_OR_RECOVERY"
      ? "Message received; the Worktree needs conflict resolution or recovery."
      : "Message received; waiting for Worktree integration to finish." });
  // Canceled jobs may leave a real merge/rebase behind. Canceling a job is
  // never permission to write into its unresolved Git operation.
  if (safety?.blockedWorktreeIds?.includes(workspaceId)) return blocked("WORKTREE_CONFLICT_OR_RECOVERY");
  if (job.status === "canceled" && job.phase === "canceled_conflict_preserved" && !safety
    && (job.details.plan.reservedWorktreeIds ?? job.details.plan.items?.map(item => item.worktreeId))?.includes(workspaceId)) {
    return blocked("WORKTREE_CONFLICT_OR_RECOVERY");
  }
  const active = ["queued", "running", "paused", "cancellation_requested", "replanning"].includes(job.status);
  if (!active) return null;
  const plan = job.details?.plan;
  if (plan?.orchestration || plan?.taskScope) {
    const state = job.details.graphExecution;
    const step = state?.steps[state.index];
    if (job.status === "paused" && ["awaiting_integration_acceptance", "recovery_required"].includes(job.phase)
      && step?.kind === "acceptance" && workspaceId === step.targetWorktreeId
      && (logical.taskId ?? store.getSession?.(logical.legacySessionId)?.taskId) === step.rootTaskId) return null;
    if (job.status === "paused"
      && safetyCurrent && safety?.safeWorktrees?.some(tree => tree.worktreeId === workspaceId)) return null;
    return plan.reservedWorktreeIds?.includes(workspaceId) ? blocked("WORKTREE_INTEGRATION_IN_PROGRESS") : null;
  }
  const affected = job.details?.automaticFollow || plan?.operationType === "sync"
    ? plan?.items?.some(item => item.worktreeId === workspaceId && !item.isMain
      && !["completed", "already_integrated", "recovered"].includes(item.mergeStatus))
    : plan?.items?.some(item => item.worktreeId === workspaceId);
  if (!affected) return null;
  if (job.status === "paused" && safetyCurrent && safety?.safeWorktrees?.some(tree => tree.worktreeId === workspaceId)) return null;
  return blocked("WORKTREE_INTEGRATION_IN_PROGRESS");
}
