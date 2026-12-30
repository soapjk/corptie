import { providerSafeToolText } from "./providerRawMetadata.mjs";
import { boundedUnicodeText } from "./unicodeText.mjs";

const TOOL_TYPES = new Set(["commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall", "webSearch"]);
const MAX_NAME = 160;
const MAX_PREVIEW = 2_000;

function executionMetrics({ durationMs, exitCode, startedAt, endedAt }) {
  if (durationMs == null && typeof startedAt === "string" && typeof endedAt === "string") {
    durationMs = Date.parse(endedAt) - Date.parse(startedAt);
  }
  return {
    ...(Number.isSafeInteger(durationMs) && durationMs >= 0 && { durationMs }),
    ...(Number.isSafeInteger(exitCode) && { exitCode })
  };
}

const checklistName = "corptie_execution_checklist_manage";
const checklistActions = new Set(["get", "create", "replace", "add", "edit", "remove", "move", "status", "assign", "unassign", "close"]);
const gatewayName = /^(?:mcp\.ctc[-_][a-f0-9]{12}\.|mcp__ctc[-_][a-f0-9]{12}__)(corptie_tool_(?:call|catalog_search|domain_load))$/;
const isHostTool = name => typeof name === "string" && /^corptie_[a-z0-9_]{1,120}$/.test(name);
const errorCode = value => typeof value === "string" && /^[A-Z][A-Z0-9_]{1,95}$/.test(value) ? value : null;

function asObject(value) {
  if (typeof value === "string" && value.length <= 512_000 && value.trimStart().startsWith("{")) {
    try { return JSON.parse(value); } catch { return null; }
  }
  return value && typeof value === "object" ? value : null;
}

// Only a Provider's structured tool identity may unwrap a gateway call. Shell
// command lines and arbitrary output containing tool names are never identities.
function gatewayRequest(native, input) {
  const name = native?.tool ?? native?.name;
  if (typeof name !== "string") return null;
  const args = native.arguments ?? input;
  if (name === checklistName && native.type === "dynamicToolCall") return { tool: name, arguments: asObject(args) };
  const operation = gatewayName.exec(name)?.[1] ?? (native.type === "dynamicToolCall"
    || /^ctc[-_][a-f0-9]{12}$/.test(native.server) || native.providerGateway ? name : null);
  if (!operation) return null;
  const raw = asObject(args);
  // ACP wraps the MCP arguments in {server,tool,arguments}. Only unwrap that
  // one transport layer. A nested business argument named tool is user data.
  const request = raw?.tool === operation && /^ctc[-_][a-f0-9]{12}$/.test(raw.server) ? raw.arguments : raw;
  if (operation === "corptie_tool_catalog_search" && typeof request?.intent === "string"
      || operation === "corptie_tool_domain_load" && typeof request?.domain_id === "string")
    return { tool: operation, arguments: request };
  if (operation === "corptie_tool_call" && isHostTool(request?.tool) && request.tool !== operation) return request;
  return null;
}

function checklistProjection(request, rawResult, prior) {
  const action = request?.action ?? prior?.action;
  if (!checklistActions.has(action)) return null;
  const outer = asObject(rawResult);
  const result = outer?.result ?? outer;
  const body = result?.structuredContent ?? asObject((result?.content ?? result?.contentItems)?.[0]?.text) ?? result;
  const code = errorCode(body?.code ?? outer?.error?.code);
  if (code || result?.isError || outer?.error) return { action, errorCode: code ?? "SESSION_TOOL_FAILED" };
  const completedCount = body?.checklist?.completedCount, totalSteps = body?.totalSteps;
  if (!Number.isInteger(totalSteps) || totalSteps < 0 || totalSteps > 200 ||
      !Number.isInteger(completedCount) || completedCount < 0 || completedCount > totalSteps) return { action };
  return { action, completedCount, totalSteps,
    ...(body.effect === "unchanged" && { unchanged: true }),
    ...(body.replayed === true && ["applied", "unchanged"].includes(body.effect) && { replayed: true }) };
}

