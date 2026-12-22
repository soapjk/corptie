export function childReclamationActive(store, workerSessionId) {
  return Boolean(store.selectOne(`SELECT 1 FROM child_reclamation_receipts WHERE worker_session_id=? AND completed_at IS NULL
      UNION ALL SELECT 1 FROM coordination_shadow_reclamation r WHERE r.worker_session_id=? AND r.phase='delivery'
      AND NOT EXISTS (SELECT 1 FROM child_session_delivery_operations o
        WHERE o.child_worker_session_id=r.worker_session_id AND o.approval_operation_id=r.report_id||':'||r.worker_session_id
          AND o.state='blocked' AND o.phase='code' AND o.error_code='SHADOW_REVIEW_CHANGED'
          AND json_extract(o.actor_json,'$.type')='shadow_session' AND json_extract(o.actor_json,'$.id')=r.shadow_session_id)
      LIMIT 1`,[workerSessionId,workerSessionId]));
}
