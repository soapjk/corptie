// Older startup workers captured the outcome of allocation but did not record
// its intended path. This proof authorizes task cleanup with every tree retained.
export function unboundStartupId(store, task) {
  if (!task?.parent_task_id || task.creation_state !== "failed" || task.current_session_id
    || store.getTaskDeliveryBinding(task.id) || store.listSessionsByTask(task.id).length) return null;
  const rows = store.selectAll("SELECT * FROM project_session_startup_operations WHERE task_id=? LIMIT 2", [task.id]);
  const start = rows[0];
  if (rows.length !== 1 || start.state !== "failed_compensated" || start.compensation_state !== "completed"
    || start.error_stage !== "worktree_preparation" || start.initial_turn_state !== "pending"
    || store.selectOne("SELECT 1 FROM git_worktrees WHERE created_by_startup_operation_id=? LIMIT 1",[start.startup_operation_id])
    || start.allocation_json || start.worktree_id || start.logical_session_id || start.legacy_session_id || start.provider_binding_id
    || store.selectOne("SELECT 1 FROM execution_spaces WHERE task_id=? LIMIT 1",[task.id])
    || store.selectOne("SELECT 1 FROM tasks WHERE parent_task_id=? AND COALESCE(deletion_status,'')<>'deleted' LIMIT 1",[task.id])) return null;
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
