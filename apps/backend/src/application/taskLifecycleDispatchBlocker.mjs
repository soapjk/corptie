import { isUserConversation } from "./conversationMessage.mjs";

export function taskLifecycleDispatchBlocker(store, reference, operation) {
  if (isUserConversation(operation)) return null;
  const logical = reference.logicalSession ?? (reference.logicalSessionId ? store.getLogicalSession?.(reference.logicalSessionId) : null)
    ?? store.getLogicalSessionByLegacySessionId?.(reference.sessionId);
  if (logical?.lifecycleState != null) {
    return logical.lifecycleState === 'canceled' || logical.deletedAt
      ? { reason: 'SESSION_UNAVAILABLE', worktreeId: logical.activeWorkspaceId ?? null,
          message: '会话已取消或删除，暂不启动新的执行。' }
      : null;
  }
  const taskId = logical?.taskId ?? store.getSession?.(logical?.legacySessionId ?? reference.sessionId)?.taskId;
  if(taskId && store.records?.taskLifecycleDispatchBlocker.pendingChildDelivery(taskId)) {
    return {reason:"CHILD_DELIVERY_IN_PROGRESS",worktreeId:logical?.activeWorkspaceId ?? null,message:"子任务已验收，正在自动交付和清理。"};
  }
  if (taskId && ["deleting", "delete_failed"].includes(store.getTask?.(taskId)?.deletion_status)) return {
    reason: "TASK_DELETION_IN_PROGRESS", worktreeId: logical?.activeWorkspaceId ?? null,
    message: "任务正在删除或等待删除恢复，暂不启动新的执行。"
  };
  return null;
}
