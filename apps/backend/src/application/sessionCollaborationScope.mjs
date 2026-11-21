// Shared Store-backed authorization for live collaboration and startup recovery.
// Recovery must apply the same ownership/route rules without constructing a
// Provider runtime or granting a Worker any Session creation capability.
export function resolveCollaborationSession(store, sessionId) {
  if (!sessionId) return null;
  const logical = store.getLogicalSession(sessionId);
  return logical?.legacySessionId ? store.getSession(logical.legacySessionId) : store.getSession(sessionId);
}

export function collaborationScope(store, collaborationCore, metadata, actorId, options = {}) {
  const sourceId = required(metadata?.sessionId, "source session metadata");
  const session = resolveCollaborationSession(store, sourceId);
  if (!session) throw coded("SOURCE_SESSION_NOT_FOUND", "Authenticated source Session was not found.");
  const bound = collaborationCore.getAgentForSession(session.id);
  if (!bound || bound.agentId !== actorId) throw coded("SOURCE_SESSION_ACTOR_MISMATCH", "Authenticated Agent does not own the source Session.");
  const logical = store.getLogicalSession(sourceId) ?? store.getLogicalSessionByLegacySessionId(session.id);
  const claimedWorkId = optional(metadata?.workId);
  const claimedTaskId = optional(metadata?.taskId);
  if ((options.mutation || options.validateContext) && claimedWorkId && claimedWorkId !== session.workId) {
    throw coded("COLLABORATION_CONTEXT_MISMATCH",
      `Runtime Work ${claimedWorkId} does not match authenticated Session ${logical?.logicalSessionId ?? session.id} bound Work ${session.workId ?? "none"}. Refresh the Session route before retrying.`, 409);
  }
  if ((options.mutation || options.validateContext) && claimedTaskId && claimedTaskId !== session.taskId) {
    throw coded("COLLABORATION_CONTEXT_MISMATCH",
      `Runtime parent Task ${claimedTaskId} does not match authenticated Session ${logical?.logicalSessionId ?? session.id} bound Task ${session.taskId ?? "none"}. Refresh the Session route before retrying.`, 409);
  }
  if((options.mutation||options.validateContext)&&metadata?.providerBindingId&&metadata.providerBindingId!==logical?.activeBinding?.bindingId)throw coded('STALE_SESSION_ROUTE','The authenticated binding was superseded.',409);
  if (options.mutation && logical && logical.activeBinding?.state !== "active") {
    throw coded("STALE_SESSION_ROUTE", "The source Session route is superseded; recover the active Session before mutating collaboration state.", 409);
  }
  return { agent: bound, session, logical, logicalSessionId: logical?.logicalSessionId ?? session.logicalSessionId ?? session.id };
}

export function assertCollaborationCreationSource(store, scope) {
  if (!scope.logical || scope.logical.archived || scope.session.archived || scope.session.deletedAt
    || scope.logical.activeBinding?.state !== "active") throw coded("STALE_SESSION_ROUTE", "An active authenticated Session is required for Task creation.", 409);
  if (!["workChat", "worker"].includes(scope.session.sessionKind)) throw coded("COLLABORATION_CREATE_FORBIDDEN", "A bound Work Chat or Worker Session is required.", 403);
  if (scope.session.sessionKind === "worker" && store.getTask(scope.session.taskId)?.work_id !== scope.session.workId) {
    throw coded("COLLABORATION_CONTEXT_MISMATCH", "Worker Task does not belong to the authenticated Work.", 409);
  }
}

export function coordinationScope(store, collaborationCore, metadata, actorId) {
  const scope = collaborationScope(store, collaborationCore, metadata, actorId, { mutation: true });
  assertCollaborationCreationSource(store, scope);
  const parent = store.getTask(scope.session.taskId);
  if (scope.session.sessionKind !== "worker" || !parent || parent.archived
    || parent.deletion_status || parent.lifecycle_state === "done") throw coded("TASK_PARENT_UNAVAILABLE", "An active root Task Session is required.", 403);
  if (metadata.providerBindingId && metadata.providerBindingId !== scope.logical.activeBinding.bindingId) throw coded("STALE_SESSION_ROUTE", "Refresh the Session route.", 409);
  return { ...scope, parent };
}

function required(value, field) {
  const result = typeof value === "string" ? value.trim() : "";
  if (!result) throw coded("INVALID_INPUT", `${field} is required.`);
  return result;
}
function optional(value) { const result = typeof value === "string" ? value.trim() : ""; return result || null; }
function coded(code, message, statusCode = 400) { return Object.assign(new Error(message), { code, statusCode }); }
