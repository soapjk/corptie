import { defaultSessionTitleForTask, resolveAvailableSessionTitle } from '../utils/sessionTitles.mjs';
import { parseJson } from './storedJson.mjs';

// Allocate the product identity in the same writer transaction as its startup.
// Provider creation later supplies a thread and working directory for this row.
export function reserveStartupSession(store, { task, projectId, agentId, providerId, title }) {
  const prior = store.selectOne(`SELECT id FROM sessions WHERE task_id=? AND deleted_at IS NULL
    AND json_extract(raw_json,'$.awaitingStartupBinding')=1 ORDER BY created_at DESC LIMIT 1`, [task.id]);
  if (prior) {
    store.db.run("UPDATE sessions SET status='blocked',summary='',raw_json=json_set(raw_json,'$.sendUnavailableReason',?) WHERE id=?",
      ['Session 正在准备工作环境。',prior.id]);
    return prior.id;
  }
  const agent = store.getAgent(agentId);
  const name = resolveAvailableSessionTitle(store.listSessionTitleIdentities(),
    title || defaultSessionTitleForTask(task.title, agent?.name));
  const session = store.createSession({ title: name, agentName: agent?.name, agentId, provider: providerId,
    taskId: task.id, projectId, sessionKind: 'worker', status: 'blocked', deferTaskProjection: true,
    raw: { awaitingStartupBinding: true, sendUnavailableReason: 'Session 正在准备工作环境。' }
  });
  store.db.run("INSERT INTO task_start_sessions VALUES (?,?) ON CONFLICT(task_id) DO UPDATE SET session_id=excluded.session_id",
    [task.id,session.id]);
  store.db.run("DELETE FROM task_start_title_inputs WHERE task_id=?", [task.id]);
  return session.id;
}

export function failReservedSession(store, id, reason) {
  if (id) store.db.run(`UPDATE sessions SET status='failed',summary=?,
    raw_json=json_set(raw_json,'$.sendUnavailableReason',?) WHERE id=? AND deleted_at IS NULL
    AND json_extract(raw_json,'$.awaitingStartupBinding')=1`, [reason,reason,id]);
}

// A reservation can recover its own startup before a Provider route exists.
// Never infer ownership from the title, an arbitrary Worker, or a Task ID alone.
export function readStartupReservation(store, sessionId) {
  return lookupReservation(store, sessionId, false);
}

// A failed deletion already retired its placeholder in the claim transaction.
// Only the persisted deletion operation may revalidate that retired row.
function lookupReservation(store, sessionId, retired) {
  return store.selectOne(`SELECT s.id AS sessionId, t.id AS taskId, t.project_id AS projectId,
      COALESCE(op.startup_operation_id,space.execution_space_id) AS startupOperationId
    FROM task_start_sessions r
    JOIN sessions s ON s.id=r.session_id AND s.task_id=r.task_id
    JOIN tasks t ON t.id=r.task_id AND t.project_id=s.project_id
    LEFT JOIN project_session_startup_operations op ON op.rowid=(
      SELECT rowid FROM project_session_startup_operations WHERE task_id=t.id ORDER BY rowid DESC LIMIT 1)
    LEFT JOIN execution_spaces space ON op.rowid IS NULL AND space.task_id=t.id
      AND space.project_id=t.project_id AND space.reserved_session_id=s.id AND space.strategy='managedSandbox'
    WHERE r.session_id=? AND s.session_kind='worker' AND (s.deleted_at IS NOT NULL)=?
      AND json_extract(s.raw_json,'$.awaitingStartupBinding')=1
      AND ((op.reserved_session_id=s.id AND op.project_id=t.project_id) OR space.execution_space_id IS NOT NULL)
      AND t.current_session_id IS NULL AND t.deletion_status IS ?
      AND NOT EXISTS(SELECT 1 FROM logical_sessions WHERE legacy_session_id=s.id
        OR (logical_session_id=s.id AND deleted_at IS NULL))`,
    [sessionId, retired ? 1 : 0, retired ? "delete_failed" : null]);
}

