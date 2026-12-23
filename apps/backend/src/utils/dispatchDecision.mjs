const messages = {
  AUTOMATION_RUN_TIMEOUT:"自动任务已超时，未发送。",
  MAILBOX_AUTOMATION_AUTHORIZATION_REVOKED:"自动任务已失效，未发送。",
  AUTHORIZATION_REVOKED:"发送授权已撤销，未发送。",
  VERIFICATION_BUDGET_EXHAUSTED:"执行已暂停：验证预算已用尽。不会自动继续，请增加预算后选择继续。",
  VERIFICATION_STOPPED_BY_USER:"用户已停止本条指令，不会自动继续。",
  CHILD_PAUSED_BY_USER:"用户已暂停子任务的自动推进，可直接操作子会话。发送「恢复自动推进」后继续自动处理。",
  VERIFICATION_OUTCOME_UNKNOWN:"原验证结果待核对，不会自动重新执行。",
  MAILBOX_MESSAGE_NOT_FOUND:"邮箱消息记录不存在，无法派发。",
  MAILBOX_MESSAGE_IGNORED:"消息已被忽略。",
  MAILBOX_MESSAGE_ADOPTED:"消息已由其他执行回合接管。",
  RECIPIENT_SESSION_ARCHIVED:"接收会话已归档，恢复会话后可继续。",
  RECIPIENT_SESSION_NOT_FOUND:"接收会话不存在。",
  RECIPIENT_SESSION_DELETED:"接收会话已删除。",
  RECIPIENT_SESSION_ARCHIVED:"接收会话已归档。",
  MAILBOX_ROUTE_UNAVAILABLE:"接收会话没有有效的活动绑定。",
  MAILBOX_PAUSED:"接收会话的邮箱已暂停自动处理。",
  MAILBOX_PASSIVE_MESSAGE:"通知或回执默认不单独启动执行。",
  SESSION_ROLE_UNBOUND:"接收会话没有绑定可用的 BOT。",
  SESSION_BUSY:"接收会话正在执行其他指令，当前消息等待执行结束。",
  SESSION_STATE_UNAVAILABLE:"无法确认接收会话的旧执行是否已经结束。",
  SESSION_RECOVERING:"正在核对或恢复接收会话的旧执行。",
  WORKSPACE_TRANSITION_IN_PROGRESS:"接收会话正在切换工作区或恢复绑定。",
  CHANNEL_BATCH_WAIT:"正在等待同一通道的消息合批。",
  OPERATION_CLAIM_UNAVAILABLE:"消息已被其他处理路径领取或取消。"
};
export const dispatchReady = () => ({allowed:true,kind:"ready",code:null,message:null});
export function dispatchBlocked(code,kind="waiting",message=null) {
  return {allowed:false,kind,code,message:message ?? messages[code] ?? code};
}

export function sessionBusyBeforeDispatch(message) {
  return Object.assign(new Error(message), { code: "SESSION_BUSY", dispatchState: "not_sent" });
}

// The legacy running column owns the Session slot. Only a bound Turn
// establishes execution. A dispatch intent alone does not prove acceptance.
export function dispatchPhase(source, turnId, evidence) {
  // Older unknown outcomes can carry a tentative Turn ID. Do not probe
  // or replay those operations until a matching receipt or terminal arrives.
  if (pendingReceipt(evidence?.restartRecovery?.state)) return "uncertain";
  if (turnId) return "running";
  if (source?.runtimeDispatchAttempted || source?.mailboxDispatchAttempted || source?.batchId
      || source?.liveDispatchReserved) return "dispatching";
  return "claimed";
}

export function awaitingDispatchReceipt(task) {
  return pendingReceipt(task?.executionEvidence?.restartRecovery?.state);
}

function pendingReceipt(state) {
  return state === 'awaiting_provider_receipt' || state === 'outcome_unknown'; // Legacy persisted operations.
}
