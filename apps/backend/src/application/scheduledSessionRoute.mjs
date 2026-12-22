export function createScheduledSessionRouteResolver({ store, collaborationCore }) {
  if (!store || !collaborationCore) {
    throw new TypeError("Scheduled Session routing requires store and collaborationCore ports.");
  }

  return async function resolveScheduledSessionRoute(logicalSessionId) {
    const logical = await store.getLogicalSession(logicalSessionId);
    if (!logical) {
      routeError("SESSION_NOT_FOUND", `Logical Session ${logicalSessionId} no longer exists.`);
    }
    if (!logical.legacySessionId) {
      routeError("ROUTE_UNAVAILABLE", `Logical Session ${logicalSessionId} has no current Session projection.`);
    }
    const session = await store.getSession(logical.legacySessionId);
    const agent = session && !session.agentId ? await collaborationCore.getAgentForSession(session.id) : null;
    return {
      logicalSession: logical,
      sessionId: logical.legacySessionId,
      agentId: session?.agentId ?? agent?.agentId ?? null,
      binding: logical.activeBinding
    };
  };
}

function routeError(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}
