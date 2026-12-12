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
    createdAt: row.createdAt, updatedAt: row.updatedAt, executionStatus: row.executionStatus,
    revision: row.revision, currentSessionId: row.currentSessionId ?? null
  };
}

// The Session envelope is public. In particular external/rawStatus can
// contain a native thread ID and permission policy.
export function launchSessionDTO(session,logicalSessionId) {
  const fields=['id','title','agent','agentId','sessionKind','projectId','taskId','status','progress',
    'summary','updatedAt','createdAt','accent','archived','pinned','sessionPurpose','executionStatus',
    'deliveryStatus','routingVersion','parentLogicalSessionId','lifecycleState','sortOrder','lastMessageAt'];
  return {...Object.fromEntries(fields.filter(key=>Object.hasOwn(session,key)).map(key=>[key,session[key]])),logicalSessionId};
}

export function launchReceiptDTO(receipt) {
  if (!receipt) return receipt;
  // Git startup receipts use a strict versioned hash contract. providerBindingId
  // is a Corptie binding key. Sandbox native resource IDs remain server-only.
  const fields=['schemaVersion','status','startupOperationId','projectId','taskId','logicalSessionId',
    'repositoryId','worktreeId','canonicalWorktreePath','headIdentity','providerBindingId','bindingGeneration',
    'sourceCommitOid','sourceTreeOid','baseRef','repositoryInventoryVersion','workspaceResourceVersion',
    'resourceVersion','providerContextHash','toolContractHash','instructionSourcesHash','phaseTimestamps',
    'compensation','error','receiptHash','executionSpaceId','executionStrategy','workspaceId','baseWorkspaceRevision',
    'initialTurnState','readyAt'];
  return Object.fromEntries(fields.filter(key=>Object.hasOwn(receipt,key)).map(key=>[key,receipt[key]]));
}
