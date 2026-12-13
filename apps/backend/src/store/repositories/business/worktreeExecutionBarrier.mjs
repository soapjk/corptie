export function createWorktreeExecutionBarrierRecords(store) {
  return {
    blockedParentDelivery(taskId, id) {
      return store.selectOne(`SELECT 1 FROM child_task_delivery_operations WHERE parent_task_id=? AND (state='blocked' OR (state='superseded' AND json_extract(progress_json,'$.withdrawal.dispatchId') IS NOT NULL AND EXISTS (
        SELECT 1 FROM task_coordination_dispatches d WHERE d.dispatch_id=json_extract(progress_json,'$.withdrawal.dispatchId')
          AND d.target_task_id=child_task_delivery_operations.child_task_id AND d.parent_task_id=child_task_delivery_operations.parent_task_id
          AND d.status NOT IN ('failed','cancelled') AND json_extract(d.request_json,'$.conflictJobId')=json_extract(progress_json,'$.gitJobId')
      ))) AND json_extract(progress_json,'$.gitJobId')=?`, [taskId, id]);
    },

    conflictDispatches(parent_task_id, id) {
      return store.selectAll(`SELECT DISTINCT json_extract(request_json,'$.conflictJobId') AS id
    FROM task_coordination_dispatches WHERE parent_task_id=? AND target_task_id=? AND status NOT IN ('cancelled','failed')
      AND json_extract(request_json,'$.conflictJobId') IS NOT NULL`, [parent_task_id, id]);
    },

    pendingChildDelivery(taskId) {
      return store.selectOne("SELECT 1 FROM child_task_delivery_operations WHERE child_task_id=? AND state IN ('queued','running','waiting') LIMIT 1", [taskId]);
    }
  };
}
