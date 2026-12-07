import { coordinationProgressFor } from "./coordinationProgressService.mjs";
import { deviceError } from "./clientDeviceAuthority.mjs";

export function readDetailDocumentScope(store, id, coordinationState, bindingOnly = false) {
  const logical = store.getLogicalSession(id) ?? store.getLogicalSessionByLegacySessionId?.(id);
  const session = store.getSession(logical?.legacySessionId ?? id);
  if (!session || session.archived || logical?.archived) throw deviceError("SESSION_NOT_FOUND", 404);
  const logicalSessionId = logical?.logicalSessionId ?? store.getLogicalSessionByLegacySessionId?.(session.id)?.logicalSessionId ?? session.id;
  const rawTask = session.taskId ? store.getTask(session.taskId) : null;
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
  const parent = task?.parent_task_id ? store.getTask(task.parent_task_id) : null;
  const parentSession = parent && parent.project_id === projectId && parent.current_session_id ? store.getSession(parent.current_session_id) : null;
  const parentSessionId = parentSession && !parentSession.archived
    ? store.getLogicalSessionByLegacySessionId?.(parentSession.id)?.logicalSessionId ?? parentSession.id : null;
  return { session, logicalSessionId, routingVersion: logical?.routingVersion ?? null, bindingId: logical?.activeBinding?.bindingId ?? null, providerId: logical?.activeBinding?.providerId ?? session.external?.provider ?? null, task, taskHierarchy, parentSessionId, project: projectId ? store.getProject(projectId) : null };
}
