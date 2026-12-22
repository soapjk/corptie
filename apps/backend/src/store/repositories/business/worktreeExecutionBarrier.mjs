export function createWorktreeExecutionBarrierRecords(store) {
  return {
    blockedParentDelivery(workerSessionId, id) {
      return store.selectOne(`SELECT 1 FROM child_session_delivery_operations WHERE parent_worker_session_id=? AND (state='blocked' OR (state='superseded' AND json_extract(progress_json,'$.withdrawal.dispatchId') IS NOT NULL AND EXISTS (
        SELECT 1 FROM session_coordination_dispatches d WHERE d.dispatch_id=json_extract(progress_json,'$.withdrawal.dispatchId')
          AND d.target_worker_session_id=child_session_delivery_operations.child_worker_session_id AND d.parent_worker_session_id=child_session_delivery_operations.parent_worker_session_id
          AND d.status NOT IN ('failed','cancelled') AND json_extract(d.request_json,'$.conflictJobId')=json_extract(progress_json,'$.gitJobId')
      ))) AND json_extract(progress_json,'$.gitJobId')=?`, [workerSessionId, id]);
    },

    conflictDispatches(parent_worker_session_id, id) {
      return store.selectAll(`SELECT DISTINCT json_extract(request_json,'$.conflictJobId') AS id
    FROM session_coordination_dispatches WHERE parent_worker_session_id=? AND target_worker_session_id=? AND status NOT IN ('cancelled','failed')
      AND json_extract(request_json,'$.conflictJobId') IS NOT NULL`, [parent_worker_session_id, id]);
    },

    pendingChildDelivery(workerSessionId) {
      return store.selectOne("SELECT 1 FROM child_session_delivery_operations WHERE child_worker_session_id=? AND state IN ('queued','running','waiting') LIMIT 1", [workerSessionId]);
    }
  };
}
