import { defaultSessionTitleForTask, resolveAvailableSessionTitle } from '../utils/sessionTitles.mjs';
import { parseJson } from './storedJson.mjs';

// A worker was reserved before startup. Its blocked projection and every retry
// use that same key (or the original projection key for migrated Sessions).
export function reserveStartupSession(store, { task, projectId, agentId, providerId, title }) {
  const id = task.legacy_session_id ?? task.id;
  const reason = 'Session 正在准备工作环境。';
  const conflict = () => Object.assign(new Error("Worker Session reservation changed."), {
    code: "START_TASK_SESSION_ALREADY_EXISTS", statusCode: 409, retryable: false
  });
  if (task.legacy_session_id) {
    store.db.run(`UPDATE sessions SET status='blocked',summary='',provider=?,agent_id=?,
      raw_json=json_set(raw_json,'$.sendUnavailableReason',?)
      WHERE id=? AND project_id=? AND session_kind='worker' AND deleted_at IS NULL AND archived=0
        AND json_extract(raw_json,'$.awaitingStartupBinding')=1`, [providerId, agentId, reason, id, projectId]);
    if (store.db.getRowsModified() !== 1) throw conflict();
    // Retry reuses the original projection. Reopen its reservation in the
    // allocation transaction before the provider can attach the new route.
    if (task.creation_state === "failed") store.setWorkerSessionCreationState(task.id, "pending");
    return id;
  }
  const agent = store.getAgent(agentId);
  const name = resolveAvailableSessionTitle(store.listSessionTitleIdentities(),
    title || defaultSessionTitleForTask(task.title, agent?.name), id);
  store.createSession({ id, title: name, agentName: agent?.name, agentId, provider: providerId,
    workerSessionId: task.id, projectId, sessionKind: 'worker', status: 'blocked',
    raw: { awaitingStartupBinding: true, sendUnavailableReason: reason }
  });
  store.db.run(`UPDATE logical_sessions SET legacy_session_id=?,title=?,role_id=?
    WHERE logical_session_id=? AND session_kind='worker' AND project_id=? AND deleted_at IS NULL
      AND (legacy_session_id IS NULL OR legacy_session_id=?) AND active_thread_id IS NULL
      AND (role_id IS NULL OR role_id=?) AND archived=0 AND deletion_status IS NULL`,
    [id, name, agentId, task.id, projectId, id, agentId]);
  if (store.db.getRowsModified() !== 1) throw conflict();
  return id;
}

// A projection exists during preparation too. Publish only the exact active
// route verified by the coordinator, leaving the ownership and parent intact.
export function publishStartupWorker(store, { workerSessionId, sessionId, projectId, agentId, now, running = false }) {
  store.db.run(`UPDATE logical_sessions SET lifecycle_state='in_progress',execution_status=?,
      creation_state='ready',creation_error_code=NULL,acceptance_assessment_json='{}',
      ownership_revision=ownership_revision+1,updated_at=?
    WHERE logical_session_id=? AND session_kind='worker' AND legacy_session_id=? AND project_id=?
      AND role_id=? AND archived=0 AND deleted_at IS NULL AND lifecycle_state='todo'
      AND active_thread_id IS NOT NULL AND deletion_status IS NULL
      AND NOT EXISTS (SELECT 1 FROM coordination_shadow_sessions WHERE shadow_session_id=logical_sessions.logical_session_id)
      AND NOT EXISTS (SELECT 1 FROM coordination_requests WHERE shadow_session_id=logical_sessions.logical_session_id)`,
    [running ? "running" : "idle", now, workerSessionId, sessionId, projectId, agentId]);
  if (store.db.getRowsModified() !== 1) throw Object.assign(new Error("Worker Session ownership changed before startup commit."), {
    code: "START_READY_COMMIT_CONFLICT", statusCode: 409, retryable: true
  });
  store.db.run("UPDATE agents SET current_session_id=?,updated_at=? WHERE agent_id=?", [sessionId, now, agentId]);
  // Both Worktree and Sandbox publish here, once, in the ready transaction.
  // A fork inherits its BOT without the user choosing it.
  store.db.run(`INSERT INTO project_session_role_history(project_id, role_id)
    SELECT l.project_id, l.role_id FROM logical_sessions l
    JOIN session_creation_origins o ON o.worker_session_id=l.logical_session_id
    WHERE l.logical_session_id=? AND o.origin_type='direct_user'
      AND l.parent_logical_session_id IS NULL AND l.processing_source IS NULL
      AND NOT EXISTS (SELECT 1 FROM session_fork_operations WHERE target_session_id=l.logical_session_id)
    ON CONFLICT(project_id) DO UPDATE SET role_id=excluded.role_id
    WHERE role_id<>excluded.role_id`, [workerSessionId]);
}

