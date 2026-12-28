import { projectPlatformAction } from "../application/platformCatalogPermission.mjs";
export function resolvePlatformAdminSession(store, input = {}) {
  const sessionId = text(input.sessionId);
  const session = sessionId ? store?.getSession(sessionId) : null;
  const admin = session && store.sessionHasCapability(session.id, "platform.manage");
  const projectScope = !admin && projectPlatformAction(input.tool, input.action) ? session?.projectId : null;
  if (!session || session.archived
    || session.deletedAt
    || session.deleted_at
    || (!projectScope && !admin)) {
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
  if (projectScope) {
    const target = input.targetSessionId && (store.getSession(input.targetSessionId)
      ?? store.getSession(store.getLogicalSession(input.targetSessionId)?.legacySessionId));
    if ((input.projectId && input.projectId !== projectScope) || logical.projectId !== projectScope
        || (input.taskId && store.getWorkerSession(input.taskId)?.project_id !== projectScope)
        || (input.targetSessionId && target?.projectId !== projectScope))
      throw Object.assign(new Error("The target belongs to another Project."), {code:"TASK_OUTSIDE_PROJECT",statusCode:403});
  }
  return Object.freeze({
    ...(projectScope && {projectScope}),
    session,
    actorSessionId: session.id,
    logicalSessionId: logical.logicalSessionId
  });
}

function text(value) {
  const normalized = typeof value === "string" ? value.trim() : "";
  return normalized || null;
}
