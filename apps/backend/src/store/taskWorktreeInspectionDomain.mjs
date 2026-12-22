import { primaryWorker } from "./projectWorkspaceDataOwnership.mjs";
import { integrationOccupiesWorktree } from "../domain/worktreeIntegrationOccupancy.mjs";
import { emptyFailedStartup } from "./startupSessionIdentity.mjs";
import { sessionCleanupReason, cleanupRuntimeOptions } from "../domain/sessionActivityPolicy.mjs";

export function cleanupSessionBlocker(store, session, options = cleanupRuntimeOptions) {
  const runtime = session && store.getSessionRuntimeBlocker?.(session.id, options);
  return sessionCleanupReason(session, runtime);
}

export function readWorkerSessionWorktreeOccupancy(store, workerSessionId, repositoryId, worktreeId) {
  const routes = store.listLogicalSessionsByWorkspaceId(worktreeId);
  let foreign = false;
  let busy = false;
  for (const route of routes) {
    const session = route.legacySessionId ? store.getSession(route.legacySessionId) : null;
    foreign ||= (route.workerSessionId ?? session?.workerSessionId ?? route.logicalSessionId) !== workerSessionId
      || Boolean(session && (session.workerSessionId !== workerSessionId
        || session.logicalSessionId && session.logicalSessionId !== route.logicalSessionId));
    // A route without a materialized Session cannot prove idle for cleanup.
    busy ||= Boolean(cleanupSessionBlocker(store, session));
  }
  const job = store.listWorktreeIntegrationJobsForWorktree?.(repositoryId, worktreeId)
    .find(job => integrationOccupiesWorktree(job, worktreeId));
  return { foreign, busy, job };
}

export function readWorkerSessionStartupWorktree(store, workerSessionId, repositoryId) {
  const allocations = store.selectAll(`SELECT o.worktree_id,o.startup_operation_id,o.repository_id,
      o.logical_session_id,o.project_id,t.project_id AS owner_project_id,w.created_by_startup_operation_id,w.dedicated
    FROM project_session_startup_operations o JOIN logical_sessions t ON t.logical_session_id=o.worker_session_id
    LEFT JOIN git_worktrees w ON w.worktree_id=o.worktree_id AND w.repository_id=o.repository_id
    WHERE o.worker_session_id=? AND ${primaryWorker} AND o.worktree_id IS NOT NULL`,[workerSessionId]);
  if (!allocations.length) return null;
  const owner=allocations.find(row=>row.startup_operation_id===row.created_by_startup_operation_id && row.dedicated);
  if (!owner || allocations.some(row=>row.worktree_id!==owner.worktree_id || row.repository_id!==repositoryId
      || row.project_id!==row.owner_project_id || row.logical_session_id && row.logical_session_id!==workerSessionId)
    || store.selectOne(`SELECT 1 FROM session_delivery_worktrees WHERE worktree_id=? AND worker_session_id<>?
      UNION ALL SELECT 1 FROM project_git_bindings WHERE worktree_id=? LIMIT 1`,[owner.worktree_id,workerSessionId,owner.worktree_id]))
    throw Object.assign(new Error("启动记录无法证明工作区由此会话独占。"), {code:"TASK_DELETE_SCOPE_INVALID"});
  return store.getGitWorktree(owner.worktree_id);
}

export function readFailedStartupAllocation(store, task, session) {
  const blocked = (blocker = "NO_WORKSPACE_ROUTE") => ({blocker});
  if (session?.awaitingStartupBinding && task.creation_state === "failed") {
    const reservation = emptyFailedStartup(store, task.id, session.id);
    if (reservation) return { reservation };
  }
  const operations = store.selectAll(
    "SELECT * FROM project_session_startup_operations WHERE worker_session_id=? AND worktree_id IS NOT NULL",
    [task.id]
  );
  if (!operations.length || operations.some(row=>row.project_id!==task.project_id || row.logical_session_id && row.logical_session_id!==task.id)
      || new Set(operations.map(row => row.worktree_id)).size !== 1) return blocked();
  if (operations.some(row => !["failed_manual_cleanup", "failed_compensated"].includes(row.state))) return blocked();
  const repositoryId = store.getWorkerSessionWorkspaceContext(task)?.repository?.id;
  const target = store.getGitWorktree(operations[0].worktree_id);
  if (!target || target.repositoryId !== repositoryId) return blocked();
  if (target.isMain || store.selectOne("SELECT 1 FROM project_git_bindings WHERE worktree_id=?", [target.worktreeId])) return blocked("MAIN_WORKTREE");
  let allocation;
  const owner = operations.find(row => {
    try {
      const value = JSON.parse(row.allocation_json ?? "null");
      if (value?.reused !== false || value.createdByStartupOperationId !== row.startup_operation_id
        || value.worktreeId !== target.worktreeId || value.repositoryId !== repositoryId
        || row.repository_id !== repositoryId || value.canonicalWorktreePath !== (target.canonicalPath || target.path)
        || !value.headIdentity?.branch) return false;
      allocation = value;
      return true;
    } catch { return false; }
  });
  if (!owner || (target.createdByStartupOperationId && target.createdByStartupOperationId !== owner.startup_operation_id)) return blocked();
  const otherOwner = store.selectOne(
    "SELECT worker_session_id FROM project_session_startup_operations WHERE worktree_id=? AND worker_session_id<>? LIMIT 1",
    [target.worktreeId, task.id]
  );
  if (otherOwner) return blocked("SHARED_WITH_ACTIVE_TASK");
  if (store.listSessionsByWorkerSession(task.id).some(candidate => cleanupSessionBlocker(store, candidate))) return blocked("SESSION_BUSY");
  return {repositoryId, target, owner, allocation};
}
