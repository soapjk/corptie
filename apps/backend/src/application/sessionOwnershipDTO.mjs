// Explicit product boundary: never spread a repository/Provider binding row.
export function sessionOwnershipDTO(row) {
  if (!row) return null;
  return {
    id: row.id, taskId: row.taskId ?? null, resourceKind: row.resourceKind, logicalSessionId: row.logicalSessionId,
    projectId: row.projectId, title: row.title, lifecycleState: row.lifecycleState,
    parentTaskId: row.parentTaskId ?? null, parentLogicalSessionId: row.parentLogicalSessionId, sessionKind: row.sessionKind,
    routingVersion: row.routingVersion, resourceVersion: row.resourceVersion,
    priority: row.priority, mainAgentId: row.mainAgentId,
    autoTitleEnabled: Boolean(row.autoTitleEnabled), coordinationEnabled: Boolean(row.coordinationEnabled),
    archived: Boolean(row.archived), deletedAt: row.deletedAt ?? null,
    updatedAt: row.updatedAt, executionStatus: row.executionStatus
  };
}
