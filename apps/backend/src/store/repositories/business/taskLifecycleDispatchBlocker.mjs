export function createTaskLifecycleDispatchBlockerRecords(store) {
  return {
    pendingChildDelivery(taskId) {
      return store.selectOne("SELECT 1 FROM child_task_delivery_operations WHERE child_task_id=? AND state IN ('queued','running','waiting') LIMIT 1", [taskId]);
    }
  };
}