export function failReservedSession(store, id, reason) {
  if (id) store.db.run(`UPDATE sessions SET status='failed',summary=?,
    raw_json=json_set(raw_json,'$.sendUnavailableReason',?) WHERE id=? AND deleted_at IS NULL
    AND json_extract(raw_json,'$.awaitingStartupBinding')=1`, [reason,reason,id]);
}

// A reservation can recover its own startup before a Provider route exists.
// Never infer ownership from the title, an arbitrary Worker, or a projection alone.
export function readStartupReservation(store, sessionId) {
  return lookupReservation(store, sessionId, false);
}

// A failed deletion already retired its placeholder in the claim transaction.
// Only the persisted deletion operation may revalidate that retired row.
function lookupReservation(store, sessionId, retired) {
  return store.selectOne(`SELECT s.id AS sessionId, t.logical_session_id AS workerSessionId, t.project_id AS projectId,
      COALESCE(op.startup_operation_id,space.execution_space_id) AS startupOperationId
    FROM logical_sessions t JOIN sessions s ON s.id=t.legacy_session_id AND t.project_id=s.project_id
    LEFT JOIN project_session_startup_operations op ON op.rowid=(
      SELECT rowid FROM project_session_startup_operations WHERE worker_session_id=t.logical_session_id ORDER BY rowid DESC LIMIT 1)
    LEFT JOIN execution_spaces space ON op.rowid IS NULL AND space.worker_session_id=t.logical_session_id
      AND space.project_id=t.project_id AND space.reserved_session_id=s.id AND space.strategy='managedSandbox'
    WHERE s.id=? AND s.session_kind='worker' AND (s.deleted_at IS NOT NULL)=?
      AND json_extract(s.raw_json,'$.awaitingStartupBinding')=1
      AND ((op.reserved_session_id=s.id AND op.project_id=t.project_id) OR space.execution_space_id IS NOT NULL)
      AND t.session_kind='worker' AND t.active_thread_id IS NULL AND t.deletion_status IS ?
      AND NOT EXISTS(SELECT 1 FROM provider_thread_bindings b WHERE b.logical_session_id=t.logical_session_id)
      AND NOT EXISTS(SELECT 1 FROM coordination_shadow_sessions WHERE shadow_session_id=t.logical_session_id)
      AND NOT EXISTS(SELECT 1 FROM coordination_requests WHERE shadow_session_id=t.logical_session_id)`,
    [sessionId, retired ? 1 : 0, retired ? "delete_failed" : null]);
}

