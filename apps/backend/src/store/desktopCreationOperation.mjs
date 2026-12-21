import { emptyFailedStartup, readStartupReservation } from "./startupSessionIdentity.mjs";
import { noCreationResources } from "./unstartedChildCreation.mjs";

// The desktop bridge uses its request key as the Task ID. Only the immutable
// origin can link that request to the reserved Session before a route exists.
export function readDesktopCreationOperation(store, operationId) {
  const row = store.selectOne(`SELECT t.id AS taskId, t.project_id AS projectId,
      t.creation_state AS status, t.deletion_status AS deletionStatus,
      t.creation_error_code AS errorCode, r.session_id AS reservedSessionId
    FROM task_creation_origins o JOIN tasks t ON t.id=o.task_id
    LEFT JOIN task_start_sessions r ON r.task_id=t.id
    WHERE t.id=? AND o.origin_type='direct_user' AND o.operation_id=t.id`, [operationId]);
  if (!row) return null;
  // A lost discard response can be replayed from the completed task operation.
  // Never retain a session or a startup link just for acknowledgement.
  if (row.deletionStatus === "deleted" && !row.reservedSessionId) {
    row.reservedSessionId = store.selectOne(`SELECT json_extract(input_json,'$.reservation.sessionId') AS id
      FROM task_deletion_operations WHERE task_id=? AND state='succeeded'
        AND idempotency_key='discard-startup:' || json_extract(input_json,'$.reservation.sessionId')`, [row.taskId])?.id ?? null;
  }
  // Failure before startup admission leaves only the hidden audit record.
  // The editor can be reused without deleting any resource or replaying a turn.
  const unstarted = row.status === "failed" && !row.deletionStatus && !row.reservedSessionId
    && Boolean(store.selectOne(`SELECT 1 FROM tasks t WHERE t.id=? AND t.current_session_id IS NULL
      AND t.execution_status='idle' AND t.processing_source IS NULL AND ${noCreationResources}`, [operationId]));
  const reservation = row.reservedSessionId && readStartupReservation(store, row.reservedSessionId);
  const deletion = row.deletionStatus && row.reservedSessionId
    && store.getTaskDeletionOperationByKey(row.taskId, `discard-startup:${row.reservedSessionId}`);
  return { ...row, unstarted, startupOperationId: reservation?.startupOperationId ?? deletion?.input.reservation?.startupOperationId ?? null,
    canDiscard: Boolean(reservation && emptyFailedStartup(store, row.taskId, row.reservedSessionId)) };
}
