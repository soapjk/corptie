import { coordinationDelegation } from "../domain/coordinationDelegation.mjs";

// Shared Store-backed authorization for live collaboration and startup recovery.
// Recovery must apply the same ownership/route rules without constructing a
// Provider runtime or granting a Worker any Session creation capability.
export function resolveCollaborationSession(store, sessionId) {
  if (!sessionId) return null;
  const logical = store.getLogicalSession(sessionId);
  if (!logical) return store.getSession(sessionId);
  return logical.legacySessionId ? store.getSession(logical.legacySessionId) : null;
}

function sessionScope(store, metadata, options) {
  const sourceId = required(metadata?.sessionId, "source session metadata");
  const session = resolveCollaborationSession(store, sourceId);
  if (!session) throw coded("SOURCE_SESSION_NOT_FOUND", "Authenticated source Session was not found.");
  const logical = store.getLogicalSession(sourceId) ?? store.getLogicalSessionByLegacySessionId(session.id);
  const claimedProjectId = optional(metadata?.projectId);
  const claimedWorkerSessionId = optional(metadata?.workerSessionId);
  if ((options.mutation || options.validateContext) && (
    metadata.logicalSessionId != null && metadata.logicalSessionId !== logical?.logicalSessionId
    || metadata.routingVersion != null && metadata.routingVersion !== logical?.routingVersion
    || metadata.ownershipRevision != null && metadata.ownershipRevision !== logical?.ownershipRevision
    || metadata.parentLogicalSessionId != null && metadata.parentLogicalSessionId !== logical?.parentLogicalSessionId
    || logical?.projectId != null && logical.projectId !== session.projectId
    || logical?.activeBinding && logical.activeBinding.routingVersion !== logical.routingVersion
  )) throw coded('STALE_SESSION_ROUTE','Authenticated Session ownership changed.',409);
  if ((options.mutation || options.validateContext) && claimedProjectId && claimedProjectId !== session.projectId) {
    throw coded("COLLABORATION_CONTEXT_MISMATCH",
      `Runtime Project ${claimedProjectId} does not match authenticated Session ${logical?.logicalSessionId ?? session.id} bound Project ${session.projectId ?? "none"}. Refresh the Session route before retrying.`, 409);
  }
  if ((options.mutation || options.validateContext) && claimedWorkerSessionId && claimedWorkerSessionId !== session.workerSessionId) {
    throw coded("COLLABORATION_CONTEXT_MISMATCH",
      `Runtime parent TaskSession ${claimedWorkerSessionId} does not match authenticated Session ${logical?.logicalSessionId ?? session.id} bound TaskSession ${session.workerSessionId ?? "none"}. Refresh the Session route before retrying.`, 409);
  }
  if((options.mutation||options.validateContext)&&metadata?.providerBindingId&&metadata.providerBindingId!==logical?.activeBinding?.bindingId)throw coded('STALE_SESSION_ROUTE','The authenticated binding was superseded.',409);
  if ((options.mutation || options.validateContext) && session.sessionKind === "worker"
    && (!logical || !session.workerSessionId || logical.legacySessionId !== session.id
      || (session.workerSessionId !== logical.logicalSessionId
        && coordinationDelegation(store, logical.logicalSessionId)?.workerSessionId !== session.workerSessionId))) {
    throw coded("TASK_PARENT_OUTSIDE_SCOPE", "The delegated Session no longer owns this worker scope.", 403);
  }
  if (options.mutation && logical && logical.activeBinding?.state !== "active") {
    throw coded("STALE_SESSION_ROUTE", "The source Session route is superseded; recover the active Session before mutating collaboration state.", 409);
  }
  return { session, logical, logicalSessionId: logical?.logicalSessionId ?? session.logicalSessionId ?? session.id };
}

export function collaborationScope(store, collaborationCore, metadata, actorId, options = {}) {
  const scope = sessionScope(store, metadata, options);
  const bound = collaborationCore.getAgentForSession(scope.session.id);
  if (options.mutation === false && !options.validateContext && actorId == null) return { ...scope, agent: bound };
  if (!bound || bound.agentId !== actorId) throw coded("SOURCE_SESSION_ACTOR_MISMATCH", "Authenticated Agent does not own the source Session.");
  return { ...scope, agent: bound };
}

export function assertCollaborationCreationSource(store, scope) {
  if (!scope.logical || scope.logical.archived || scope.session.archived || scope.session.deletedAt
    || scope.logical.activeBinding?.state !== "active") throw coded("STALE_SESSION_ROUTE", "An active authenticated Session is required for Task creation.", 409);
  if (!["projectChat", "worker"].includes(scope.session.sessionKind)) throw coded("COLLABORATION_CREATE_FORBIDDEN", "A bound Project Chat or Worker Session is required.", 403);
  if (scope.session.sessionKind === "worker" && store.getWorkerSession(scope.session.workerSessionId)?.project_id !== scope.session.projectId) {
    throw coded("COLLABORATION_CONTEXT_MISMATCH", "TaskSession does not belong to the authenticated Project.", 409);
  }
}

export function coordinationScope(store, metadata) {
  const scope = sessionScope(store, metadata, { mutation: true });
  assertCollaborationCreationSource(store, scope);
  const parent = store.getWorkerSession(scope.session.workerSessionId);
  if (scope.session.sessionKind !== "worker" || !parent || parent.archived
    || parent.deletion_status || parent.lifecycle_state === "done") throw coded("TASK_PARENT_UNAVAILABLE", "An active root TaskSession is required.", 403);
  const binding = scope.logical.activeBinding;
  if (!metadata.providerBindingId || metadata.providerBindingId !== binding.bindingId
    || scope.logical.activeThreadId !== binding.providerThreadId) {
    throw coded("STALE_SESSION_ROUTE", "Refresh the Session route.", 409);
  }
  if (parent.id === scope.logicalSessionId && parent.legacy_session_id !== scope.session.id) {
    throw coded("TASK_PARENT_OUTSIDE_SCOPE", "The Session is no longer authorized for this parent Task.", 403);
  }
  return { ...scope, parent };
}

function required(value, field) {
  const result = typeof value === "string" ? value.trim() : "";
  if (!result) throw coded("INVALID_INPUT", `${field} is required.`);
  return result;
}
function optional(value) { const result = typeof value === "string" ? value.trim() : ""; return result || null; }
function coded(code, message, statusCode = 400) { return Object.assign(new Error(message), { code, statusCode }); }
