export function isTaskDeletionUser(actor) {
  return actor?.type === "user" && (actor.id === "user:local-macos" ||
    /^user:paired-device:[A-Za-z0-9_:-]{1,128}$/.test(String(actor.id ?? "")));
}

// A durable removalStarted checkpoint precedes Git removal. After it exists
// the original pass must be reconciled against its own effect receipts.
export function canInspectInterruptedDeletion(operation) {
  const { actor, target, deleteWorktree, resumeCleanup, deleteAssociatedWorkerSessions } = operation.input ?? {};
  return operation.state === "running" && (operation.stage === "cleanup"
      || operation.stage === "outcome_unknown" && operation.errorCode === "TASK_DELETE_RECEIPT_MISSING")
    && isTaskDeletionUser(actor) && deleteWorktree === true && !deleteAssociatedWorkerSessions
    && !resumeCleanup && !operation.result?.cleanup && target?.version === 1
    && target.workerSessionId === operation.workerSessionId && !!target.worktreeId && !!target.repositoryId
    && !!target.path && !!target.branchName && !!target.headOid && Array.isArray(target.sessionIds) && target.sessionIds.length > 0;
}
