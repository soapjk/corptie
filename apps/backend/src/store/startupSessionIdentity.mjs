import { defaultSessionTitleForTask, resolveAvailableSessionTitle } from '../utils/sessionTitles.mjs';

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
      op.startup_operation_id AS startupOperationId
    FROM task_start_sessions r
    JOIN sessions s ON s.id=r.session_id AND s.task_id=r.task_id
    JOIN tasks t ON t.id=r.task_id AND t.project_id=s.project_id
    JOIN project_session_startup_operations op ON op.rowid=(
      SELECT rowid FROM project_session_startup_operations WHERE task_id=t.id ORDER BY rowid DESC LIMIT 1)
    WHERE r.session_id=? AND s.session_kind='worker' AND (s.deleted_at IS NOT NULL)=?
      AND json_extract(s.raw_json,'$.awaitingStartupBinding')=1
      AND op.reserved_session_id=s.id AND op.project_id=t.project_id
      AND t.current_session_id IS NULL AND t.deletion_status IS ?
      AND NOT EXISTS(SELECT 1 FROM logical_sessions WHERE legacy_session_id=s.id OR logical_session_id=s.id)`,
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
      AND NOT EXISTS(SELECT 1 FROM tasks WHERE parent_task_id=t.id AND deletion_status IS NOT 'deleted')
      AND NOT EXISTS(SELECT 1 FROM artifacts WHERE bound_task_id=t.id)
      AND NOT EXISTS(SELECT 1 FROM task_file_references WHERE task_id=t.id)
      AND NOT EXISTS(SELECT 1 FROM session_items WHERE session_id=s.id)
      AND NOT EXISTS(SELECT 1 FROM session_turns WHERE session_id=s.id)
      AND NOT EXISTS(SELECT 1 FROM message_deliveries WHERE session_id=s.id)
      AND NOT EXISTS(SELECT 1 FROM session_message_queues WHERE session_id=s.id AND pending_count>0)
      AND NOT EXISTS(SELECT 1 FROM session_erasure_jobs WHERE task_id=t.id)
      AND NOT EXISTS(SELECT 1 FROM task_delivery_worktrees WHERE task_id=t.id)
      AND NOT EXISTS(SELECT 1 FROM execution_spaces WHERE task_id=t.id)
      AND NOT EXISTS(SELECT 1 FROM project_session_startup_bindings WHERE task_id=t.id)
      AND NOT EXISTS(SELECT 1 FROM project_session_startup_operations op WHERE op.task_id=t.id AND (
        op.reserved_session_id IS NOT s.id OR op.project_id IS NOT t.project_id
        OR op.state IS NOT 'failed_compensated' OR op.compensation_state IS NOT 'completed'
        OR op.error_stage IS NOT 'worktree_preparation' OR op.initial_turn_state IS NOT 'pending'
        OR op.worktree_id IS NOT NULL OR op.allocation_json IS NOT NULL OR op.logical_session_id IS NOT NULL
        OR op.legacy_session_id IS NOT NULL OR op.provider_binding_id IS NOT NULL
        OR EXISTS(SELECT 1 FROM git_worktrees WHERE created_by_startup_operation_id=op.startup_operation_id)
        OR EXISTS(SELECT 1 FROM child_startup_worktree_intents WHERE startup_id=op.startup_operation_id)))`,
    [taskId, sessionId]);
  return empty ? reservation : null;
}
