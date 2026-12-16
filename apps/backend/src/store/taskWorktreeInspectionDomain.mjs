import { integrationOccupiesWorktree } from "../domain/worktreeIntegrationOccupancy.mjs";
import { emptyFailedStartup } from "./startupSessionIdentity.mjs";
import { sessionCleanupReason, cleanupRuntimeOptions } from "../domain/sessionActivityPolicy.mjs";

export function cleanupSessionBlocker(store, session, options = cleanupRuntimeOptions) {
  const runtime = session && store.getSessionRuntimeBlocker?.(session.id, options);
  return sessionCleanupReason(session, runtime);
}

export function readTaskWorktreeOccupancy(store, taskId, repositoryId, worktreeId) {
  const routes = store.listLogicalSessionsByWorkspaceId(worktreeId);
  let foreign = false;
  let busy = false;
  for (const route of routes) {
    const session = route.legacySessionId ? store.getSession(route.legacySessionId) : null;
    foreign ||= route.taskId !== taskId && session?.taskId !== taskId;
    // A route without a materialized Session cannot prove idle for cleanup.
    busy ||= Boolean(cleanupSessionBlocker(store, session));
  }
  const job = store.listWorktreeIntegrationJobsForWorktree?.(repositoryId, worktreeId)
    .find(job => integrationOccupiesWorktree(job, worktreeId));
  return { foreign, busy, job };
}

export function readTaskStartupWorktree(store, taskId, repositoryId) {
        const startup = store.selectOne(
          `SELECT worktree_id FROM project_session_startup_operations
           WHERE task_id=? AND worktree_id IS NOT NULL
           ORDER BY allocated_at DESC LIMIT 1`,
          [taskId]
        );
  return startup?.worktree_id ? store.getGitWorktree(startup.worktree_id) : null;
}

export function readFailedStartupAllocation(store, task, session) {
  const blocked = (blocker = "NO_WORKSPACE_ROUTE") => ({blocker});
  if (session?.awaitingStartupBinding && task.creation_state === "failed") {
    const reservation = emptyFailedStartup(store, task.id, session.id);
    if (reservation) return { reservation };
  }
  const operations = store.selectAll(
    "SELECT * FROM project_session_startup_operations WHERE task_id=? AND worktree_id IS NOT NULL",
    [task.id]
  );
  if (!operations.length || new Set(operations.map(row => row.worktree_id)).size !== 1) return blocked();
  if (operations.some(row => !["failed_manual_cleanup", "failed_compensated"].includes(row.state))) return blocked();
  const repositoryId = store.getTaskWorkspaceContext(task)?.repository?.id;
  const target = store.getGitWorktree(operations[0].worktree_id);
  if (!target || target.repositoryId !== repositoryId) return blocked();
  if (target.isMain || store.selectOne("SELECT 1 FROM project_git_bindings WHERE worktree_id=?", [target.worktreeId])) return blocked("MAIN_WORKTREE");
  let allocation;
  const owner = operations.find(row => {
    try {
      const value = JSON.parse(row.allocation_json ?? "null");
      if (value?.reused !== false || value.createdByStartupOperationId !== row.startup_operation_id
        || value.worktreeId !== target.worktreeId || value.repositoryId !== repositoryId
        || row.repository_id !== repositoryId || !value.canonicalWorktreePath
        || !value.headIdentity?.branch) return false;
      allocation = value;
      return true;
    } catch { return false; }
  });
  if (!owner || (target.createdByStartupOperationId && target.createdByStartupOperationId !== owner.startup_operation_id)) return blocked();
  const otherOwner = store.selectOne(
    "SELECT task_id FROM project_session_startup_operations WHERE worktree_id=? AND task_id<>? LIMIT 1",
    [target.worktreeId, task.id]
  );
  if (otherOwner) return blocked("SHARED_WITH_ACTIVE_TASK");
  if (store.listSessionsByTask(task.id).some(candidate => cleanupSessionBlocker(store, candidate))) return blocked("SESSION_BUSY");
  return {repositoryId, target, owner, allocation};
}
