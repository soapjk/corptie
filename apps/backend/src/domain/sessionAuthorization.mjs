// Callers resolve Session identity from the host binding before evaluating access.
export function taskLineage(store, task, projectId) {
  const ancestors = new Set();
  while (task && task.project_id === projectId && !ancestors.has(task.id)) {
    ancestors.add(task.id);
    if (!task.parent_logical_session_id) return {rootId:task.id, ancestors};
    task = store.getWorkerSession(task.parent_logical_session_id);
  }
  return null;
}

export function isDescendant(store, parent, target) {
  if (!parent?.id || !target?.id || target.id === parent.id) return false;
  return taskLineage(store, target, parent.project_id)?.ancestors.has(parent.id) === true;
}

export const childCreationForbidden = task => Boolean(task?.parent_logical_session_id);

export function decideAccess(scope, action, target, store) {
  if (!scope?.session?.id) return "SESSION_AUTHENTICATION_REQUIRED";
  switch (action) {
    case "read": return null;
    case "create_child": return childCreationForbidden(scope.parent) ? "CHILD_TASK_MANAGEMENT_FORBIDDEN" : null;
    case "manage_descendant": return isDescendant(store, scope.parent, target) ? null : "TASK_PARENT_OUTSIDE_SCOPE";
    case "write_channel":
      return [target.sessionAId,target.sessionBId].includes(scope.session.id) ? null : "CHANNEL_PARTICIPANT_REQUIRED";
    case "share_artifact": return canShareWithTask(scope, target, store) ? null : "TASK_OUTSIDE_SCOPE";
    case "relate_tasks":
      if (!target.every(task => task.project_id === scope.session.projectId)) return "TASK_OUTSIDE_SCOPE";
      if (scope.session.sessionKind === "worker" && !target.some(task => task.id === scope.session.workerSessionId)) return "WORKER_RELATION_REQUIRED";
      return null;
    default: throw new TypeError("Unsupported Session action: " + action);
  }
}

export function requireAccess(scope, action, target, store) {
  const code = decideAccess(scope, action, target, store);
  if (code) throw Object.assign(new Error(code), {code,statusCode:403});
}

function canShareWithTask(scope, item, store) {
  if (!scope.session.projectId || item.project_id !== scope.session.projectId) return false;
  if (scope.session.sessionKind === "projectChat") return true;
  if (scope.session.sessionKind !== "worker") return false;
  if (item.id === scope.session.workerSessionId) return true;
  const bound = store.getWorkerSession(scope.session.workerSessionId);
  if (item.parent_logical_session_id === bound?.id || bound?.parent_logical_session_id === item.id) return true;
  if (item.created_by_session_id === scope.logicalSessionId) return true;
  return store.listWorkerSessionDependencies(item.id).some((edge) => edge.target_worker_session_id === scope.session.workerSessionId)
    || store.listWorkerSessionDependents(item.id).some((edge) => edge.worker_session_id === scope.session.workerSessionId);
}

export function canManageArtifact(context, artifact, store, assertActiveWorkerBinding) {
    if (context.kind === "child_delivery") return artifact.projectId === context.projectId && context.artifactIds.includes(artifact.artifactId)
      && artifact.scope === "session" && !!context.childWorkerSessionId && !!artifact.boundSessionId
      && store.getWorkerSession(context.childWorkerSessionId)?.legacy_session_id === artifact.boundSessionId;
    if (context.kind === "assistantChat") return artifact.scope === "session" && !!context.sessionId && artifact.boundSessionId === context.sessionId;
    if (artifact.projectId !== context.projectId) return false;
    if (context.kind === "parent_task_deletion") return context.artifactIds.includes(artifact.artifactId);
    if (["local_user", "platform_admin"].includes(context.kind)) return true;
    if (context.kind === "projectChat") return artifact.scope === "project";
    if (context.kind !== "worker") return false;
    assertActiveWorkerBinding(context);
    return artifact.scope === "project"
      || (artifact.scope === "session" && !!context.sessionId && artifact.boundSessionId === context.sessionId);
}

export function canReadArtifact(context, artifact, store) {
    if (context.kind === "child_delivery") return canManageArtifact(context, artifact, store) ||
      (artifact.projectId === context.projectId && artifact.status === "active" && context.readOnlyOutputIds.includes(artifact.artifactId));
    if (artifact.status === "revoked" || context.projectId !== artifact.projectId) return false;
    if (["local_user", "platform_admin"].includes(context.kind)) return true;
    if (!["assistantChat", "projectChat", "worker"].includes(context.kind)) return false;
    const session = context.productSessionId ?? context.sessionId;
    if (!session) return false;
    if (context.kind === "projectChat" && context.projectId) return true;
    if (artifact.scope === "session") return !!artifact.boundSessionId
      && [session, context.delegatedOwner].includes(artifact.boundSessionId);
    return !!context.projectId && artifact.scope === "project";
}
