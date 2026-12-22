import { logError, logHttpFailure } from "../utils/errorDiagnostics.mjs";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

export function handleScheduledSessionTaskHttpRequest({
  request, response, url, service, resolveActor, resolveCurrentLogicalSessionId = null,
  observePerformance = null
}) {
  const path = url.pathname;
  const basePath = path === "/automations" || path.startsWith("/automations/")
    ? "/automations"
    : path === "/scheduled-tasks" || path.startsWith("/scheduled-tasks/")
    ? "/scheduled-tasks"
    : path === "/scheduled-session-tasks" || path.startsWith("/scheduled-session-tasks/")
      ? "/scheduled-session-tasks"
      : null;
  if (!basePath) return false;

  Promise.resolve().then(async () => {
    const actor = await resolveActor(request);
    if (request.method === "GET" && path === basePath) {
      const requestId = randomUUID();
      const startedAt = performance.now();
      const requestedLogicalSessionId = url.searchParams.get("logicalSessionId") ?? undefined;
      const currentLogicalSessionId = !requestedLogicalSessionId && url.searchParams.get("currentSession") === "true"
        ? await resolveCurrentLogicalSessionId?.(request, actor) ?? undefined
        : undefined;
      const includeRuns = url.searchParams.get("includeRuns") === "true";
      const serviceStartedAt = performance.now();
      const tasks = await service.list({
        logicalSessionId: requestedLogicalSessionId ?? currentLogicalSessionId,
        status: url.searchParams.get("status") ?? undefined,
        overview: url.searchParams.get("overview") === "true",
        includeRuns,
        requestId
      }, actor);
      const serviceMs = roundedMilliseconds(performance.now() - serviceStartedAt);
      const serializationStartedAt = performance.now();
      const body = JSON.stringify({ tasks });
      const serializationMs = roundedMilliseconds(performance.now() - serializationStartedAt);
      const totalMs = roundedMilliseconds(performance.now() - startedAt);
      response.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "server-timing": `service;dur=${serviceMs}, serialize;dur=${serializationMs}, total;dur=${totalMs}`,
        "x-corptie-request-id": requestId
      });
      response.end(body);
      observePerformance?.({
        operation: "scheduled-task.http-list",
        requestId,
        includeRuns,
        taskCount: tasks.length,
        responseBytes: Buffer.byteLength(body),
        phases: { serviceMs, serializationMs },
        totalMs
      });
      return;
    }
    if (request.method === "POST" && path === basePath) {
      const input = await readJson(request);
      if (!input.logicalSessionId && typeof resolveCurrentLogicalSessionId === "function") {
        input.logicalSessionId = await resolveCurrentLogicalSessionId(request, actor);
      }
      const task = await service.create(input, actor);
      return sendJson(response, 201, { task });
    }

    const relativePath = path.slice(basePath.length);
    const actionMatch = relativePath.match(/^\/([^/]+)\/(pause|resume|cancel|run|takeover)$/);
    if (request.method === "POST" && actionMatch) {
      const automationId = decodeURIComponent(actionMatch[1]);
      const action = actionMatch[2];
      const result = action === "takeover" ? await service.resume(automationId, actor, { takeover: true }) : action === "pause"
        ? await service.pause(automationId, actor)
        : action === "resume"
          ? await service.resume(automationId, actor)
          : action === "cancel"
            ? await service.cancel(automationId, actor)
            : await service.runNow(automationId, actor);
      return sendJson(response, 200, action === "run" ? { run: result } : { task: result });
    }

    const itemMatch = relativePath.match(/^\/([^/]+)$/);
    if (itemMatch) {
      const automationId = decodeURIComponent(itemMatch[1]);
      if (request.method === "GET") return sendJson(response, 200, await service.get(automationId, actor));
      if (request.method === "PATCH") {
        return sendJson(response, 200, { task: await service.update(automationId, await readJson(request), actor) });
      }
    }
    return sendJson(response, 405, { error: "Method not allowed", code: "METHOD_NOT_ALLOWED" });
  }).catch((error) => {
    logError("scheduledSessionTaskHttpApi.request", error);
    return sendJson(response, statusFor(error), {
      error: error.message,
      code: error.code ?? "SCHEDULED_SESSION_TASK_FAILED",
      field: error.field ?? null
    });
  });
  return true;
}

async function readJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 1_048_576) {
      const error = new Error("Request body is too large.");
      error.code = "REQUEST_TOO_LARGE";
      throw error;
    }
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    const error = new Error("Request body must be valid JSON.");
    error.code = "INVALID_JSON";
    throw error;
  }
}

function statusFor(error) {
  if (["ACTOR_REQUIRED", "SESSION_TOOL_SCOPE_REQUIRED", "SESSION_TOOL_EXECUTION_FORBIDDEN", "AUTOMATION_TAKEOVER_REQUIRED", "AUTHORIZATION_REVOKED"].includes(error.code)) return 403;
  if (["SCHEDULED_TASK_NOT_FOUND", "SESSION_NOT_FOUND"].includes(error.code)) return 404;
  if (["RESOURCE_VERSION_CONFLICT", "TASK_NOT_MUTABLE", "TASK_NOT_RESUMABLE", "TASK_CANCELLED"].includes(error.code)) return 409;
  if (error.code === "REQUEST_TOO_LARGE") return 413;
  return 400;
}

function sendJson(response, status, body) {
  if (response.headersSent) return;
  logHttpFailure("scheduledSessionTaskHttpApi.response", response, status, body);
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

function roundedMilliseconds(value) {
  return Math.round(value * 1000) / 1000;
}
