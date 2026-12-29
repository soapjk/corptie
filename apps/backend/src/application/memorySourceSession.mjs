import { coordinationDelegation } from "../domain/coordinationDelegation.mjs";

// Keep the caller for audit and startup recall. Worker memories belong to
// the logical worker shared by its main Session and live shadows.
export function sessionMemoryScope(session, agentId = session.agentId) {
  return {
    sessionId: session.id,
    projectId: session.projectId ?? null,
    workerSessionId: session.workerSessionId ?? null,
    agentId: agentId ?? null
  };
}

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

// Automatic extraction requires the owner's exact message projection.
export function isWorkerMemorySource(worker, session) {
  return worker?.session_kind === "worker" && worker.logical_session_id === worker.id && session?.sessionKind === "worker"
    && session.workerSessionId === worker.id && worker.legacy_session_id === session.id
    && (!session.logicalSessionId || session.logicalSessionId === worker.id)
    && session.projectId === worker.project_id && !!worker.role_id && session.agentId === worker.role_id
    && !session.deletedAt && !session.shadowOwnerSessionId && session.sessionPurpose !== "coordinationShadow"
    && !worker.deleted_at && !worker.deletion_status;
}

export function canAccessWorkerMemory(store, worker, session) {
  if (isWorkerMemorySource(worker, session)) return true;
  if (!worker || session?.sessionPurpose !== "coordinationShadow" || !session.logicalSessionId
      || session.shadowOwnerSessionId !== worker.id || session.workerSessionId !== worker.id
      || session.agentId !== worker.role_id || session.projectId !== worker.project_id || session.deleting) return false;
  const logical = store.getLogicalSession(session.logicalSessionId);
  if (!logical || logical.agentId !== session.agentId || logical.projectId !== session.projectId) return false;
  const delegation = coordinationDelegation(store, session.logicalSessionId, { projection: { logical, session } });
  return delegation?.workerSessionId === worker.id && delegation.ownerSessionId === worker.legacy_session_id
    && isWorkerMemorySource(worker, store.getSession(delegation.ownerSessionId));
}

export function assertWorkerMemoryScope(store, scope) {
  if (!scope.workerSessionId) return;
  const worker = store.getWorkerSession(scope.workerSessionId);
  const session = worker?.legacy_session_id && store.getSession(scope.sessionId ?? worker.legacy_session_id);
  if (!worker || worker.id !== scope.workerSessionId || !worker.legacy_session_id
      || scope.projectId && worker.project_id !== scope.projectId
      || scope.agentId && worker.role_id !== scope.agentId
      || scope.logicalSessionId && scope.logicalSessionId !== (session?.logicalSessionId ?? worker.id)
      || !canAccessWorkerMemory(store, worker, session))
    throw Object.assign(new Error("Invalid Worker memory scope."), { code: "MEMORY_SCOPE_MISMATCH" });
}
