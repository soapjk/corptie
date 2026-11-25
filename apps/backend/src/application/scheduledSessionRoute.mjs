export function createScheduledSessionRouteResolver({ store, collaborationCore }) {
  if (!store || !collaborationCore) {
    throw new TypeError("Scheduled Session routing requires store and collaborationCore ports.");
  }

  return async function resolveScheduledSessionRoute(logicalSessionId) {
    const logical = await store.getLogicalSession(logicalSessionId);
    if (!logical) {
      routeError("SESSION_NOT_FOUND", `Logical Session ${logicalSessionId} no longer exists.`);
    }
    const session = logical.legacySessionId ? await store.getSession(logical.legacySessionId) : null;
    const agent = session && !session.agentId ? await collaborationCore.getAgentForSession(session.id) : null;
    return {
      logicalSession: logical,
      sessionId: logical.legacySessionId ?? logical.logicalSessionId,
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
