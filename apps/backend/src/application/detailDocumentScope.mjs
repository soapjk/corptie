import { coordinationProgressFor } from "./coordinationProgressService.mjs";
import { isWorkerMemorySource } from "./memorySourceSession.mjs";
import { deviceError } from "./clientDeviceAuthority.mjs";

export function inspectorMemoryOwned(scope, row) {
  const workerSessionId = scope.session.workerSessionId;
  return row && (scope.session.sessionKind === "worker"
    ? !!workerSessionId && row.owner_type === "workerSession" && row.owner_id === workerSessionId && row.worker_session_id === workerSessionId
    : !!scope.projectId && row.owner_type === "project" && row.owner_id === scope.projectId);
}

export function inspectorArtifactOwned(scope, row) {
  return row && row.status !== "revoked" && row.projectId === scope.projectId
    && (row.scope === "project" && ["project_private", "repository_tracked"].includes(row.visibility)
      || row.scope === "session" && row.visibility === "session_private" && !!scope.sessionId && row.boundSessionId === scope.sessionId);
}

export function detailWorkerSession(store, session, logicalSessionId) {
  if (!session?.id || session.archived || session.deletedAt) throw deviceError("SESSION_NOT_FOUND", 404);
  // Delegated tool access does not grant edit rights to the owner's inspector.
  if (session.sessionPurpose === "coordinationShadow" || session.shadowOwnerSessionId)
    throw deviceError("DETAIL_SCOPE_FORBIDDEN", 403);
  if (session.sessionKind !== "worker" && !session.workerSessionId) return null;
  const worker = session.workerSessionId && store.getWorkerSession(session.workerSessionId);
  if (!worker || !isWorkerMemorySource(worker, session) || worker.archived || worker.id !== logicalSessionId)
    throw deviceError("DETAIL_SCOPE_CHANGED", 403);
  return worker;
}

export function readDetailSessionProjection(store, id) {
  const logical = store.getLogicalSession(id) ?? store.getLogicalSessionByLegacySessionId?.(id);
  // A reservation may share its ID with an unrelated historical projection.
  if (logical && (!logical.legacySessionId || logical.archived || logical.deletedAt)) throw deviceError("SESSION_NOT_FOUND", 404);
  const session = store.getSession(logical?.legacySessionId ?? id);
  if (!session?.id || session.archived || session.deletedAt) throw deviceError("SESSION_NOT_FOUND", 404);
  if (logical && (logical.legacySessionId !== session.id || (logical.projectId ?? null) !== (session.projectId ?? null)
      || logical.sessionKind !== session.sessionKind || session.logicalSessionId && logical.logicalSessionId !== session.logicalSessionId))
    throw deviceError("DETAIL_SCOPE_CHANGED", 403);
  const logicalSessionId = logical?.logicalSessionId ?? session.logicalSessionId ?? session.workerSessionId ?? session.id;
  return { session, logical, logicalSessionId };
}

export function readDetailDocumentScope(store, id, coordinationState, bindingOnly = false) {
  const { session, logical, logicalSessionId } = readDetailSessionProjection(store, id);
  const rawWorkerSession = detailWorkerSession(store, session, logicalSessionId);
  if (bindingOnly) {
    const projectId = rawWorkerSession?.project_id ?? session.projectId;
    return { session, logicalSessionId, routingVersion: logical?.routingVersion ?? null,
      bindingId: logical?.activeBinding?.bindingId ?? null, task: rawWorkerSession, project: projectId ? { id: projectId } : null };
  }
  const task = rawWorkerSession ? { ...rawWorkerSession,
    coordinationProgress: store.storageOpen && store.records?.coordinationProgress ? coordinationProgressFor(store).latest(rawWorkerSession.id) : null,
    coordinationExecution: coordinationState?.(session.id, logicalSessionId) ?? null,
    coordinationDispatches: store.listWorkerSessionCoordinationDispatches?.(rawWorkerSession.id) ?? [] } : null;
  const projectId = task?.project_id ?? session.projectId;
  const taskHierarchy = task ? store.hierarchySummaries?.([task.id]).get(task.id) ?? null : null;
  const parent = task?.parent_logical_session_id ? store.getWorkerSession(task.parent_logical_session_id) : null;
  const parentSessionId = parent && !parent.archived && !parent.deleted_at && !parent.deletion_status && parent.project_id === projectId
    && parent.legacy_session_id ? parent.id : null;
  return { session, logicalSessionId, routingVersion: logical?.routingVersion ?? null, bindingId: logical?.activeBinding?.bindingId ?? null, providerId: logical?.activeBinding?.providerId ?? session.external?.provider ?? null, task, taskHierarchy, parentSessionId, project: projectId ? store.getProject(projectId) : null };
}
