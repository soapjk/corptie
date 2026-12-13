export function resolvePlatformAdminSession(store, input = {}) {
  const sessionId = text(input.sessionId);
  const session = sessionId ? store?.getSession(sessionId) : null;
  if (!session || session.archived
    || session.deletedAt
    || session.deleted_at
    || !store.sessionHasCapability(session.id, "platform.manage")) {
    const error = new Error("Platform administration requires an authenticated Session with the platform.manage capability.");
    error.code = "PLATFORM_ADMIN_SESSION_REQUIRED";
    throw error;
  }
  const logical = store.getLogicalSessionByLegacySessionId(session.id);
  if (!logical?.logicalSessionId || logical.archived || logical.activeBinding?.state !== "active") {
    const error = new Error("Platform administration requires an active logical Session binding.");
    error.code = "PLATFORM_ADMIN_SESSION_REQUIRED";
    throw error;
  }
  return Object.freeze({
    session,
    actorSessionId: session.id,
    logicalSessionId: logical.logicalSessionId
  });
}

function text(value) {
  const normalized = typeof value === "string" ? value.trim() : "";
  return normalized || null;
}
