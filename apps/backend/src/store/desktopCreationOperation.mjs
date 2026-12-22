import { emptyFailedStartup, readStartupReservation } from "./startupSessionIdentity.mjs";
import { noCreationResources } from "./unstartedChildCreation.mjs";

// The desktop bridge identifies creation by its request key. Only the immutable
// origin can link that request to the reserved Session before a route exists.
export function readDesktopCreationOperation(store, operationId) {
  const row = store.selectOne(`SELECT t.logical_session_id AS workerSessionId, t.project_id AS projectId,
      t.creation_state AS status, t.deletion_status AS deletionStatus,
      t.creation_error_code AS errorCode, t.legacy_session_id AS reservedSessionId
    FROM session_creation_origins o JOIN logical_sessions t ON t.logical_session_id=o.worker_session_id
    WHERE o.operation_id=? AND o.origin_type='direct_user' AND t.session_kind='worker'
      AND NOT EXISTS (SELECT 1 FROM session_fork_operations f WHERE f.target_session_id=t.logical_session_id)
      AND NOT EXISTS (SELECT 1 FROM coordination_shadow_sessions WHERE shadow_session_id=t.logical_session_id)
      AND NOT EXISTS (SELECT 1 FROM coordination_requests WHERE shadow_session_id=t.logical_session_id)`, [operationId]);
  if (!row) return null;
  // A lost discard response can be replayed from the completed task operation.
  // Never retain a session or a startup link just for acknowledgement.
  if (row.deletionStatus === "deleted" && !row.reservedSessionId) {
    row.reservedSessionId = store.selectOne(`SELECT json_extract(input_json,'$.reservation.sessionId') AS id
      FROM session_deletion_operations WHERE worker_session_id=? AND state='succeeded'
        AND idempotency_key='discard-startup:' || json_extract(input_json,'$.reservation.sessionId')`, [row.workerSessionId])?.id ?? null;
  }
  // Failure before startup admission leaves only the hidden audit record.
  // The editor can be reused without deleting any resource or replaying a turn.
  const unstarted = row.status === "failed" && !row.deletionStatus && !row.reservedSessionId
    && Boolean(store.selectOne(`SELECT 1 FROM logical_sessions t WHERE t.logical_session_id=? AND t.session_kind='worker' AND t.legacy_session_id IS NULL
      AND t.execution_status='idle' AND t.processing_source IS NULL AND ${noCreationResources}`, [row.workerSessionId]));
  const reservation = row.reservedSessionId && readStartupReservation(store, row.reservedSessionId);
  const deletion = row.deletionStatus && row.reservedSessionId
    && store.getWorkerSessionDeletionOperationByKey(row.workerSessionId, `discard-startup:${row.reservedSessionId}`);
  return { ...row, unstarted, startupOperationId: reservation?.startupOperationId ?? deletion?.input.reservation?.startupOperationId ?? null,
    canDiscard: Boolean(reservation && emptyFailedStartup(store, row.workerSessionId, row.reservedSessionId)) };
}
