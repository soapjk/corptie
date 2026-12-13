// A paused job can lend a verified, clean HEAD to a new child. The parent
// must not be staged or committed in this case, even if it changes later.
export function workspaceCaptureMode(job, worktreeId, worktrees = []) {
  const details=job.details ?? JSON.parse(job.details_json || "{}"), plan=details.plan;
  if (!plan) return "blocked";
  const safety=details.dispatchSafety;
  if (safety?.blockedWorktreeIds?.includes(worktreeId)) return "blocked";
  const writes=integrationWriteWorktreeIds(plan);
  if (!Array.isArray(writes) || !writes.length || writes.some(id=>!id)) return "blocked";
  const parent=worktrees.find(tree=>tree.worktreeId===worktreeId);
  if (parent?.branchName && writes.some(id=>id!==worktreeId &&
      worktrees.some(tree=>tree.worktreeId===id && tree.branchName===parent.branchName))) return "blocked";
  const target=plan.targetWorktreeId ?? plan.mainWorktreeId;
  if ((plan.operationType==="sync" || target===worktreeId)
      && plan.items?.some(item=>item.mergeStatus==="conflict" &&
        (plan.operationType!=="sync" || item.worktreeId===worktreeId))) return "blocked";
  if (!writes.includes(worktreeId)) return "independent";
  if (job.phase==="awaiting_integration_acceptance" && !plan.items?.some(item=>item.mergeStatus==="conflict")) return "snapshot";
  if (job.status!=="paused" || !Number.isInteger(details.dispatchRevision)
      || safety?.verifiedRevision!==details.dispatchRevision || details.operationOutcome
      || details.commitPolicyBlocker || job.phase?.startsWith("rollback_")
      || details.conflictResolution?.status==="running") return "blocked";
  const safe=safety.safeWorktrees?.find(tree=>tree.worktreeId===worktreeId);
  if (!safe || safe.statusSummary || (safe.branchName && parent?.branchName && safe.branchName!==parent.branchName)) return "blocked";
  if (details.resumeRequiresReplan || (safe.headOid && safe.branchName && safe.path)) return "snapshot";
  return "blocked";
}

export function integrationBlocksWorkspaceCapture(job, worktreeId, worktrees = []) {
  return workspaceCaptureMode(job,worktreeId,worktrees)==="blocked";
}

export function integrationWriteWorktreeIds(plan) {
  return plan.writeWorktreeIds ?? (plan.operationType === "sync" ? plan.sourceWorktreeIds
    : [plan.targetWorktreeId ?? plan.mainWorktreeId,
      ...(plan.items ?? []).filter(item => ["pending", "running"].includes(item.commitStatus)).map(item => item.worktreeId)]);
}
