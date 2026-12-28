import { createHash } from "node:crypto";

// The store can rebind its own evidence to the exact checkout inspected by
// the host, without querying Git inside the deletion transaction.
export function completedCleanupStamp(item, tree) {
  if (!tree?.headOid || !tree.branchName) return null;
  return createHash("sha256").update(JSON.stringify([item.stamp,tree.headOid,tree.branchName])).digest("hex");
}

export function isTaskDeletionUser(actor) {
  return actor?.type === "user" && (actor.id === "user:local-macos" ||
    /^user:paired-device:[A-Za-z0-9_:-]{1,128}$/.test(String(actor.id ?? "")));
}

// Only a single-row operation can own additional, internal projections.
export function cleanupPrimarySessionId(input) {
  const ids = input.target.sessionIds;
  if (ids.length === 1) return ids[0];
  return input.cleanupIntent === "single" && ids.includes(input.expected.sessionId) ? input.expected.sessionId : null;
}

// A durable removalStarted checkpoint precedes Git removal. After it exists
// the original pass must be reconciled against its own effect receipts.
export function canInspectInterruptedDeletion(operation) {
  const { actor, target, deleteWorktree, resumeCleanup } = operation.input ?? {};
  return operation.state === "running" && (operation.stage === "cleanup"
      || operation.stage === "receipt_missing" && operation.errorCode === "TASK_DELETE_RECEIPT_MISSING")
    && isTaskDeletionUser(actor) && deleteWorktree === true
    && !resumeCleanup && !operation.result?.cleanup && target?.version === 1
    && target.workerSessionId === operation.workerSessionId && !!target.worktreeId && !!target.repositoryId
    && !!target.path && !!target.branchName && !!target.headOid && Array.isArray(target.sessionIds) && target.sessionIds.length > 0;
}

const lists = ["sessionIds","childIds","jobIds","artifactIds"];
const fields = new Set(["workerSessionId","projectId","worktreeId","branchName","headOid","directory", ...lists]);
export function validDeletionSelection(value) {
  const id = v => typeof v === "string" && v.length > 0 && v.length <= 1024;
  return value && id(value.workerSessionId) && id(value.projectId)
    && lists.every(key => Array.isArray(value[key]) && value[key].every(id))
    && Object.keys(value).every(k => fields.has(k) && (lists.includes(k) || value[k] == null || id(value[k])));
}
