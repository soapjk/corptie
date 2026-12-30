import { isMainThread } from "node:worker_threads";

// These fixed handlers run inside the central executor's read transaction.
export const providerSessionLifecycleDomainHandlers = Object.freeze({
  readSessionExecutionContext(store, input = {}) {
    assertWorker();
    const session = store.getSession(input.sessionId);
    const logicalSession = input.logicalSessionId ? store.getLogicalSession(input.logicalSessionId)
      : store.getLogicalSessionByLegacySessionId(input.sessionId);
    if (input.logicalSessionId && logicalSession?.logicalSessionId !== input.logicalSessionId) throw routeError();
    assertSessionRoute(session, logicalSession);
    return { session, logicalSession };
  },

  readSessionTransitionContext(store, input = {}) {
    const context = providerSessionLifecycleDomainHandlers.readSessionExecutionContext(store, input);
    const bindingId = context.logicalSession?.activeBinding?.bindingId ?? null;
    const unsettled = store.listUnsettledSessionTurns(input.sessionId);
    const active = [...unsettled].reverse().find(turn => !bindingId || turn.binding_id === bindingId)
      ?? unsettled.at(-1) ?? null;
    const completed = store.latestCompletedSessionTurn(input.sessionId, bindingId)
      ?? store.latestCompletedSessionTurn(input.sessionId);
    return { ...context, checkpoint: {
      activeTurnId: active?.turn_id ?? null,
      lastCompletedTurnId: completed?.turn_id ?? null
    } };
  },

  readSessionTurnChangesContext(store, input = {}) {
    assertWorker();
    const session = store.getSession(input.sessionId);
    const requestedBinding = input.bindingId ? store.getAgentSessionBinding(input.bindingId) : null;
    if (input.bindingId && !requestedBinding) throw routeError();
    if (requestedBinding?.providerId && requestedBinding.providerId !== input.providerId) throw routeError();
    if (requestedBinding && ![requestedBinding.providerThreadId, requestedBinding.providerSessionId].includes(input.providerThreadId)) {
      throw routeError();
    }
    const providerThreadId = requestedBinding?.providerThreadId ?? input.providerThreadId;
    const logicalSession = store.getLogicalSessionByProviderThreadId(providerThreadId)
      ?? store.getLogicalSessionByLegacySessionId(input.sessionId);
    assertSessionRoute(session, logicalSession);
    const binding = requestedBinding ?? (logicalSession && logicalSession.activeThreadId !== providerThreadId
      ? store.getProviderThreadBinding(providerThreadId) : logicalSession?.activeBinding ?? null);
    if (binding && binding.logicalSessionId !== logicalSession?.logicalSessionId) throw routeError();
    if (binding?.providerId && binding.providerId !== input.providerId) throw routeError();
    if (input.inline) {
      if (!binding?.bindingId || session.archived || session.deleting || logicalSession?.deleting) throw routeError();
      const latest = store.selectOne(`SELECT turn_id, execution_status FROM session_turns
        WHERE session_id=? AND binding_id=?
        ORDER BY COALESCE(started_at,ended_at,updated_at) DESC, turn_id DESC LIMIT 1`,[input.sessionId,binding.bindingId]);
      const undoAvailable = binding.state==="active" && binding.bindingId===logicalSession?.activeBinding?.bindingId &&
        latest?.turn_id===input.turnId && latest.execution_status==="completed" && !store.listUnsettledSessionTurns(input.sessionId).length;
      return {session,logicalSession,binding,undoAvailable,
        items:store.getFileChangeItemsForTurn(input.sessionId,input.turnId,input.providerId,500,binding.bindingId)};
    }
    return { session, logicalSession, binding,
      items: store.getFileChangeItemsForTurn(input.sessionId, input.turnId, input.providerId) };
  }
});

function assertWorker() {
  if (isMainThread) throw Object.assign(new Error("Session lifecycle database snapshots require a database Worker."), {
    code: "STORE_WORKER_REQUIRED", statusCode: 500
  });
}

function assertSessionRoute(session, logicalSession) {
  if (logicalSession && (!session || logicalSession.legacySessionId !== session.id)) {
    throw routeError();
  }
}

function routeError() {
  return Object.assign(new Error("The workspace route does not belong to this Session or Provider binding."), {
    code: "STALE_WORKSPACE_ROUTE", statusCode: 409
  });
}
