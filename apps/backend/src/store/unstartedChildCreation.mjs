import { isWorkspaceOutcomeUnknown } from "../application/projectWorkspaceOutcome.mjs";

// A create dispatch can fail after persisting its Task but before allocating
// a startup operation. Only its exact, empty staging row can be retired. The
// failed dispatch and original creation intent remain available for retry.
const failedDispatch = `
  d.status='failed' AND d.target_task_id IS NULL AND d.operation_id IS NULL AND d.mailbox_message_id IS NULL
  AND d.error_code IS NOT NULL AND json_extract(d.request_json,'$.action')='create'
  AND d.parent_task_id=t.parent_task_id AND d.source_session_id=t.created_by_session_id
  AND t.idempotency_key='coordination:'||d.dispatch_id
  AND t.creation_intent_fingerprint IS NOT NULL
  AND t.project_id=(SELECT project_id FROM tasks WHERE id=d.parent_task_id)
  AND t.lifecycle_state='todo' AND t.archived=0 AND t.deletion_status IS NULL AND t.current_session_id IS NULL`;

const noResources = `
  NOT EXISTS (SELECT 1 FROM project_session_startup_operations WHERE task_id=t.id)
  AND NOT EXISTS (SELECT 1 FROM task_start_sessions WHERE task_id=t.id)
  AND NOT EXISTS (SELECT 1 FROM sessions WHERE task_id=t.id)
  AND NOT EXISTS (SELECT 1 FROM logical_sessions WHERE historical_task_id=t.id OR resource_id=t.id)
  AND NOT EXISTS (SELECT 1 FROM project_session_startup_bindings WHERE task_id=t.id)
  AND NOT EXISTS (SELECT 1 FROM execution_spaces WHERE task_id=t.id)
  AND NOT EXISTS (SELECT 1 FROM workspace_creation_requests WHERE task_id=t.id)
  AND NOT EXISTS (SELECT 1 FROM task_delivery_worktrees WHERE task_id=t.id)
  AND NOT EXISTS (SELECT 1 FROM child_task_delivery_operations WHERE child_task_id=t.id)
  AND NOT EXISTS (SELECT 1 FROM child_reclamation_receipts WHERE task_id=t.id)
  AND NOT EXISTS (SELECT 1 FROM coordination_shadow_reclamation WHERE task_id=t.id)
  AND NOT EXISTS (SELECT 1 FROM task_deletion_operations WHERE task_id=t.id)
  AND NOT EXISTS (SELECT 1 FROM task_coordination_dispatches WHERE parent_task_id=t.parent_task_id AND target_task_id=t.id)
  AND NOT EXISTS (SELECT 1 FROM tasks WHERE parent_task_id=t.id)`;

// Outline reads already batch resource evidence. Only look up the matching
// receipt there. Mutations must recheck all resources in the writer transaction.
export const failedChildDispatch = `EXISTS (SELECT 1 FROM task_coordination_dispatches d
  WHERE d.dispatch_id=substr(t.idempotency_key,length('coordination:')+1)
    AND t.creation_error_code=d.error_code AND ${failedDispatch})`;
export const unstartedChildFailure = `CASE WHEN t.creation_state='failed' AND ${failedChildDispatch}
  THEN ${noResources} ELSE 0 END`;

const failedCreations = `FROM task_coordination_dispatches d JOIN tasks t ON ${failedDispatch}`;

export function settleUnstartedChildren(store, { dispatchId, after = "" } = {}) {
  const rows = store.selectAll(`SELECT d.dispatch_id,d.error_code,t.id,t.parent_task_id
    ${failedCreations} WHERE ${dispatchId == null ? "d.dispatch_id>?" : "d.dispatch_id=?"}
      AND t.creation_state='pending' AND ${noResources} ORDER BY d.dispatch_id LIMIT 100`, [dispatchId ?? after]);
  const parents = new Set();
  for (const row of rows) {
    if (isWorkspaceOutcomeUnknown({ code: row.error_code })) continue;
    store.setTaskCreationState(row.id, "failed", row.error_code);
    parents.add(row.parent_task_id);
  }
  return { rows, parents };
}

// Reopen only the same empty attempt while the failed receipt is still current.
export function resumeUnstartedChild(store, dispatchId) {
  const child = store.selectOne(`SELECT t.id ${failedCreations}
    WHERE d.dispatch_id=? AND t.creation_state='failed' AND t.creation_error_code=d.error_code
      AND ${noResources}`, [dispatchId]);
  if (child) store.setTaskCreationState(child.id, "pending");
}
