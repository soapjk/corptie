import { redactInlineSecrets, redactSecretField } from "./providerRawMetadata.mjs";

// Stable product-owned report envelope, shared by its producer and read-only presenter.
export const CHILD_TASK_RESULT_NOTICE_PREFIX = "子任务执行结果通知。";

const AUTOMATION_EVENT_PREFIXES = ["ScheduledSession", "Automation"];
export const AUTOMATION_TIMELINE_EVENT_TYPES = new Set([
  "ScheduledSessionTaskCreated",
  "ScheduledSessionTaskExpired",
  "ScheduledSessionTaskDue",
  "ScheduledSessionRunQueued",
  "ScheduledSessionRunStarted",
  "ScheduledSessionRunCompleted",
  "ScheduledSessionRunFailed",
  "ScheduledSessionRunCancelled",
  "ScheduledSessionRunMissed"
]);

export function isAutomationSessionEvent(event) {
  const type = normalizedText(event?.type);
  return AUTOMATION_EVENT_PREFIXES.some((prefix) => type.startsWith(prefix));
}

export function isAutomationReceipt(item) {
  return item?.type === "automationEvent" && item.presentationRole === "automation"
    && item.sourceType === "automation" && item.automationReceipt?.schemaVersion === 1
    && typeof item.automationReceipt.revision === "string"
    && typeof item.automationReceipt.plan?.original === "string"
    && (item.automationEventType === "ScheduledSessionTaskCreated"
      ? !item.automationRunId && !item.automationReceipt.execution
      : typeof item.automationReceipt.execution?.status === "string" && typeof item.automationReceipt.execution.original === "string")
    && AUTOMATION_TIMELINE_EVENT_TYPES.has(item.automationEventType)
    && (item.automationRunId ? item.id === `automation-run:${item.automationRunId}`
      : item.id === `automation-event:${item.automationReceipt.revision}`);
}

export function automationTimelineItems(events = [], options = {}) {
  return events.filter((event) => AUTOMATION_TIMELINE_EVENT_TYPES.has(normalizedText(event?.type))).map((event) => {
    const referencedAutomationId = normalizedText(
      event.payload?.task?.automationId
        ?? event.payload?.task?.taskId
        ?? event.payload?.automationId
        ?? event.source?.taskId
    );
    const task = event.payload?.task
      ?? (referencedAutomationId && options.resolveAutomation?.(referencedAutomationId))
      ?? {};
    const suppliedRun = event.payload?.run ?? null;
    const run = (suppliedRun?.runId && options.resolveRun?.(suppliedRun.runId)) ?? suppliedRun;
    const automationId = normalizedText(task.automationId ?? task.taskId) ?? referencedAutomationId;
    if (!automationId) return null;
    const trigger = task.trigger ?? task.triggerSpec ?? {};
    const triggerType = normalizedText(trigger.type ?? task.scheduleType ?? run?.triggerKind);
    const eventType = normalizedText(event.type) ?? "AutomationEvent";
    const runId = normalizedText(run?.runId ?? event.payload?.runId ?? event.runId);
    const isRun = eventType !== "ScheduledSessionTaskCreated" && runId != null && run != null;
    // Observer failures can happen before a run is allocated. An expired
    // schedule can also have no run at all.
    const terminalNotice = (eventType === "ScheduledSessionTaskExpired" && task.status === "expired")
      || (eventType === "ScheduledSessionRunFailed" && !isRun && event.payload?.errorCode);
    // Unlinked legacy lifecycle events must not create duplicate run cards.
    if (!isRun && !terminalNotice && !["ScheduledSessionTaskCreated", "ScheduledSessionTaskDue", "ScheduledSessionRunQueued"].includes(eventType)) return null;
    const identity = isRun ? `automation-run:${runId}` : `automation-event:${event.eventId ?? event.sequence}`;
    const actions = task.actions;
    const requested = Array.isArray(actions) ? actions.find(action => action?.type === "queueSessionMessage")?.message : task.message;
    const message = safeText(typeof requested === "string" ? requested : requested?.text);
    const eventOccurredAt = automationEventOccurredAt(eventType, event, run);
    const receipt = !options.historical && (eventType === "ScheduledSessionTaskCreated" || isRun || terminalNotice)
      ? automationReceipt(event, task, isRun ? run : null, trigger, triggerType, requested, message)
      : null;
    return {
      id: identity,
      turnId: identity,
      turnStatus: "completed",
      type: "automationEvent",
      title: "Automation",
      text: isRun ? "" : message ?? "",
      status: isRun ? run.status : task.status ?? null,
      createdAt: isRun ? run.createdAt ?? run.scheduledFor ?? event.createdAt : event.createdAt ?? null,
      sourceType: "automation",
      presentationRole: "automation",
      presentationText: isRun ? "" : message ?? "",
      automationId,
      automationRunId: isRun ? runId : null,
      automationRunStatus: isRun ? run.status : null,
      automationRunError: isRun && run.status === "failed" ? "execution_failed" : null,
      automationName: safeText(normalizedText(task.name)) ?? message ?? null,
      automationTriggerType: triggerType,
      ...(receipt ? { automationReceipt: receipt } : {}),
      automationEventType: eventType,
      automationEventOccurredAt: isRun ? run.createdAt ?? run.scheduledFor ?? eventOccurredAt : eventOccurredAt,
      automationScheduleType: normalizedText(task.scheduleType ?? trigger.type),
      automationRunAt: normalizedText(task.runAt ?? trigger.at),
      automationNextRunAt: normalizedText(task.nextRunAt),
      automationIntervalSeconds: finitePositiveNumber(task.intervalSeconds ?? trigger.intervalSeconds),
      automationConditionCheckIntervalSeconds: finitePositiveNumber(
        task.conditionSpec?.checkIntervalSeconds ?? trigger.condition?.checkIntervalSeconds
      ),
      automationProcessPollIntervalSeconds: finitePositiveNumber(
        task.processSpec?.pollIntervalSeconds ?? trigger.process?.pollIntervalSeconds
      ),
      automationExpiresAt: normalizedText(task.expiresAt)
    };
  }).filter(Boolean);
}

