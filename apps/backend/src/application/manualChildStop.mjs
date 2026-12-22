export const MANUAL_CHILD_STOP = "CHILD_PAUSED_BY_USER";
export const MANUAL_CHILD_STOP_MESSAGE = "用户已暂停子任务的自动推进。可直接操作子会话；发送「恢复自动推进」后继续自动处理。";
const directUserSources = new Set(["desktop", "remote-client", "user", "local_user", "legacy-task-api"]);

export function isDirectUserOperation(operation) {
  return operation.kind === "user" && directUserSources.has(operation.source?.type);
}

export function recordManualChildStop(store, sessionId, turnId, source) {
  if (!directUserSources.has(source?.type)) return;
  const child = store.records.manualChildStop.parentForSession(sessionId);
  if (!child?.parent_logical_session_id || child.legacy_session_id !== sessionId) return;
  const running = store.getRunningAgentTaskForSession(sessionId);
  const operation = store.getAgentTaskForTurn(sessionId, turnId)
    ?? (running && (!turnId || !running.targetTurnId || running.targetTurnId === turnId) ? running : null);
  if (!operation) return;
  const evidence = { ...operation.executionEvidence,
    manualChildStop: { actor: "user", turnId: turnId ?? operation.targetTurnId ?? null, occurredAt: new Date().toISOString() } };
  store.records.manualChildStop.saveExecutionEvidence(JSON.stringify(evidence), operation.operationId);
  store.scheduleSave();
  return true;
}

export function manualChildHold(store, workerSessionId) {
  if (!workerSessionId) return null;
  // Read operations through the relevant Sessions' indexes, including past bindings.
  return store.records.manualChildStop.childHold(workerSessionId) ?? null;
}

export function assertChildAutomationAllowed(store, workerSessionId) {
  if (manualChildHold(store, workerSessionId)) {
    throw Object.assign(new Error(MANUAL_CHILD_STOP_MESSAGE), { code: MANUAL_CHILD_STOP, statusCode: 409 });
  }
}
