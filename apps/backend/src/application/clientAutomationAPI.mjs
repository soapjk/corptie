import { deviceError, pairedDeviceActor } from "./clientDeviceAuthority.mjs";
import { executeClientCommand } from "./clientEntityCommands.mjs";

const busy = new Set(["claimed", "queued", "running"]);
const allowedKeys = ["action", "requestId", "logicalSessionId", "expectedResourceVersion", "confirmed"];

// Only the schedule and execution state cross the device boundary. The stored
// payload, event details, environment and dispatch errors stay on the host.
export async function clientAutomationDetail(api, identity, id, writable) {
  const { schedules } = api.inspector;
  const task = await schedules.get(id, pairedDeviceActor(identity));
  if (!task || task.automationId !== id || !task.logicalSessionId ||
      (task.environment && task.environment !== schedules.environment)) throw deviceError("AUTOMATION_NOT_FOUND", 404);
  const scope = await api.inspector.readScope(task.logicalSessionId, identity);
  if (scope.logicalSessionId !== task.logicalSessionId) throw deviceError("AUTOMATION_NOT_FOUND", 404);
  const runs = [...task.runs].sort((a, b) => String(b.createdAt ?? b.scheduledFor).localeCompare(String(a.createdAt ?? a.scheduledFor)));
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
    runs: runs.slice(0, 20).map(({ runId, status, triggerKind, scheduledFor, startedAt, completedAt }) =>
      ({ runId, status, triggerKind, scheduledFor, startedAt, completedAt }))
  };
}

export function clientAutomationCommand(api, identity, id, input, revalidate) {
  if (!input || typeof input !== "object" || Object.keys(input).some(key => !allowedKeys.includes(key))
      || input.confirmed !== true || !["run", "cancel", "resume"].includes(input.action)
      || typeof input.requestId !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(input.requestId)
      || !Number.isSafeInteger(input.expectedResourceVersion) || input.expectedResourceVersion < 0
      || typeof input.logicalSessionId !== "string" || !input.logicalSessionId || input.logicalSessionId.length > 512) {
    throw deviceError("INVALID_AUTOMATION_COMMAND", 400);
  }
  const { action, requestId, logicalSessionId, expectedResourceVersion } = input;
  const { schedules } = api.inspector;
  const actor = pairedDeviceActor(identity);
  return executeClientCommand(api, identity, revalidate, {
    kind: "automation_" + action, entityId: id, requestId, fields: { logicalSessionId, expectedResourceVersion },
    uncertainCode: "AUTOMATION_OUTCOME_UNCERTAIN",
    async preflight() {
      const current = await clientAutomationDetail(api, identity, id, true);
      if (current.logicalSessionId !== logicalSessionId || current.resourceVersion !== expectedResourceVersion) {
        throw deviceError("AUTOMATION_CHANGED", 409);
      }
      if (!current.actions.includes(action)) throw deviceError("CAPABILITY_UNAVAILABLE", 403);
    },
    async run() {
      const options = { expectedResourceVersion };
      const result = action === "run" ? await schedules.runNow(id, actor, options)
        : action === "resume" ? await schedules.resume(id, actor, options)
        : await schedules.cancel(id, actor, options);
      return { id, status: result.status };
    }
  });
}