export function toolExecutionForItem(item, { input = null, result = null, metrics = item, native = metrics,
  current = null, prior = null } = {}) {
  if (!TOOL_TYPES.has(item?.type)) return null;
  const request = gatewayRequest(native, input);
  const hostName = request?.tool ?? (current?.gateway ? current.name : prior?.gateway ? prior.name : null);
  const checklist = hostName === checklistName
    ? current?.checklist ?? checklistProjection(asObject(request?.arguments), native?.result ?? result, prior?.checklist)
    : null;
  return {
    schemaVersion: 1,
    toolId: boundedUnicodeText(item.id ?? "", 200),
    name: hostName ?? boundedUnicodeText(item.title ?? item.type, MAX_NAME),
    ...(hostName && { gateway: true }),
    ...(item.type === "commandExecution" && !hostName && (current ?? native)?.commandOutcome === "no_matches"
      && metrics?.exitCode === 1 && item.status === "completed" && { commandOutcome: "no_matches" }),
    status: checklist?.errorCode ? "failed" : toolStatus(item.status),
    ...(checklist && { checklist }),
    input: preview(request?.arguments ?? input),
    result: preview(result),
    ...executionMetrics(metrics)
  };
}

export function withToolExecutionMetadata(rawMetadataJSON, toolExecution) {
  if (!toolExecution) return rawMetadataJSON;
  let metadata = {};
  try {
    const parsed = JSON.parse(rawMetadataJSON);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) metadata = parsed;
  } catch { /* The normalized tool projection remains available. */ }
  return JSON.stringify({ ...metadata, toolExecution });
}

export function publicToolExecution(value) {
  if (!value || value.schemaVersion !== 1 || typeof value.toolId !== "string"
    || !value.toolId || value.toolId.length > 200 || typeof value.name !== "string"
    || !value.name || value.name.length > MAX_NAME) return null;
  const details = publicChecklist(value);
  const previous = details.checklist?.previousErrorCode;
  return {
    schemaVersion: 1,
    toolId: value.toolId,
    name: value.name,
    ...(value.gateway === true && isHostTool(value.name) && { gateway: true }),
    ...(["no_matches", "output_not_recorded"].includes(value.commandOutcome) && { commandOutcome: value.commandOutcome }),
    status: toolStatus(value.status),
    input: preview(value.input),
    result: previous ? boundedUnicodeText(`${previous}\n${preview(value.result) ?? ""}`, MAX_PREVIEW, "…") : preview(value.result),
    ...details,
    ...executionMetrics(value)
  };
}

function publicChecklist(value) {
  const data = value.checklist;
  if (value.name !== checklistName || !checklistActions.has(data?.action)) return {};
  const { action, completedCount, totalSteps } = data;
  const valid = Number.isInteger(totalSteps) && totalSteps >= 0 && totalSteps <= 200
    && Number.isInteger(completedCount) && completedCount >= 0 && completedCount <= totalSteps;
  return { checklist: { action,
    ...(valid && { completedCount, totalSteps }),
    ...(data.unchanged === true && { unchanged: true }),
    ...(value.status === "failed" && errorCode(data.errorCode) && { errorCode: data.errorCode }),
    ...(value.status === "completed" && data.replayed === true && valid && errorCode(data.previousErrorCode)
      && { previousErrorCode: data.previousErrorCode })
  } };
}

function toolStatus(value) {
  switch (String(value ?? "").toLowerCase().replaceAll("_", "")) {
  case "running": case "inprogress": case "started": return "running";
  case "completed": case "complete": return "completed";
  case "failed": case "error": return "failed";
  case "cancelled": case "canceled": case "interrupted": return "cancelled";
  default: return "unknown";
  }
}

function preview(value) {
  if (value == null) return null;
  // Structured tool arguments/results can contain credentials under named keys.
  // Reuse the existing Provider metadata redactor before making a public preview.
  const text = providerSafeToolText(value);
  if (!text) return null;
  return boundedUnicodeText(text, MAX_PREVIEW, "…");
}
