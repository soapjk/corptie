import { relatedTaskWorktrees } from "../domain/coordinationDelegation.mjs";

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

// A parent can delegate only its paused merge target. Derive the path from
// the recorded Git job, rechecking it on every turn of the assigned child.
export function ownedPausedConflictTarget(store, taskId, job) {
  const target = unresolvedMergeTarget(job);
  if (!target || job.status !== "paused" || job.phase !== "conflict" ||
      job.details.conflictResolution?.status === "running") return null;
  const owned = job.details.plan.taskScope?.rootTaskId === taskId
    || store.getTaskDeliveryBinding?.(taskId)?.worktree_id === target
    || store.selectOne?.("SELECT 1 FROM child_task_delivery_operations WHERE parent_task_id=? AND state='blocked' AND json_extract(progress_json,'$.gitJobId')=?", [taskId, job.id]);
  if (owned) return target;
  const task = store.getTask?.(taskId);
  return task && store.selectAll && relatedTaskWorktrees(store,task).some(tree => tree.id === target) ? target : null;
}

export function assignedConflictTargets(store, task) {
  if (!task.parent_task_id) return [];
  const rows = store.selectAll(`SELECT DISTINCT json_extract(request_json,'$.conflictJobId') AS id
    FROM task_coordination_dispatches WHERE parent_task_id=? AND target_task_id=? AND status NOT IN ('cancelled','failed')
      AND json_extract(request_json,'$.conflictJobId') IS NOT NULL`, [task.parent_task_id, task.id]);
  return rows.flatMap(({id}) => {
    const job = store.getWorktreeIntegrationJob(id);
    const target = ownedPausedConflictTarget(store, task.parent_task_id, job);
    const tree = target && store.getGitWorktree(target);
    return tree?.availability === "available" ? [{jobId:id,path:tree.path}] : [];
  });
}