// Only an empty placeholder may be retired. Automatic child cleanup must
// also match the latest startup operation for that child.
export function emptyFailedStartup(store, workerSessionId, sessionId, { retired = false, childStartupId = null } = {}) {
  const reservation = lookupReservation(store, sessionId, retired);
  if (!reservation || reservation.workerSessionId !== workerSessionId
      || (childStartupId && reservation.startupOperationId !== childStartupId)) return null;
  const empty = store.selectOne(`SELECT 1 FROM logical_sessions t JOIN sessions s ON s.id=t.legacy_session_id
    WHERE t.session_kind='worker' AND t.logical_session_id=? AND s.id=? AND s.status='failed' AND t.creation_state='failed'
      AND (t.parent_logical_session_id IS NOT NULL)=? AND t.execution_status='idle' AND t.processing_source IS NULL
      AND NOT EXISTS(SELECT 1 FROM logical_sessions WHERE session_kind='worker'
        AND parent_logical_session_id=t.logical_session_id AND deletion_status IS NOT 'deleted')
      AND NOT EXISTS(SELECT 1 FROM coordination_shadow_sessions WHERE main_session_id=t.logical_session_id)
      AND NOT EXISTS(SELECT 1 FROM coordination_requests WHERE main_session_id=t.logical_session_id)
      AND NOT EXISTS(SELECT 1 FROM artifacts WHERE bound_session_id=s.id)
      AND NOT EXISTS(SELECT 1 FROM session_file_references WHERE worker_session_id=t.logical_session_id)
      AND NOT EXISTS(SELECT 1 FROM session_items WHERE session_id=s.id)
      AND NOT EXISTS(SELECT 1 FROM session_turns WHERE session_id=s.id)
      AND NOT EXISTS(SELECT 1 FROM message_deliveries WHERE session_id=s.id)
      AND NOT EXISTS(SELECT 1 FROM session_message_queues WHERE session_id=s.id AND pending_count>0)
      AND NOT EXISTS(SELECT 1 FROM session_erasure_jobs WHERE worker_session_id=t.logical_session_id)
      AND NOT EXISTS(SELECT 1 FROM session_delivery_worktrees WHERE worker_session_id=t.logical_session_id)
      AND NOT EXISTS(SELECT 1 FROM execution_spaces WHERE worker_session_id=t.logical_session_id AND execution_space_id<>?)
      AND NOT EXISTS(SELECT 1 FROM project_session_startup_bindings WHERE worker_session_id=t.logical_session_id
        AND (status IS NOT 'failed' OR retired_at IS NULL))
      AND NOT EXISTS(SELECT 1 FROM artifact_references WHERE session_id=s.id)`,
    [workerSessionId, sessionId, Number(Boolean(childStartupId)), reservation.startupOperationId]);
  if (!empty) return null;
  if (reservation.startupOperationId.startsWith("execution-space:")) {
    // A failed private copy can be reclaimed by the sandbox coordinator only
    // after the create effect was rejected, with no binding or unsettled effect.
    const sandbox = store.selectOne(`SELECT 1 FROM execution_spaces e
      WHERE e.execution_space_id=? AND e.worker_session_id=? AND e.reserved_session_id=? AND e.strategy='managedSandbox'
      AND (e.status='prepareFailed' OR (e.status='released' AND ?=1))
      AND e.session_id IS NULL AND e.logical_session_id IS NULL AND e.receipt_json IS NULL AND e.ready_at IS NULL
      AND NOT EXISTS(SELECT 1 FROM project_session_startup_operations WHERE worker_session_id=e.worker_session_id)
      AND NOT EXISTS(SELECT 1 FROM event_outbox WHERE topic='sandbox-initial-turn' AND outbox_id=e.execution_space_id)`,
      [reservation.startupOperationId, workerSessionId, sessionId, retired ? 1 : 0]);
    const effects = store.selectAll(`SELECT status,event_type,json_extract(payload_json,'$.result.rejected') AS rejected
      FROM host_effect_outbox WHERE topic='sandbox-startup-effects' AND json_extract(payload_json,'$.owner')=?`,
      [reservation.startupOperationId]);
    return sandbox && effects.length && effects.every(effect =>
      effect.status === "published" && effect.event_type === "create-session" && effect.rejected === 1) ? reservation : null;
  }
  const operations = store.selectAll("SELECT * FROM project_session_startup_operations WHERE worker_session_id=?", [workerSessionId]);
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
    // with durable compensation evidence. Worktree cleanup has its own checks.
    const result = parseJson(op.compensation_result_json, null);
    const allocation = parseJson(op.allocation_json, null);
    if ((op.dispatch_initial_turn && op.startup_operation_id !== childStartupId)
        || !op.worktree_id || allocation?.worktreeId !== op.worktree_id
        || allocation.repositoryId !== op.repository_id || allocation.createdByStartupOperationId !== op.startup_operation_id
        || !Array.isArray(result?.completedSteps) || !result.completedSteps.includes("task_claim_released")) return false;
    if ((op.provider_binding_id || op.error_stage !== "session_creation")
        && !result.completedSteps.includes("provider_session_compensated")) return false;
    return compensated || (op.state === "failed_manual_cleanup" && result.failedStep === "worktree_removed");
  }) ? reservation : null;
}
