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

export function toolExecutionForItem(item, { input = null, result = null, metrics = item } = {}) {
  if (!TOOL_TYPES.has(item?.type)) return null;
  return {
    schemaVersion: 1,
    toolId: boundedUnicodeText(item.id ?? "", 200),
    name: boundedUnicodeText(item.title ?? item.type, MAX_NAME),
    status: toolStatus(item.status),
    input: preview(input),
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
  return {
    schemaVersion: 1,
    toolId: value.toolId,
    name: value.name,
    status: toolStatus(value.status),
    input: preview(value.input),
    result: preview(value.result),
    ...executionMetrics(value)
  };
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
