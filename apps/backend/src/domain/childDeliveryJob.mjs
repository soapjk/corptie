// A technical conflict still owns its delivery slot. Keep its job subscription
// alive while the summary reviews the blocker.
export function waitingForConflictRepair(operation) {
  return operation?.state === "waiting" && operation.phase === "code"
    && operation.errorCode === "CHILD_DELIVERY_CONFLICT_BLOCKED" && operation.actor?.type === "shadow_session";
}

export function matchesDeliveryJob(job, git) {
  if (!job || !git || job.repositoryId !== git.repositoryId || job.plan?.targetWorktreeId !== git.parentWorktreeId
    || job.plan.sourceWorktreeIds?.length !== 1 || job.plan.sourceWorktreeIds[0] !== git.worktreeId) return false;
  const source = job.plan.items?.find(item => item.worktreeId === git.worktreeId);
  return Boolean(git.headOid) && (source?.commitHead ?? source?.sourceHeadBefore) === git.headOid;
}

export function waitingForDeliveryResource(job, git) {
  if (job?.status !== "paused" || !matchesDeliveryJob(job, git)) return false;
  return job.phase === "awaiting_repository_commit"
    || (job.phase === "awaiting_session_idle" && job.waitingForSession?.code === "TASK_HIERARCHY_BUSY");
}
