import { isUserConversation } from "./conversationMessage.mjs";

export function taskLifecycleDispatchBlocker(store, reference, operation) {
  const logical = reference.logicalSession ?? (reference.logicalSessionId ? store.getLogicalSession?.(reference.logicalSessionId) : null)
    ?? store.getLogicalSessionByLegacySessionId?.(reference.sessionId);
  if (logical?.deleting) return {reason:"TASK_DELETION_IN_PROGRESS", worktreeId:logical.activeWorkspaceId ?? null,
    message:"会话正在删除，无法启动新的执行。"};
  if (isUserConversation(operation)) return null;
  if (logical?.lifecycleState != null) {
    return logical.lifecycleState === 'canceled' || logical.deletedAt
      ? { reason: 'SESSION_UNAVAILABLE', worktreeId: logical.activeWorkspaceId ?? null,
          message: '会话已取消或删除，暂不启动新的执行。' }
      : null;
  }
  const workerSessionId = logical?.workerSessionId ?? store.getSession?.(logical?.legacySessionId ?? reference.sessionId)?.workerSessionId;
  if(workerSessionId && store.records?.taskLifecycleDispatchBlocker.pendingChildDelivery(workerSessionId)) {
    return {reason:"CHILD_DELIVERY_IN_PROGRESS",worktreeId:logical?.activeWorkspaceId ?? null,message:"子任务已验收，正在自动交付和清理。"};
  }
  if (workerSessionId && ["deleting", "delete_failed"].includes(store.getWorkerSession?.(workerSessionId)?.deletion_status)) return {
    reason: "TASK_DELETION_IN_PROGRESS", worktreeId: logical?.activeWorkspaceId ?? null,
    message: "任务正在删除或等待删除恢复，暂不启动新的执行。"
  };
  return null;
}
