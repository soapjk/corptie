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
  if (session.sessionKind !== "worker" && !session.workerSessionId) return null;
  const worker = session.workerSessionId && store.getWorkerSession(session.workerSessionId);
  if (!worker || !isWorkerMemorySource(worker, session) || worker.archived || worker.id !== logicalSessionId)
    throw deviceError("DETAIL_SCOPE_CHANGED", 403);
  return worker;
}

export function readDetailDocumentScope(store, id, coordinationState, bindingOnly = false) {
  const logical = store.getLogicalSession(id) ?? store.getLogicalSessionByLegacySessionId?.(id);
  // A reservation can share its text ID with another historical projection.
  if (logical && (!logical.legacySessionId || logical.archived || logical.deletedAt))
    throw deviceError("SESSION_NOT_FOUND", 404);
  const session = store.getSession(logical ? logical.legacySessionId : id);
  const logicalSessionId = logical?.logicalSessionId ?? session?.workerSessionId ?? session?.id;
  const rawTask = detailWorkerSession(store, session, logicalSessionId);
  if (logical && (logical.sessionKind !== session.sessionKind || (logical.projectId ?? null) !== (session.projectId ?? null)))
    throw deviceError("DETAIL_SCOPE_CHANGED", 403);
  if (bindingOnly) {
    const projectId = rawTask?.project_id ?? session.projectId;
    return { session, logicalSessionId, routingVersion: logical?.routingVersion ?? null,
      bindingId: logical?.activeBinding?.bindingId ?? null, task: rawTask, project: projectId ? { id: projectId } : null };
  }
  const task = rawTask ? { ...rawTask,
    coordinationProgress: store.storageOpen && store.records?.coordinationProgress ? coordinationProgressFor(store).latest(rawTask.id) : null,
    coordinationExecution: coordinationState?.(session.id, logicalSessionId) ?? null,
    coordinationDispatches: store.listTaskCoordinationDispatches?.(rawTask.id) ?? [] } : null;
  const projectId = task?.project_id ?? session.projectId;
  const taskHierarchy = task ? store.hierarchySummaries?.([task.id]).get(task.id) ?? null : null;
  const parent = task?.parent_logical_session_id ? store.getWorkerSession(task.parent_logical_session_id) : null;
  const parentSession = parent && parent.project_id === projectId && parent.legacy_session_id ? store.getSession(parent.legacy_session_id) : null;
  const parentSessionId = parentSession && !parentSession.archived
    ? store.getLogicalSessionByLegacySessionId?.(parentSession.id)?.logicalSessionId ?? parentSession.id : null;
  return { session, logicalSessionId, routingVersion: logical?.routingVersion ?? null, bindingId: logical?.activeBinding?.bindingId ?? null, providerId: logical?.activeBinding?.providerId ?? session.external?.provider ?? null, task, taskHierarchy, parentSessionId, project: projectId ? store.getProject(projectId) : null };
}
