import { coordinationProgressFor } from "./coordinationProgressService.mjs";
import { deviceError } from "./clientDeviceAuthority.mjs";

// Metadata, actions and inspector reads must address the same live projection.
// A shadow's delegation grants tool authority only, never owner edit rights.
export function detailWorkerSession(store, session, logicalSessionId) {
  if (!session || session.deletedAt || session.archived) throw deviceError("SESSION_NOT_FOUND", 404);
  if (session.sessionPurpose === "coordinationShadow") throw deviceError("DETAIL_SCOPE_FORBIDDEN", 403);
  if (session.sessionKind !== "worker" && !session.workerSessionId) return null;
  if (session.sessionKind !== "worker" || !session.workerSessionId || session.workerSessionId !== logicalSessionId)
    throw deviceError("DETAIL_SCOPE_CHANGED", 403);
  const worker = store.getWorkerSession(logicalSessionId);
  if (!worker || worker.deleted_at || worker.archived || worker.id !== logicalSessionId
      || worker.legacy_session_id !== session.id || worker.project_id !== session.projectId)
    throw deviceError("DETAIL_SCOPE_CHANGED", 403);
  return worker;
}

export function readDetailDocumentScope(store, id, coordinationState, bindingOnly = false) {
  const logical = store.getLogicalSession(id) ?? store.getLogicalSessionByLegacySessionId?.(id);
  if (logical && (!logical.legacySessionId || logical.archived || logical.deletedAt)) throw deviceError("SESSION_NOT_FOUND", 404);
  const session = store.getSession(logical?.legacySessionId ?? id);
  const logicalSessionId = logical?.logicalSessionId ?? session?.logicalSessionId ?? session?.id;
  const rawWorkerSession = detailWorkerSession(store, session, logicalSessionId);
  if (logical && (logical.projectId !== session.projectId || logical.sessionKind !== session.sessionKind))
    throw deviceError("DETAIL_SCOPE_CHANGED", 403);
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
  const parentSessionId = parent && !parent.archived && !parent.deleted_at && parent.project_id === projectId
    && parent.legacy_session_id ? parent.id : null;
  return { session, logicalSessionId, routingVersion: logical?.routingVersion ?? null, bindingId: logical?.activeBinding?.bindingId ?? null, providerId: logical?.activeBinding?.providerId ?? session.external?.provider ?? null, task, taskHierarchy, parentSessionId, project: projectId ? store.getProject(projectId) : null };
}
