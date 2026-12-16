import { dispatchBlocked } from "../utils/dispatchDecision.mjs";

export function scheduledTimeoutBlock(store, taskId, source) {
  if (source?.type !== "scheduled_session_task" || !source.scheduledRunId) return null;
  const run = store.getScheduledSessionRun(source.scheduledRunId);
  if (run?.agentTaskId !== taskId || run.taskId !== source.scheduledTaskId || run.targetTurnId
      || run.status !== "failed" || run.errorCode !== "AUTOMATION_RUN_TIMEOUT") return null;
  return dispatchBlocked(run.errorCode, "rejected", "自动任务已超时，未发送。");
}

export function commitScheduledWorkEvent(store, type, operation, environment, actorId, timestamp) {
    const run = operation?.taskId
      ? store.getScheduledSessionRunForAgentTask(operation.taskId)
      : null;
    if (!run) return null;
    if (["completed", "failed", "cancelled", "skipped", "missed"].includes(run.status)) return run;
    const task = store.getScheduledSessionTask(run.taskId);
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
    store.updateScheduledSessionTask(task.taskId, {
      lastRunId: run.runId,
      lastRunStatus: status,
      lastErrorCode: updatedRun.errorCode,
      lastErrorMessage: updatedRun.errorMessage,
      lastRunAt: timestamp
    });
    const event = store.recordScheduledSessionEvent({taskId: task.taskId, runId: run.runId, type:eventType,
      actorType:"system", actorId, payload:{operation}, environment, createdAt:timestamp});
    return {run:updatedRun, notification:{type:eventType, payload:{task,run:updatedRun,event,operation}}};
}

export function readScheduledRunGroups(store, ids) {
  return [...store.listScheduledSessionRunsForTasks(ids)];
}

export function commitScheduledDispatch(store, taskId, runId, dispatch, taskChanges) {
  const run = store.getScheduledSessionRun(runId);
  const task = store.getScheduledSessionTask(taskId);
  if (!run || !task || run.taskId !== taskId) throw new Error("Scheduled dispatch target changed");
  const advanced = ["running", "completed", "failed", "cancelled"].includes(run.status);
  const updatedRun = store.updateScheduledSessionRun(runId, advanced ? { ...dispatch, status:run.status,
    completedAt:run.completedAt, errorCode:run.errorCode, errorMessage:run.errorMessage } : dispatch);
  const terminal = ["cancelled", "expired"].includes(task.status);
  const updatedTask = store.updateScheduledSessionTask(taskId, { ...taskChanges,
    ...(terminal ? {status:task.status, nextRunAt:null} : {}),
    lastRunStatus:updatedRun.status, lastErrorCode:updatedRun.errorCode, lastErrorMessage:updatedRun.errorMessage });
  return {updatedRun, updatedTask};
}
