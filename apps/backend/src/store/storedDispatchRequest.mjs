import { activeWorkerSessionSQL } from "./workerSessionScope.mjs";
// Preserve field order for the existing idempotency comparison with older receipts.
export function readDispatchRequest(row) {
  const request = JSON.parse(row.request_json);
  if (request.creation && Object.hasOwn(request.creation, "agentId")) {
    request.creation = Object.fromEntries(Object.entries(request.creation).map(([key, value]) =>
      [key === "agentId" ? "roleId" : key, value]));
  }
  return request;
}

// A follow-up send changes the work, never the authorization on creation.
// Resolve it at read time; keep the original request untouched for idempotent replay.
export function closeoutPolicy(store, row) {
  if (!row) return {};
  const request = readDispatchRequest(row);
  if (request.reassignment) return {...request,...request.reassignment.policy};
  if (request.action !== "send" || request.closeoutMode) return request;
  const creation = store.selectOne(`SELECT request_json FROM session_coordination_dispatches
    WHERE parent_worker_session_id=? AND target_worker_session_id=? AND json_extract(request_json,'$.action')='create'
      AND status NOT IN ('failed','cancelled') ORDER BY rowid DESC LIMIT 1`, [row.parent_worker_session_id,row.target_worker_session_id]);
  return creation ? readDispatchRequest(creation) : {};
}

export function latestWorkDispatch(store, workerSessionId) {
  return store.selectOne(`SELECT d.* FROM session_coordination_dispatches d WHERE d.target_worker_session_id=?
    AND json_extract(d.request_json,'$.action') IN ('create','send')
    AND NOT (d.status='failed' AND d.mailbox_message_id IS NULL AND d.operation_id IS NULL)
    ORDER BY d.rowid DESC LIMIT 1`,[workerSessionId]);
}

export function matchesReviewedResult(store, review) {
  const {latestDispatchId,evidence}=JSON.parse(review.recovery_json);
  const current=latestWorkDispatch(store,review.worker_session_id);
  if (!current || current.status!=="completed" || current.dispatch_id!==latestDispatchId || !Array.isArray(evidence) || !evidence.length) return false;
  const final=store.selectOne(`SELECT i.id,i.status FROM agent_operations op
    JOIN logical_sessions l ON l.logical_session_id=? AND l.legacy_session_id=op.session_id
      AND l.parent_logical_session_id=? AND ${activeWorkerSessionSQL}
    JOIN session_items i
    ON i.session_id=op.session_id AND i.turn_id=op.target_turn_id
    WHERE op.operation_id=? AND op.status='completed' AND i.type='agentMessage' AND COALESCE(i.presentation_role,'') NOT IN ('commentary','reasoning')
    ORDER BY i.created_at DESC,i.id DESC LIMIT 1`,[review.worker_session_id,current.parent_worker_session_id,current.operation_id]);
  return Boolean(final && (final.status??"completed")==="completed" && evidence.includes(final.id));
}
