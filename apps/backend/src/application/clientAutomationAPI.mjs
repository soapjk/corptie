import { deviceError, pairedDeviceActor } from "./clientDeviceAuthority.mjs";
import { executeClientCommand } from "./clientEntityCommands.mjs";

const busy = new Set(["claimed", "queued", "running"]);
const allowedKeys = ["action", "requestId", "logicalSessionId", "expectedResourceVersion", "confirmed"];

// Only the schedule and execution state cross the device boundary. The stored
// payload, event details, environment and dispatch errors stay on the host.
export async function clientAutomationDetail(api, identity, id, writable, beforeRun = null) {
  const { schedules } = api.inspector;
  const task = await schedules.get(id, pairedDeviceActor(identity));
  if (!task || task.automationId !== id || !task.logicalSessionId ||
      (task.environment && task.environment !== schedules.environment)) throw deviceError("AUTOMATION_NOT_FOUND", 404);
  const scope = await api.inspector.readScope(task.logicalSessionId, identity);
  if (scope.logicalSessionId !== task.logicalSessionId) throw deviceError("AUTOMATION_NOT_FOUND", 404);
  const runs = [...task.runs].sort((a, b) => String(b.createdAt ?? b.scheduledFor).localeCompare(String(a.createdAt ?? a.scheduledFor)));
  const offset = beforeRun ? runs.findIndex(run => run.runId === beforeRun) + 1 : 0;
  if (beforeRun && !offset) throw deviceError("AUTOMATION_CHANGED", 409);
  const visible = runs.slice(offset, offset + 20);
  const actions = [];
  if (writable && ["active", "error"].includes(task.status)) {
    if (!runs.some(run => busy.has(run.status))) actions.push(task.status === "active" ? "run" : "resume");
    actions.push("cancel");
  }
  return {
    id, name: task.name, logicalSessionId: task.logicalSessionId, sessionId: scope.sessionId,
    status: task.status, resourceVersion: task.resourceVersion, scheduleType: task.scheduleType,
    nextRunAt: task.nextRunAt, expiresAt: task.expiresAt, intervalSeconds: task.intervalSeconds,
    runAt: task.runAt, updatedAt: task.updatedAt, actions, runCount: runs.length,
    ...(offset + visible.length < runs.length && { nextRunCursor: visible.at(-1).runId }),
    ...(task.timezone && { timezone: task.timezone }),
    missedPolicy: task.policySpec?.misfire ?? task.missedPolicy,
    canEdit: writable && typeof schedules.update === "function" && ["at","interval"].includes(task.scheduleType)
      && task.status === "active" && !runs.some(run => busy.has(run.status)),
    canTakeover: writable && task.status === "error" && !task.sourceType && actions.includes("resume"),
    runs: visible.map(({ runId, status, triggerKind, scheduledFor, startedAt, completedAt }) =>
      ({ runId, status, triggerKind, scheduledFor, startedAt, completedAt }))
  };
}

export function clientAutomationCommand(api, identity, id, input, revalidate) {
  if (!input || typeof input !== "object" || Object.keys(input).some(key => !allowedKeys.includes(key) && !(key === "edit" && input.action === "edit"))
      || input.confirmed !== true || !["run", "cancel", "resume", "edit", "takeover"].includes(input.action)
      || typeof input.requestId !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(input.requestId)
      || !Number.isSafeInteger(input.expectedResourceVersion) || input.expectedResourceVersion < 0
      || typeof input.logicalSessionId !== "string" || !input.logicalSessionId || input.logicalSessionId.length > 512) {
    throw deviceError("INVALID_AUTOMATION_COMMAND", 400);
  }
  const { action, requestId, logicalSessionId, expectedResourceVersion } = input;
  const { schedules } = api.inspector;
  const actor = pairedDeviceActor(identity);
  const edit = input.edit;
  if (action === "edit" && (!edit || typeof edit !== "object" || Array.isArray(edit)
      || Object.keys(edit).some(k => !["name","runAt","expiresAt","intervalSeconds","timezone","misfirePolicy"].includes(k))
      || typeof edit.name !== "string" || !edit.name.trim() || edit.name.length > 80
      || typeof edit.runAt !== "string" || !Number.isFinite(Date.parse(edit.runAt))
      || (edit.expiresAt != null && (typeof edit.expiresAt !== "string" || !(Date.parse(edit.expiresAt) > Date.parse(edit.runAt))))
      || (edit.intervalSeconds != null && (!Number.isSafeInteger(edit.intervalSeconds) || edit.intervalSeconds < 60 || edit.intervalSeconds > 31536000))
      || typeof edit.timezone !== "string" || !edit.timezone.trim() || edit.timezone.length > 128
      || !["skip","fireOnce","catchUp"].includes(edit.misfirePolicy))) throw deviceError("INVALID_AUTOMATION_COMMAND",400);
  return executeClientCommand(api, identity, revalidate, {
    kind: "automation_" + action, entityId: id, requestId, fields: { logicalSessionId, expectedResourceVersion, ...(edit && { edit }) },
    uncertainCode: "AUTOMATION_OUTCOME_UNCERTAIN",
    async preflight() {
      const current = await clientAutomationDetail(api, identity, id, true);
      if (current.logicalSessionId !== logicalSessionId || current.resourceVersion !== expectedResourceVersion) {
        throw deviceError("AUTOMATION_CHANGED", 409);
      }
      if (action === "edit") {
        if (!current.canEdit || (current.scheduleType === "interval") !== !!edit.intervalSeconds || Date.parse(edit.runAt) <= Date.now())
          throw deviceError("INVALID_AUTOMATION_COMMAND",400);
        return;
      }
      if (action === "takeover" && current.canTakeover) return;
      if (!current.actions.includes(action)) throw deviceError("CAPABILITY_UNAVAILABLE", 403);
    },
    async run() {
      const options = { expectedResourceVersion };
      const result = action === "edit" ? await schedules.update(id, { ...edit, resourceVersion:expectedResourceVersion }, actor)
        : action === "takeover" ? await schedules.resume(id,actor,{ ...options,takeover:true })
        : action === "run" ? await schedules.runNow(id, actor, options)
        : action === "resume" ? await schedules.resume(id, actor, options)
        : await schedules.cancel(id, actor, options);
      return { id, status: result.status };
    }
  });
}
