import { coordinationDelegation, relatedWorkerSessionWorktrees } from "../domain/coordinationDelegation.mjs";

// Identify the Git job and worktree that own an unresolved merge.
export function unresolvedMergeTarget(job) {
  if (!["queued", "running", "paused", "cancellation_requested", "replanning"].includes(job?.status)) return null;
  const plan = job.details?.plan;
  if (!plan || plan.operationType === "sync") return null;
  const item = plan.items?.find(item => item.worktreeId === job.details.currentWorktreeId);
  // Other paused jobs can observe the same MERGE_HEAD in dispatchSafety. Only
  // the job whose own merge stopped in conflict owns the target.
  return item?.mergeStatus === "conflict" ? plan.targetWorktreeId ?? plan.mainWorktreeId : null;
}

function pausedReviewTarget(job) {
  if (job?.status !== "paused") return null;
  if (job.phase === "conflict") return unresolvedMergeTarget(job);
  const {failureDiagnostic, plan, currentWorktreeId} = job.details ?? {};
  if (failureDiagnostic?.code !== "UNTRACKED_MERGE_DECISION_REQUIRED" || !failureDiagnostic.collisionReview
      || failureDiagnostic.sourceWorktreeId !== currentWorktreeId || !plan?.sourceWorktreeIds?.includes(currentWorktreeId)) return null;
  const target = plan.targetWorktreeId ?? plan.mainWorktreeId;
  return failureDiagnostic.targetWorktreeId === target ? target : null;
}

// A parent can delegate only its paused merge target. Derive the path from
// the recorded Git job, rechecking it on every turn of the assigned child.
export function ownedPausedConflictTarget(store, workerSessionId, job) {
  const target = pausedReviewTarget(job);
  if (!target ||
      job.details.conflictResolution?.status === "running") return null;
  const owned = job.details.plan.taskScope?.rootWorkerSessionId === workerSessionId
    || store.getWorkerSessionDeliveryBinding?.(workerSessionId)?.worktree_id === target
    || store.records?.worktreeExecutionBarrier.blockedParentDelivery(workerSessionId, job.id);
  if (owned) return target;
  const task = store.getWorkerSession?.(workerSessionId);
  return task && store.records?.coordinationDelegation && relatedWorkerSessionWorktrees(store,task).some(tree => tree.id === target) ? target : null;
}

export function assignedConflictTargets(store, task, sessionId) {
  if (task.processing_source === "worktree_management" && task.processing_job_id &&
      sessionId && task.legacy_session_id === sessionId) {
    const job = store.getWorktreeIntegrationJob(task.processing_job_id);
    const { plan, conflictAutomation: owner, conflictResolution: resolution } = job?.details ?? {};
    if (!resolution?.mergeRemaining || job.details.commitPolicyBlocker || owner?.status !== "running" || owner.workerSessionId !== task.id ||
        owner.sessionId !== sessionId || !["paused", "running"].includes(job.status) ||
        !["preparing", "running", "ready"].includes(resolution.status) ||
        plan.taskScope || plan.orchestration?.mainWorktreeId !== plan.mainWorktreeId) return [];
    const tree = store.getGitWorktree(plan.mainWorktreeId);
    return tree?.availability === "available" && tree.repositoryId === job.repositoryId && tree.path === plan.mainPath && plan.targetBranchName
      ? [{ jobId:job.id, path:tree.path, branchName:plan.targetBranchName, fastForwardOnly:true }] : [];
  }
  if (!task.parent_logical_session_id || task.legacy_session_id!==sessionId || !sessionId) return [];
  const parent = store.getWorkerSession(task.parent_logical_session_id);
  if (!parent || parent.project_id!==task.project_id || parent.deletion_status || parent.archived) return [];
  const rows = store.records.worktreeExecutionBarrier.conflictDispatches(task.parent_logical_session_id, task.id);
  return rows.flatMap(({id}) => {
    const job = store.getWorktreeIntegrationJob(id);
    const target = ownedPausedConflictTarget(store, task.parent_logical_session_id, job);
    const tree = target && store.getGitWorktree(target);
    return tree?.availability === "available" && tree.repositoryId===job.repositoryId ? [{jobId:id,path:tree.path}] : [];
  });
}

