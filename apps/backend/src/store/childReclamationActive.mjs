export function childReclamationActive(store, taskId) {
  return Boolean(store.selectOne(`SELECT 1 FROM child_reclamation_receipts WHERE task_id=? AND completed_at IS NULL
      UNION ALL SELECT 1 FROM coordination_shadow_reclamation WHERE task_id=? AND phase='delivery' LIMIT 1`,[taskId,taskId]));
}
