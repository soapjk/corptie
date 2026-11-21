import { isMainThread } from "node:worker_threads";

// One read transaction returns the route and its Session together. Provider
// aliases/runtime capabilities are resolved by the caller from this data.
export function getSessionReferenceData(store, requestedSessionId) {
  if (isMainThread) throw new Error("Session route reads require a database Worker.");
  const requested = typeof requestedSessionId === "string" ? requestedSessionId.trim() : "";
  if (!requested) return null;
  const logical = store.getLogicalSession(requested) ?? store.getLogicalSessionByLegacySessionId(requested);
  const sessionId = logical?.legacySessionId ?? requested;
  const session = store.getSession(sessionId);
  return session ? { requestedSessionId: requested, sessionId, session, logical } : null;
}

export function getCoordinationRequestForUserOperation(store, taskId) {
  if (isMainThread) throw new Error("Message coordination reads require a database Worker.");
  return store.selectOne("SELECT request_id,main_session_id FROM coordination_requests WHERE operation_id=?", [taskId]);
}

export function getHistoricalSessionReferenceData(store, sessionId, bindingId) {
  const data = getSessionReferenceData(store, sessionId);
  if (!data?.logical || !bindingId) return null;
  const binding = store.getAgentSessionBinding(bindingId);
  if (!binding || binding.logicalSessionId !== data.logical.logicalSessionId) return null;
  return { ...data, binding };
}
