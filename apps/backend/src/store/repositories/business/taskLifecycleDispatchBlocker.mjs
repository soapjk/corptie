export function createTaskLifecycleDispatchBlockerRecords(store) {
  return {
    pendingChildDelivery(workerSessionId) {
      return store.selectOne("SELECT 1 FROM child_session_delivery_operations WHERE child_worker_session_id=? AND state IN ('queued','running','waiting') LIMIT 1", [workerSessionId]);
    }
  };
}