// This narrower proof is needed for DELETE /sessions/:id. Only the empty
// placeholder and its otherwise unused allocation may be retired together.
export function emptyFailedStartup(store, taskId, sessionId, { retired = false } = {}) {
  const reservation = lookupReservation(store, sessionId, retired);
  if (!reservation || reservation.taskId !== taskId) return null;
  const empty = store.selectOne(`SELECT 1 FROM tasks t JOIN sessions s ON s.task_id=t.id
    WHERE t.id=? AND s.id=? AND s.status='failed' AND t.creation_state='failed'
      AND t.parent_task_id IS NULL AND t.execution_status='idle' AND t.processing_source IS NULL
      AND NOT EXISTS(SELECT 1 FROM sessions WHERE task_id=t.id AND id<>s.id)
      AND NOT EXISTS(SELECT 1 FROM logical_sessions WHERE historical_task_id=t.id AND deleted_at IS NULL)
      AND NOT EXISTS(SELECT 1 FROM tasks WHERE parent_task_id=t.id AND deletion_status IS NOT 'deleted')
      AND NOT EXISTS(SELECT 1 FROM artifacts WHERE bound_task_id=t.id)
      AND NOT EXISTS(SELECT 1 FROM task_file_references WHERE task_id=t.id)
      AND NOT EXISTS(SELECT 1 FROM session_items WHERE session_id=s.id)
      AND NOT EXISTS(SELECT 1 FROM session_turns WHERE session_id=s.id)
      AND NOT EXISTS(SELECT 1 FROM message_deliveries WHERE session_id=s.id)
      AND NOT EXISTS(SELECT 1 FROM session_message_queues WHERE session_id=s.id AND pending_count>0)
      AND NOT EXISTS(SELECT 1 FROM session_erasure_jobs WHERE task_id=t.id)
      AND NOT EXISTS(SELECT 1 FROM task_delivery_worktrees WHERE task_id=t.id)
      AND NOT EXISTS(SELECT 1 FROM execution_spaces WHERE task_id=t.id AND execution_space_id<>?)
      AND NOT EXISTS(SELECT 1 FROM project_session_startup_bindings WHERE task_id=t.id
        AND (status IS NOT 'failed' OR retired_at IS NULL))
      AND NOT EXISTS(SELECT 1 FROM artifact_references WHERE task_id=t.id)`,
    [taskId, sessionId, reservation.startupOperationId]);
  if (!empty) return null;
  if (reservation.startupOperationId.startsWith("execution-space:")) {
    // A failed private copy can be reclaimed by the sandbox coordinator only
    // after the create effect was rejected, with no binding or unsettled effect.
    const sandbox = store.selectOne(`SELECT 1 FROM execution_spaces e
      WHERE e.execution_space_id=? AND e.task_id=? AND e.reserved_session_id=? AND e.strategy='managedSandbox'
      AND (e.status='prepareFailed' OR (e.status='released' AND ?=1))
      AND e.session_id IS NULL AND e.logical_session_id IS NULL AND e.receipt_json IS NULL AND e.ready_at IS NULL
      AND NOT EXISTS(SELECT 1 FROM project_session_startup_operations WHERE task_id=e.task_id)
      AND NOT EXISTS(SELECT 1 FROM event_outbox WHERE topic='sandbox-initial-turn' AND outbox_id=e.execution_space_id)`,
      [reservation.startupOperationId, taskId, sessionId, retired ? 1 : 0]);
    const effects = store.selectAll(`SELECT status,event_type,json_extract(payload_json,'$.result.rejected') AS rejected
      FROM host_effect_outbox WHERE topic='sandbox-startup-effects' AND json_extract(payload_json,'$.owner')=?`,
      [reservation.startupOperationId]);
    return sandbox && effects.length && effects.every(effect =>
      effect.status === "published" && effect.event_type === "create-session" && effect.rejected === 1) ? reservation : null;
  }
  const operations = store.selectAll("SELECT * FROM project_session_startup_operations WHERE task_id=?", [taskId]);
  return operations.length && operations.every(op => {
    if (op.reserved_session_id !== sessionId || op.project_id !== reservation.projectId
        || op.initial_turn_state !== "pending" || op.logical_session_id || op.legacy_session_id
        || store.selectOne("SELECT 1 FROM child_startup_worktree_intents WHERE startup_id=?", [op.startup_operation_id])) return false;
    const compensated = op.state === "failed_compensated" && op.compensation_state === "completed";
    if (op.error_stage === "worktree_preparation") {
      return compensated && !op.worktree_id && !op.allocation_json && !op.provider_binding_id
        && !store.selectOne("SELECT 1 FROM git_worktrees WHERE created_by_startup_operation_id=?", [op.startup_operation_id]);
    }
    // A provider may fail after allocation. Only discard a pre-turn reservation
    // with durable compensation evidence. The deletion never removes Git files.
    const result = parseJson(op.compensation_result_json, null);
    const allocation = parseJson(op.allocation_json, null);
    if (op.dispatch_initial_turn || !op.worktree_id || allocation?.worktreeId !== op.worktree_id
        || allocation.repositoryId !== op.repository_id || allocation.createdByStartupOperationId !== op.startup_operation_id
        || !Array.isArray(result?.completedSteps) || !result.completedSteps.includes("task_claim_released")) return false;
    if ((op.provider_binding_id || op.error_stage !== "session_creation")
        && !result.completedSteps.includes("provider_session_compensated")) return false;
    return compensated || (op.state === "failed_manual_cleanup" && result.failedStep === "worktree_removed");
  }) ? reservation : null;
}
