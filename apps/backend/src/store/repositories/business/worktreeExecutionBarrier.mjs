export function createWorktreeExecutionBarrierRecords(store) {
  return {
    blockedParentDelivery(taskId, id) {
      return store.selectOne("SELECT 1 FROM child_task_delivery_operations WHERE parent_task_id=? AND state='blocked' AND json_extract(progress_json,'$.gitJobId')=?", [taskId, id]);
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
