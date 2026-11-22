// A delegation belongs to an exact Session pair. Source strings never grant it.
export function coordinationDelegation(store, logicalSessionId, { includeRetired = false } = {}) {
  const request = store.selectOne("SELECT main_session_id,parent_task_id,request_id,status FROM coordination_requests WHERE shadow_session_id=?", [logicalSessionId]);
  const summary = request ? null : store.selectOne("SELECT main_session_id,parent_task_id,state FROM coordination_shadow_sessions WHERE shadow_session_id=?", [logicalSessionId]);
  const delegation = request ?? summary;
  if (!delegation || summary && summary.state !== "ready"
    || request && !includeRetired && ["completed", "failed", "cancelled"].includes(request.status)) return null;
  const main = store.getLogicalSession(delegation.main_session_id);
  const target = store.getLogicalSession(logicalSessionId);
  const owner = main && store.getSession(main.legacySessionId);
  const session = target && store.getSession(target.legacySessionId);
  const task = store.getTask(delegation.parent_task_id);
  if (!task || task.archived || task.deletion_status || !owner || !session
    || owner.archived || owner.deletedAt || session.archived || session.deletedAt
    || main.archived || target.archived || main.activeBinding?.state !== "active" || target.activeBinding?.state !== "active"
    || task.current_session_id !== owner.id || owner.taskId !== task.id || session.taskId !== task.id
    || owner.workId !== task.work_id || session.workId !== task.work_id
    || session.agentId !== owner.agentId || task.main_agent_id && session.agentId !== task.main_agent_id) return null;
  return { kind: request ? "request-shadow" : "summary-shadow", mainSessionId: main.logicalSessionId,
    requestId: request?.request_id ?? null, executionPolicy: "delegated-session", taskId: task.id };
}

export function relatedTaskWorktrees(store, task) {
  return store.selectAll(`WITH RECURSIVE family(id) AS (
    SELECT id FROM tasks WHERE id=? AND work_id=?
    UNION SELECT t.id FROM tasks t JOIN family f ON t.parent_task_id=f.id
      WHERE t.work_id=? AND t.archived=0 AND COALESCE(t.deletion_status,'')=''
  ), related(worktree_id) AS (
    SELECT d.worktree_id FROM family f JOIN task_delivery_worktrees d ON d.task_id=f.id
    UNION SELECT l.active_workspace_id FROM family f JOIN tasks t ON t.id=f.id
      JOIN logical_sessions l ON l.legacy_session_id=t.current_session_id
  ) SELECT DISTINCT w.worktree_id AS id, w.path FROM related JOIN git_worktrees w USING(worktree_id) WHERE w.availability='available' ORDER BY w.worktree_id`,
    [task.id, task.work_id, task.work_id]);
}

export function delegatedWorktreePaths(store, task, cwd) {
  return [...new Set([cwd, ...relatedTaskWorktrees(store,task).map(tree => tree.path)].filter(Boolean))];
}

export function coordinationCreationPolicy(store, context) {
  if (!["coordination-request", "coordination-shadow"].includes(context.source)) return null;
  const main = store.getLogicalSession(context.shadowOwnerSessionId);
  const owner = main && store.getSession(main.legacySessionId);
  const task = owner?.taskId && store.getTask(owner.taskId);
  const record = context.source === "coordination-request"
    ? store.selectOne("SELECT * FROM coordination_requests WHERE request_id=?", [context.requestId])
    : store.selectOne("SELECT * FROM coordination_shadow_sessions WHERE main_session_id=?", [context.shadowOwnerSessionId]);
  const previous = context.source === "coordination-shadow" && record?.shadow_session_id
    ? store.getLogicalSession(record.shadow_session_id) : null;
  const priorSession = previous && store.getSession(previous.legacySessionId);
  const replacing = context.source === "coordination-shadow" && context.previousShadowId && record?.shadow_session_id === context.previousShadowId
    && (!priorSession || priorSession.deletedAt || priorSession.archived || previous.archived || previous.deletedAt);
  if (!record || !task || record.main_session_id !== main?.logicalSessionId || record.parent_task_id !== task.id
    || (record.shadow_session_id && !replacing) || owner.archived || owner.deletedAt || main.archived || main.activeBinding?.state !== "active"
    || task.archived || task.deletion_status || task.current_session_id !== owner.id
    || task.id !== context.taskId || task.work_id !== context.workId || owner.agentId !== context.actorId
    || ["completed", "failed", "cancelled"].includes(record.status)) {
    throw Object.assign(new Error("The coordination Session reservation is no longer valid."), { code: "COORDINATION_RESERVATION_INVALID" });
  }
  return "delegated-session";
}

// Existing retired/invalid delegations must never fall through to ordinary tools.
export function coordinationExecutionPolicy(store, logicalSessionId) {
  const delegation = coordinationDelegation(store, logicalSessionId);
  if (delegation) return delegation.executionPolicy;
  if (store.selectOne("SELECT 1 FROM coordination_requests WHERE shadow_session_id=?", [logicalSessionId])
    || store.selectOne("SELECT 1 FROM coordination_shadow_sessions WHERE shadow_session_id=?", [logicalSessionId])) {
    throw Object.assign(new Error("The coordination Session delegation is unavailable."), { code: "COORDINATION_DELEGATION_UNAVAILABLE" });
  }
  return null;
}


// These host reviews persist a structured decision. Ordinary mailbox messages
// and requests to repair a blocked delivery use the Session's Provider turn.
export function requiresCoordinationReview(source) {
  if (source?.coordinationContinuation || source?.checklistContinuation) return true;
  return Boolean(source?.mailboxMessageId && [
    "shadow_requirement", "shadow_report", "parent_report", "shadow_decision",
    "checklist_continuation", "checklist_decision_answer", "verification_continuation"
  ].includes(source.coordinationPurpose));
}
