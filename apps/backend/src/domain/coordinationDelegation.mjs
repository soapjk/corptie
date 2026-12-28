// A delegation belongs to an exact Session pair. Source strings never grant it.
export function coordinationDelegation(store, logicalSessionId, { includeRetired = false, summaryCapability = null, projection = null } = {}) {
  const request = store.records.coordinationDelegation.requestForShadow(logicalSessionId);
  const summary = request ? null : store.records.coordinationDelegation.summaryForShadow(logicalSessionId);
  const delegation = request ?? summary;
  if (!delegation || summary && summary.state !== "ready"
    || request && !includeRetired && ["completed", "failed", "cancelled"].includes(request.status)) return null;
  if (summary && summaryCapability) {
    const scope = JSON.parse(summary.scope_json);
    if (!Array.isArray(scope) || !scope.includes(summaryCapability)) return null;
  }
  const main = store.getLogicalSession(delegation.main_session_id);
  const target = projection?.logical ?? store.getLogicalSession(logicalSessionId);
  const owner = main && store.getSession(main.legacySessionId);
  const session = projection?.session ?? (target && store.getSession(target.legacySessionId));
  if (target?.logicalSessionId !== logicalSessionId || session?.id !== target?.legacySessionId) return null;
  const task = store.getWorkerSession(delegation.parent_worker_session_id);
  if (!task || task.id !== main?.logicalSessionId || logicalSessionId === task.id || task.archived || task.deletion_status || !owner || !session
    || owner.id === session.id || owner.sessionKind !== 'worker' || session.sessionKind !== 'worker'
    || target.logicalSessionId !== logicalSessionId || target.deletedAt || main.deletedAt
    || owner.archived || owner.deletedAt || session.archived || session.deletedAt
    || main.archived || target.archived || main.activeBinding?.state !== "active" || target.activeBinding?.state !== "active"
    || task.legacy_session_id !== owner.id || owner.workerSessionId !== task.id || session.workerSessionId !== task.id
    || owner.projectId !== task.project_id || session.projectId !== task.project_id) return null;
  return { kind: request ? "request-shadow" : "summary-shadow", mainSessionId: main.logicalSessionId, ownerSessionId: owner.id,
    requestId: request?.request_id ?? null, executionPolicy: "delegated-session", workerSessionId: task.id };
}

export function relatedWorkerSessionWorktrees(store, task) {
  return store.records.coordinationDelegation.relatedWorktrees(task.id, task.project_id, task.project_id);
}

export function delegatedWorktreePaths(store, task, cwd) {
  return [...new Set([cwd, ...relatedWorkerSessionWorktrees(store,task).map(tree => tree.path)].filter(Boolean))];
}

export function coordinationCreationPolicy(store, context) {
  if (!["coordination-request", "coordination-shadow"].includes(context.source)) return null;
  const main = store.getLogicalSession(context.shadowOwnerSessionId);
  const owner = main && store.getSession(main.legacySessionId);
  const task = owner?.workerSessionId && store.getWorkerSession(owner.workerSessionId);
  const record = context.source === "coordination-request"
    ? store.records.coordinationDelegation.requestById(context.requestId)
    : store.records.coordinationDelegation.shadowForMain(context.shadowOwnerSessionId);
  const previous = context.source === "coordination-shadow" && record?.shadow_session_id
    ? store.getLogicalSession(record.shadow_session_id) : null;
  const priorSession = previous && store.getSession(previous.legacySessionId);
  const replacing = context.source === "coordination-shadow" && context.previousShadowId && record?.shadow_session_id === context.previousShadowId
    && (!priorSession || priorSession.deletedAt || priorSession.archived || previous.archived || previous.deletedAt);
  if (!record || !task || task.id !== main?.logicalSessionId || record.main_session_id !== main.logicalSessionId || record.parent_worker_session_id !== task.id
    || (record.shadow_session_id && !replacing) || owner.archived || owner.deletedAt || main.archived || main.activeBinding?.state !== "active"
    || task.archived || task.deletion_status || task.legacy_session_id !== owner.id
    || task.id !== context.workerSessionId || task.project_id !== context.projectId || owner.agentId !== context.actorId
    || ["completed", "failed", "cancelled"].includes(record.status)) {
    throw Object.assign(new Error("The coordination Session reservation is no longer valid."), { code: "COORDINATION_RESERVATION_INVALID" });
  }
  return "delegated-session";
}

// Existing retired/invalid delegations must never fall through to ordinary tools.
export function coordinationExecutionPolicy(store, logicalSessionId, recordDelegation) {
  const delegation = coordinationDelegation(store, logicalSessionId);
  if (delegation) {
    recordDelegation?.(delegation);
    return delegation.executionPolicy;
  }
  if (store.records.coordinationDelegation.hasRequest(logicalSessionId)
    || store.records.coordinationDelegation.hasShadow(logicalSessionId)) {
    throw Object.assign(new Error("The coordination Session delegation is unavailable."), { code: "COORDINATION_DELEGATION_UNAVAILABLE" });
  }
  return null;
}


// These host reviews persist a structured decision. Ordinary mailbox messages
// and requests to repair a blocked delivery use the Session's Provider turn.
export function requiresCoordinationReview(source) {
  if (source?.checklistContinuation?.executeStep && source.type==="mailbox_event" &&
      source.coordinationPurpose==="checklist_continuation") return false;
  if (source?.coordinationContinuation || source?.checklistContinuation) return true;
  if (source?.coordinationPurpose==="shadow_delivery_blocked" && source.mailboxMessageId && source.conflictNoticeId) return true;
  return Boolean(source?.mailboxMessageId && [
    "shadow_requirement", "shadow_report", "parent_report", "shadow_decision",
    "checklist_continuation", "checklist_decision_answer", "verification_continuation"
  ].includes(source.coordinationPurpose));
}
