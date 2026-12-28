import { isDeepStrictEqual } from "node:util";
const STATE_KEY = "worktree:auto-follow:v1";
const sameScope = (left, right) => (left?.rootWorkerSessionId ?? null) === (right?.rootWorkerSessionId ?? null)
  && (left?.action ?? null) === (right?.action ?? null);

export function authorizeWorktreeAutoFollow(store, job) {
    const grant = job.details?.automaticFollow;
    const entry = grant && (store.getRuntimeState(STATE_KEY) ?? {})[grant.worktreeId];
    const plan = job.details?.plan;
    const logical = entry && (store.getLogicalSessionByLegacySessionId(entry.sessionId)
      ?? store.getLogicalSession(entry.sessionId));
    const session = logical && store.getSession(logical.legacySessionId);
    const task = session?.workerSessionId ? store.getWorkerSession(session.workerSessionId) : null;
    return Boolean(entry?.enabled === true && entry.revision === grant.revision
      && logical?.activeWorkspaceId === entry.worktreeId && logical.repositoryId === entry.repositoryId
      && Boolean(logical.activeBinding?.boundCwd) && session && !session.archived && !session.deletedAt
      && !logical.archived && !logical.deletedAt && !logical.transitionState
      && (!session.workerSessionId || task && task.id===logical.logicalSessionId
        && task.legacy_session_id===session.id && task.project_id===session.projectId
        && (!entry.taskScope || task.parent_logical_session_id===entry.taskScope.rootWorkerSessionId))
      && !task?.deletion_status && !task?.archived && task?.lifecycle_state !== "done"
      && job.repositoryId === entry.repositoryId && plan?.operationType === "sync"
      && plan.targetWorktreeId === entry.mainWorktreeId
      && sameScope(plan.taskScope,entry.taskScope)
      && plan.items.length === 2
      && plan.items.some(item => item.worktreeId === entry.worktreeId && item.branchName === entry.sourceBranch)
      && plan.items.some(item => item.worktreeId === entry.mainWorktreeId && item.branchName === entry.targetBranch));
  }

export function planWorktreeAutoFollow(store, id, expected, fields, replace) {
  const entries = store.getRuntimeState(STATE_KEY) ?? {};
  const current = entries[id] ?? null;
  if (replace ? !isDeepStrictEqual(current, expected) : !current || current.revision !== expected)
    return { changed: false, entry: current, conflict: true };
  const entry = replace ? fields : { ...current, ...fields };
  if (isDeepStrictEqual(entry, current)) return { changed: false, entry };
  return { changed: true, entries, entry };
}

export function changeWorktreeAutoFollow(store, id, expected, fields, replace) {
  const plan = planWorktreeAutoFollow(store, id, expected, fields, replace);
  if (!plan.changed) return plan;
  const { entries, entry } = plan;
  store.setRuntimeState(STATE_KEY, { ...entries, [id]: entry });
  return { changed: true, entry };
}

// A completed Job is retired immediately. Clear its pointer in the same
// transaction so a newer main commit cannot look like a user-canceled sync.
export function completeWorktreeAutoFollow(store, job) {
  const { worktreeId, revision } = job.details.automaticFollow;
  const entries = store.getRuntimeState(STATE_KEY);
  const entry = entries?.[worktreeId];
  if (!entry || entry.revision !== revision || entry.jobId !== job.id) return;
  store.setRuntimeState(STATE_KEY, { ...entries,
    [worktreeId]: { ...entry, jobId: null, status: "waiting", reason: null } });
}