function safeText(value) {
  return typeof value === "string" ? redactInlineSecrets(value) : null;
}

// Only expose the product's schedule and execution data. Never serialize an
// event envelope, provider binding, worker operation or authentication context.
function fields(source, keys) {
  return Object.fromEntries(keys.filter(key => source?.[key] === null
    || ["string", "boolean", "number"].includes(typeof source?.[key])).map(key => [key, source[key]]));
}

// The first queued message already has a dedicated field. Only project
// user-facing text for other actions, never their payloads.
function supplementalActions(actions, requested) {
  if (!Array.isArray(actions)) return [];
  return actions.flatMap(action => {
    switch (action?.type) {
      case "activateSession": return [{ type: action.type }];
      case "localNotification":
      case "notify":
        return [{ type: "localNotification", title: safeText(action.title), text: safeText(action.body) }];
      case "queueSessionMessage":
        if (action.message === requested) return [];
        return [{ type: action.type, text: safeText(typeof action.message === "string" ? action.message : action.message?.text) }];
      default: return [];
    }
  });
}

// Only classify a standalone literal file test. A command, path or script
// fragment must never become a display label, even in a historical receipt.
function conditionKind(script) {
  if (typeof script !== "string") return "custom";
  const match = /^test[ \t]+-f[ \t]+(?:"([\w./ -]+)"|'([\w./ -]+)'|([\w./-]+))$/.exec(script.trim());
  if (!match) return "custom";
  const path = match[1] ?? match[2] ?? match[3];
  if (/(?:^|\/)(?:verify|verification|validation)[\w.-]*\.done$/i.test(path)) return "verificationMarker";
  return /\.done$/i.test(path) ? "completionMarker" : "fileExists";
}

export function publicAutomationReceipt(receipt) {
  const { plan } = receipt;
  const needsCondition = plan.triggerType === "condition" && !plan.conditionKind;
  if (plan.supplementalActions && !needsCondition) return receipt;
  // Backfill only from the frozen plan, never from today's schedule.
  let original;
  try { original = JSON.parse(plan.original); }
  catch { return receipt; }
  return { ...receipt, plan: {
    ...plan,
    supplementalActions: plan.supplementalActions ?? supplementalActions(original?.actions),
    ...(needsCondition ? { conditionKind: conditionKind(original?.trigger?.condition?.script) } : {})
  } };
}

