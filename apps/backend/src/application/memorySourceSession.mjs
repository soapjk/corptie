export function resolveMemorySourceSession(store, id) {
  if (typeof id !== "string" || !id.trim() || id.length > 512) return null;
  // A reserved logical Session must never resolve to an unrelated projection
  // whose historical ID happens to be the same string.
  const logical = store.getLogicalSession(id);
  if (logical && (!logical.legacySessionId || logical.deletedAt)) return null;
  const session = store.getSession(logical ? logical.legacySessionId : id);
  if (!session || session.deletedAt || logical && session.logicalSessionId && session.logicalSessionId !== id) return null;
  if (session.sessionKind === "worker" || session.workerSessionId) {
    if (!session.workerSessionId || logical && session.workerSessionId !== id
        || !isWorkerMemorySource(store.getWorkerSession(session.workerSessionId), session)) return null;
  }
  return session.id;
}

// Memory ownership is logical. Evidence always comes from that owner's exact
// message projection, never a sibling or coordination delegate using the same role.
export function isWorkerMemorySource(worker, session) {
  return worker?.session_kind === "worker" && worker.logical_session_id === worker.id && session?.sessionKind === "worker"
    && session.workerSessionId === worker.id && worker.legacy_session_id === session.id
    && (!session.logicalSessionId || session.logicalSessionId === worker.id)
    && session.projectId === worker.project_id && !!worker.role_id && session.agentId === worker.role_id
    && !session.deletedAt && !session.shadowOwnerSessionId && session.sessionPurpose !== "coordinationShadow"
    && !worker.deleted_at && !worker.deletion_status;
}

export function assertWorkerMemoryScope(store, scope) {
  if (!scope.workerSessionId) return;
  const worker = store.getWorkerSession(scope.workerSessionId);
  if (!worker || worker.id !== scope.workerSessionId || !worker.legacy_session_id
      || scope.sessionId != null && scope.sessionId !== worker.legacy_session_id
      || scope.projectId && worker.project_id !== scope.projectId
      || scope.agentId && worker.role_id !== scope.agentId
      || scope.logicalSessionId && scope.logicalSessionId !== worker.id
      || !isWorkerMemorySource(worker, store.getSession(worker.legacy_session_id)))
    throw Object.assign(new Error("Invalid Worker memory scope."), { code: "MEMORY_SCOPE_MISMATCH" });
}