// Dispatch barrier shared by every Provider: a queued integration job or an
// unresolved Git operation temporarily holds Session execution. Restored after
// the coordination refactor removed it while main-side callers still depend on it.
export function worktreeDispatchBlocker(store, reference, {inspectOwnedConflict = false, userTurn = false} = {}) {
  const logical = reference.logicalSession ?? (reference.logicalSessionId ? store.getLogicalSession?.(reference.logicalSessionId) : null)
    ?? store.getLogicalSessionByLegacySessionId?.(reference.sessionId);
  const workerSessionId = logical?.workerSessionId ?? store.getSession?.(logical?.legacySessionId ?? reference.sessionId)?.workerSessionId;
  if(workerSessionId && store.records?.worktreeExecutionBarrier.pendingChildDelivery(workerSessionId)) {
    return {reason:"CHILD_DELIVERY_IN_PROGRESS",worktreeId:logical?.activeWorkspaceId ?? null,message:"子任务已验收，正在自动交付和清理。"};
  }
  if (workerSessionId && ["deleting", "delete_failed"].includes(store.getWorkerSession?.(workerSessionId)?.deletion_status)) return {
    reason: "TASK_DELETION_IN_PROGRESS", worktreeId: logical?.activeWorkspaceId ?? null,
    message: "任务正在删除或等待删除恢复，暂不启动新的执行。"
  };
  if (!logical?.repositoryId || !logical.activeWorkspaceId) return null;
  const workspaceId=logical.activeWorkspaceId;
  const jobs=store.listWorktreeIntegrationJobsForWorktree?.(logical.repositoryId,workspaceId)
    ?? [store.getLatestWorktreeIntegrationJob?.(logical.repositoryId)].filter(Boolean);
  for(const job of jobs) {
    const blocker=integrationDispatchBlocker(store,logical,workspaceId,job,inspectOwnedConflict,userTurn);
    if(blocker) return blocker;
  }
  return null;
}

function integrationDispatchBlocker(store,logical,workspaceId,job,inspectOwnedConflict,userTurn) {
  const plan = job.details?.plan;
  if (!inspectOwnedConflict && pausedReviewTarget(job) === workspaceId && job.details.conflictResolution?.status !== "running") {
    const owner = logical.workerSessionId ?? store.getSession?.(logical.legacySessionId)?.workerSessionId;
    const current = owner && store.getWorkerSession?.(owner)?.legacy_session_id;
    const authorized = current && (current === logical.legacySessionId ? userTurn
      : coordinationDelegation(store, logical.logicalSessionId));
    if (authorized && ownedPausedConflictTarget(store, owner, job) === workspaceId) return null;
  }
  const safety = job.details?.dispatchSafety;
  const safetyCurrent = (safety?.verifiedRevision ?? 0) === (job.details?.dispatchRevision ?? 0);
  const blocked = reason => ({ reason, jobId: job.id, worktreeId: workspaceId,
    message: reason === "WORKTREE_CONFLICT_OR_RECOVERY"
      ? "Message received; the Worktree needs conflict resolution or recovery."
      : "Message received; waiting for Worktree integration to finish." });
  if (safety?.blockedWorktreeIds?.includes(workspaceId)) return blocked("WORKTREE_CONFLICT_OR_RECOVERY");
  if (job.status === "canceled" && job.phase === "canceled_conflict_preserved" && !safety
    && (job.details.plan.reservedWorktreeIds ?? job.details.plan.items?.map(item => item.worktreeId))?.includes(workspaceId)) {
    return blocked("WORKTREE_CONFLICT_OR_RECOVERY");
  }
  const active = ["queued", "running", "paused", "cancellation_requested", "replanning"].includes(job.status);
  if (!active) return null;
  if (plan?.orchestration || plan?.taskScope) {
    const state = job.details.graphExecution;
    const step = state?.steps[state.index];
    // Source commits are pinned before execution. Only the current destination can
    // be written by a delegated merge, even when the Agent has a clean checkout.
    if (job.details.conflictResolution?.mergeRemaining && workspaceId === plan.mainWorktreeId &&
        ["preparing", "running", "ready"].includes(job.details.conflictResolution.status)) {
      return blocked("WORKTREE_INTEGRATION_IN_PROGRESS");
    }
    if (job.details.commitPolicyBlocker?.worktreeId === workspaceId || job.details.graphPolicyRecommit?.worktreeId === workspaceId) {
      return blocked("WORKTREE_INTEGRATION_IN_PROGRESS");
    }
    if (state?.phase === "steps" && step?.kind === "merge" && !plan.taskScope &&
        step.targetWorktreeId !== workspaceId && step.sourceWorktreeIds?.includes(workspaceId)) return null;
    if (job.status === "paused" && ["awaiting_integration_acceptance", "recovery_required"].includes(job.phase)
      && step?.kind === "acceptance" && workspaceId === step.targetWorktreeId
      && (logical.workerSessionId ?? store.getSession?.(logical.legacySessionId)?.workerSessionId) === step.rootWorkerSessionId) return null;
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
