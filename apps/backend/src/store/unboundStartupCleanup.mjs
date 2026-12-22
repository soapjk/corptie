import { activeWorkerSessionSQL } from "./workerSessionScope.mjs";
// Older startup workers captured the outcome of allocation but did not record
// its intended path. This proof authorizes task cleanup with every tree retained.
export function unboundStartupId(store, task) {
  if (!task?.parent_logical_session_id || task.creation_state !== "failed" || task.legacy_session_id
    || store.getWorkerSessionDeliveryBinding(task.id) || store.listSessionsByWorkerSession(task.id).length) return null;
  const rows = store.selectAll("SELECT * FROM project_session_startup_operations WHERE worker_session_id=? LIMIT 2", [task.id]);
  const start = rows[0];
  if (rows.length !== 1 || start.state !== "failed_compensated" || start.compensation_state !== "completed"
    || start.initial_turn_state !== "pending"
    || start.logical_session_id || start.legacy_session_id || start.provider_binding_id
    || (start.reserved_session_id && start.reserved_session_id !== task.id)
    || store.selectOne("SELECT 1 FROM execution_spaces WHERE worker_session_id=? LIMIT 1",[task.id])
    || store.selectOne(`SELECT 1 FROM logical_sessions l WHERE l.parent_logical_session_id=? AND ${activeWorkerSessionSQL} LIMIT 1`,[task.id])) return null;
  if (start.error_stage === "session_creation" && start.worktree_id) {
    const compensation = JSON.parse(start.compensation_result_json || "null");
    const steps = compensation?.completedSteps;
    if (compensation?.status !== "completed" || compensation.failedStep || !Array.isArray(steps)
        || !steps.includes("worktree_removed") || !steps.includes("task_claim_released")) return null;
    const remaining = store.selectOne(`SELECT 1 FROM git_worktrees WHERE
      (created_by_startup_operation_id=? OR worktree_id=?) AND availability IS NOT 'missing' LIMIT 1`,
      [start.startup_operation_id,start.worktree_id]);
    return remaining ? null : start.startup_operation_id;
  }
  if (start.error_stage !== "worktree_preparation" || start.allocation_json || start.worktree_id ||
      store.selectOne("SELECT 1 FROM git_worktrees WHERE created_by_startup_operation_id=? LIMIT 1",[start.startup_operation_id])) return null;
  const claims = store.selectAll(`SELECT json_extract(c.details_json,'$.allocationIntentVersion') format,
    EXISTS (SELECT 1 FROM project_session_startup_audit r WHERE r.startup_operation_id=c.startup_operation_id
      AND r.event='startup.effect_resolved' AND json_extract(r.details_json,'$.claimId')=json_extract(c.details_json,'$.claimId')
      AND json_extract(r.details_json,'$.phase')='prepare_worktree'
      AND json_extract(r.details_json,'$.evidence.decision')='rejected'
      AND json_extract(r.details_json,'$.evidence.reason')='verified_no_bound_resource'
      AND json_type(r.details_json,'$.evidence.resourcesRetained')='false') resolved
    FROM project_session_startup_audit c WHERE c.startup_operation_id=? AND c.event='startup.effect_claimed'`, [start.startup_operation_id]);
  return claims.length && claims.every(row => row.format == null && row.resolved) ? start.startup_operation_id : null;
}