function automationReceipt(event, task, run, trigger, triggerType, requested, message) {
  const policy = task.policy ?? task.policySpec;
  const processSpec = trigger.process ?? task.processSpec;
  const condition = trigger.condition ?? task.conditionSpec;
  const plan = {
    ...fields(task, ["createdAt", "timezone", "maxRetries", "timeoutSeconds"]),
    runAt: task.runAt ?? trigger.at ?? trigger.startAt,
    intervalSeconds: task.intervalSeconds ?? trigger.intervalSeconds,
    triggerType, expiresAt: task.expiresAt ?? null, misfire: policy?.misfire ?? task.missedPolicy,
    ...(triggerType === "condition" ? { conditionKind: conditionKind(condition?.script) } : {}),
    message, supplementalActions: supplementalActions(task.actions, requested)
  };
  const original = {
    ...fields(task, ["automationId", "name", "createdAt", "status", "scheduleType", "runAt", "nextRunAt", "timezone", "intervalSeconds",
      "maxRetries", "timeoutSeconds", "maxConcurrentRuns", "backpressureLimit", "missedPolicy"]),
    expiresAt: plan.expiresAt,
    trigger: {
      ...fields(trigger, ["type", "at", "startAt", "delaySeconds", "intervalSeconds"]),
      ...(processSpec ? {process: fields(processSpec, ["pid", "expectedStartTime", "pollIntervalSeconds"])} : {}),
      ...(condition ? {condition: fields(condition, ["script", "workingDirectory", "timeoutSeconds", "checkIntervalSeconds", "protocol"])} : {})
    },
    policy: fields(policy, ["misfire", "maxCatchUpRuns", "maxConcurrentRuns", "timeoutSeconds", "backpressureLimit"]),
    actions: task.actions?.map(action => ({
      ...fields(action, ["type", "title", "body"]),
      ...(action?.type === "queueSessionMessage" && action.message !== requested
        ? { message: { ...fields(action.message, ["type", "text"]), payload: action.message?.payload } } : {})
    })),
    risk: fields(task.risk, ["level", "summary", "remoteWrite", "destructive"]),
    // Show the full message separately as literal text, including line breaks.
    message: requested ? {type: requested.type, payload: requested.payload} : null
  };
  plan.original = JSON.stringify(original, redactSecretField, 2);
  const receipt = { schemaVersion: 1, revision: event.eventId ?? String(event.sequence), plan };
  if (event.type === "ScheduledSessionTaskCreated") return receipt;
  const failure = event.type === "ScheduledSessionRunFailed";
  const execution = {
    ...fields(run, ["scheduledFor", "queuedAt", "startedAt", "completedAt", "attemptCount"]),
    errorCode: safeText(run?.errorCode),
    errorMessage: safeText(run?.errorMessage),
    status: run?.status ?? (failure ? (event.payload?.willRetry ? "retry_wait" : "failed") : "expired")
  };
  if (!run && execution.status !== "retry_wait") execution.completedAt = task.completedAt ?? event.createdAt;
  if (failure && ["failed", "retry_wait"].includes(execution.status)) {
    execution.errorCode ??= safeText(event.payload.errorCode);
    execution.errorMessage ??= safeText(event.payload.errorMessage);
  }
  execution.original = JSON.stringify({
    eventType: event.type, eventTime: event.createdAt,
    ...execution, ...fields(run, ["runId", "triggerKind", "triggerReason", "createdAt", "claimedAt", "deadlineAt", "updatedAt"]),
    ...fields(event.payload, ["willRetry", "retryCount", "retrySuppressed"]),
    ...fields(task, ["nextRunAt"]),
    ...(run?.exitStatus ? {exitStatus: fields(run.exitStatus, ["kind", "code", "signal", "diagnostic"])} : {}),
    ...(run?.conditionResult ? {conditionResult: fields(run.conditionResult,
      ["state", "fire", "message", "exitCode", "stdout", "stderr", "protocol", "sandbox", "errorCode", "errorMessage"])} : {}),
    stages: run?.stages?.map(stage => ({
      ...fields(stage, ["name", "status", "at"]),
      details: fields(stage?.details, ["reason", "missed", "policy", "status"])
    })),
    actionResults: run?.actionResults?.map(action => fields(action, ["type", "status", "completedAt", "errorCode", "errorMessage"]))
  }, redactSecretField, 2);
  if (message && run?.conditionResult?.message) {
    execution.triggerMessage = safeText(run.conditionResult.message);
  }
  receipt.execution = execution;
  return receipt;
}

function automationEventOccurredAt(eventType, event, run) {
  if (eventType === "ScheduledSessionRunQueued") {
    return normalizedText(run?.queuedAt) ?? normalizedText(event.createdAt);
  }
  return normalizedText(event.createdAt);
}

function finitePositiveNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function normalizedText(value) {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return normalized || null;
}
