export function readDataRootMigrationBlockers(store) {
  const blockers = [];
  const checks = [
    ["active_session_turns", "SELECT COUNT(*) AS count FROM session_turns WHERE execution_status IN ('running', 'blocked')"],
    ["agent_work_queue", "SELECT COUNT(*) AS count FROM agent_operations WHERE status IN ('queued', 'running')"],
    ["scheduled_tasks", "SELECT COUNT(*) AS count FROM scheduled_session_runs WHERE status IN ('claimed', 'queued', 'running', 'retry_wait')"],
    ["worktree_integrations", "SELECT COUNT(*) AS count FROM worktree_integration_jobs WHERE status IN ('queued', 'running', 'cancellation_requested', 'replanning')"],
    ["artifact_writes", "SELECT COUNT(*) AS count FROM artifact_content_operations WHERE status IN ('prepared', 'file_committed')"]
  ];
  for (const [kind, sql] of checks) {
    const count = Number(store.selectOne(sql)?.count ?? 0);
    if (count > 0) blockers.push({ kind, count });
  }
  return blockers;
}
