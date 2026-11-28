export const currentIntegrationJob = "status NOT IN ('completed','canceled')";

const occupyingStates = new Set(["queued", "running", "paused", "cancellation_requested", "replanning"]);

export function integrationOccupiesWorktree(job, worktreeId) {
  if (!worktreeId || !occupyingStates.has(job?.status)) return false;
  const details = job.details ?? job;
  const plan = details.plan;
  return (plan?.targetWorktreeId ?? plan?.mainWorktreeId) === worktreeId
    || Boolean(plan?.reservedWorktreeIds?.includes(worktreeId)
      || plan?.items?.some(item => item.worktreeId === worktreeId)
      || details.dispatchSafety?.blockedWorktreeIds?.includes(worktreeId));
}
