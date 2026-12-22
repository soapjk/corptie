import { dispatchBlocked } from "../utils/dispatchDecision.mjs";

// The run may be older than the schedule's latest summary. Use the exact
// operation association for both final mailbox validation and restart repair.
export function scheduledRunRejection(run, operationId, source) {
  if (!run) return null;
  if (run.agentOperationId !== operationId || run.automationId !== source?.automationId
      || run.runId !== source?.scheduledRunId)
    return dispatchBlocked("MAILBOX_AUTOMATION_AUTHORIZATION_REVOKED", "rejected");
  if (run.targetTurnId) return null;
  // The scheduler may not have published the timeout yet.
  if (run.status === "failed" && run.errorCode === "AUTOMATION_RUN_TIMEOUT"
      || run.deadlineAt && ["claimed", "queued"].includes(run.status) && Date.parse(run.deadlineAt) <= Date.now())
    return dispatchBlocked("AUTOMATION_RUN_TIMEOUT", "rejected");
  if (["cancelled", "failed", "skipped", "missed"].includes(run.status))
    return dispatchBlocked("MAILBOX_AUTOMATION_AUTHORIZATION_REVOKED", "rejected");
  return null;
}

export function commitScheduledWorkEvent(store, type, operation, environment, actorId, timestamp) {
    const run = operation?.operationId
      ? store.getScheduledSessionRunForAgentTask(operation.operationId)
      : null;
    if (!run || (operation.source?.automationId && run.automationId !== operation.source.automationId)
      || (operation.source?.scheduledRunId && run.runId !== operation.source.scheduledRunId)) return null;
    if (["completed", "failed", "cancelled", "skipped", "missed"].includes(run.status)) return run;
    const task = store.getScheduledSessionTask(run.automationId);
    if (!task || task.environment !== environment) return null;
    let status;
    let eventType;
    if (type === "AgentWorkStarted") {
      status = "running";
      eventType = "ScheduledSessionRunStarted";
    } else if (type === "AgentWorkCompleted") {
      status = operation.status === "cancelled" ? "cancelled" : "completed";
      eventType = status === "cancelled" ? "ScheduledSessionRunCancelled" : "ScheduledSessionRunCompleted";
    } else if (type === "AgentWorkFailed") {
      status = "failed";
      eventType = "ScheduledSessionRunFailed";
    } else return null;
    const updatedRun = store.updateScheduledSessionRun(run.runId, {
      status,
      targetTurnId: operation.targetTurnId ?? run.targetTurnId,
      errorCode: status === "failed" ? "AGENT_WORK_FAILED" : null,
      errorMessage: status === "failed" ? operation.lastError : null,
      startedAt: status === "running" ? timestamp : run.startedAt,
      completedAt: ["completed", "failed", "cancelled"].includes(status) ? timestamp : run.completedAt
    });
    store.updateScheduledSessionTask(task.automationId, {
      lastRunId: run.runId,
      lastRunStatus: status,
      lastErrorCode: updatedRun.errorCode,
      lastErrorMessage: updatedRun.errorMessage,
      lastRunAt: timestamp
    });
    const event = store.recordScheduledSessionEvent({automationId: task.automationId, runId: run.runId, type:eventType,
      actorType:"system", actorId, payload:{operation}, environment, createdAt:timestamp});
    return {run:updatedRun, notification:{type:eventType, payload:{task,run:updatedRun,event,operation}}};
}

export function readScheduledRunGroups(store, ids) {
  return [...store.listScheduledSessionRunsForTasks(ids)];
}

export function commitScheduledDispatch(store, automationId, runId, dispatch, taskChanges) {
  const run = store.getScheduledSessionRun(runId);
  const task = store.getScheduledSessionTask(automationId);
  if (!run || !task || run.automationId !== automationId) throw new Error("Scheduled dispatch target changed");
  const advanced = ["running", "completed", "failed", "cancelled"].includes(run.status);
  const updatedRun = store.updateScheduledSessionRun(runId, advanced ? { ...dispatch, status:run.status,
    completedAt:run.completedAt, errorCode:run.errorCode, errorMessage:run.errorMessage } : dispatch);
  const terminal = ["cancelled", "expired"].includes(task.status);
  const updatedTask = store.updateScheduledSessionTask(automationId, { ...taskChanges,
    ...(terminal ? {status:task.status, nextRunAt:null} : {}),
    lastRunStatus:updatedRun.status, lastErrorCode:updatedRun.errorCode, lastErrorMessage:updatedRun.errorMessage });
  return {updatedRun, updatedTask};
}
