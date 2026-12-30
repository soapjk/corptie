import { codexPermissionsFromThread } from "../utils/codexPermissions.mjs";
import { createdAtFrom } from "../utils/timestamps.mjs";
import { providerRawMetadataJSON, providerSafeToolText } from "../utils/providerRawMetadata.mjs";
import { publicToolExecution, toolExecutionForItem, withToolExecutionMetadata } from "../utils/toolExecutionProjection.mjs";
import { changeSetForCodexItem, withChangeSetMetadata } from "../utils/changeSetProjection.mjs";
import { timelineItem } from "../domain/timelineItemContract.mjs";
import { asyncQuestionInput } from "../application/structuredInteraction.mjs";

// Provider-native values become shared Session/timeline projections here.
// This module owns no connection, request queue, or authoritative Session state.
export function normalizeCodexTokenUsage(rawUsage, fallback = {}) {
  if (!rawUsage || typeof rawUsage !== "object") return null;
  const active = rawUsage.last ?? rawUsage.lastUsage ?? rawUsage.last_usage
    ?? rawUsage.lastTokenUsage ?? rawUsage.last_token_usage
    ?? rawUsage.total ?? rawUsage.totalUsage ?? rawUsage.total_usage
    ?? rawUsage.totalTokenUsage ?? rawUsage.total_token_usage ?? rawUsage;
  const usedTokens = finiteNumber(active.usedTokens ?? active.totalTokens ?? active.total_tokens ?? rawUsage.totalTokens);
  const contextWindow = finiteNumber(
    rawUsage.modelContextWindow
      ?? rawUsage.model_context_window
      ?? rawUsage.contextWindow
      ?? fallback.modelContextWindow
  );
  if (usedTokens == null && contextWindow == null) return null;
  const remainingTokens = usedTokens != null && contextWindow != null
    ? Math.max(0, contextWindow - usedTokens)
    : null;
  return {
    usedTokens,
    contextWindow,
    remainingTokens,
    usedPercent: usedTokens != null && contextWindow
      ? Math.min(100, Math.max(0, usedTokens / contextWindow * 100))
      : null
  };
}

function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

export function mapCodexThreadToSession(thread) {
  const preview = thread.preview || thread.name || "Untitled Codex thread";
  const cwd = thread.cwd ? ` in ${thread.cwd}` : "";

  const permissions = codexPermissionsFromThread(thread);
  return {
    id: `codex:${thread.id}`,
    title: preview.length > 72 ? `${preview.slice(0, 69)}...` : preview,
    agent: "Codex",
    // This mapper is used only for thread/start command responses. Product
    // execution state is projected from persisted lifecycle events.
    status: "complete",
    progress: 1,
    summary: `${thread.source || "codex"} thread${cwd}`,
    capabilities: codexAppServerCapabilities(),
    updatedAt: new Date((thread.updatedAt ?? thread.createdAt ?? Date.now() / 1000) * 1000).toISOString(),
    accent: "cyan",
    external: {
      provider: "codex-app-server",
      threadId: thread.id,
      sessionId: thread.sessionId,
      connectionStatus: "app-server connected",
      rawStatus: "transport-ready",
      cwd: thread.cwd,
      source: thread.source,
      currentModel: thread.currentModel ?? thread.model ?? null,
      currentReasoningLevel: thread.currentReasoningLevel ?? thread.reasoningEffort ?? null,
      currentServiceTier: thread.currentServiceTier ?? null,
      ...(permissions ?? {})
    }
  };
}

// Migration-only projection of a Provider-native thread. Live notifications
// continue to flow through ProviderEventIngestionService; this function never
// participates in ordinary Session reads or message dispatch.
export function mapCodexThreadToLegacyTimelineItems(thread) {
  if (!thread || typeof thread !== "object" || Array.isArray(thread)) {
    throw new TypeError("Codex legacy history repair requires a thread object.");
  }
  const items = [];
  for (const turn of thread.turns ?? []) {
    if (!turn || typeof turn !== "object" || Array.isArray(turn) || !turn.id) {
      throw new TypeError("Codex legacy history repair encountered an invalid turn.");
    }
    for (const item of turn.items ?? []) {
      if (!item || typeof item !== "object" || Array.isArray(item) || !item.id) {
        throw new TypeError("Codex legacy history repair encountered an invalid item.");
      }
      // Corptie prepends context blocks, then attachments, then the user's text.
      // Store attachment types only; native history may carry full data URLs.
      let visible = item;
      if (item.type === "userMessage") {
        const content = item.content ?? [];
        const last = content.at(-1);
        visible = { ...item, content: [
          ...content.filter(block => ["image", "localImage", "audio", "localAudio"].includes(block.type)).map(block => ({ type: block.type })),
          ...(last?.type === "text" ? [{ type: "text", text: last.text }] : [])
        ] };
      }
      const mapped = mapThreadItem(turn, visible);
      if (mapped.type !== "taskComplete") items.push(mapped);
    }
  }
  return items;
}

function codexAppServerCapabilities() {
  return {
    canSend: true,
    canSwitchModel: true,
    canSwitchReasoning: true,
    canInterrupt: true,
    canReconnect: false
  };
}

// Older ACP clients received a synthetic tool with no arguments or result.
// Correct only that exact stored projection, preserving the original audit data.
export function storedCodexCompaction(item, metadata) {
  const raw = metadata?.payload;
  if (metadata?.provider !== "codex-app-server" || metadata.source !== "provider_item" || !raw || raw.id !== item.id) return item;
  if (item.type === "contextCompaction" && raw.type === item.type) {
    return { ...item, durationMs: raw.durationMs };
  }
  if (item.type !== "mcpToolCall" || raw.type !== item.type || raw.tool !== "Compact conversation"
    || item.title !== raw.tool || item.text !== "{}" || Object.keys(raw).some(key => !["id", "type", "status", "tool"].includes(key))) return item;
  const tool = publicToolExecution(item.toolExecution);
  if (!tool || tool.toolId !== item.id || tool.name !== raw.tool || tool.input !== "{}" || tool.result !== "{}") return item;
  return { ...item, ...timelineItem({ type: "contextCompaction", status: item.status, canonical: { text: "" } }),
    toolExecution: undefined, durationMs: tool.durationMs };
}

export function mapThreadItem(turn, item) {
  const canonical = codexCanonicalPayload(item);
  const mapped = {
    id: item.id,
    turnId: turn.id,
    turnStatus: turn.status,
    ...timelineItem({
      type: item.type,
      status: item.status ?? null,
      agentName: "Codex",
      canonical
    }),
    presentationRole: normalizedCodexPresentationRole(item.phase ?? item.presentationRole),
    createdAt: createdAtFrom(item, turn),
    ...(item.type === "contextCompaction" && { durationMs: item.durationMs }),
    rawMetadataJSON: providerRawMetadataJSON("codex-app-server", item, { source: "provider_item" })
  };
  const userInput = asyncQuestionInput(item);
  if (userInput) {
    mapped.type = "userInput";
    mapped.status = "pending";
    mapped.userInput = userInput;
    mapped.rawMetadataJSON = JSON.stringify({ ...JSON.parse(mapped.rawMetadataJSON), userInput });
  }
  const toolExecution = toolExecutionForItem(mapped, {
    metrics: item,
    input: canonical.toolInput ?? null,
    result: item.aggregatedOutput ?? item.result ?? item.output ?? item.error ?? null
  });
  mapped.rawMetadataJSON = withToolExecutionMetadata(mapped.rawMetadataJSON, toolExecution);
  mapped.rawMetadataJSON = withChangeSetMetadata(mapped.rawMetadataJSON, changeSetForCodexItem(item));
  if (item.type === "fileChange") {
    mapped.fileChanges = (item.changes ?? []).map((change) => ({
      path: change.path,
      kind: fileChangeKind(change.kind),
      diff: change.diff ?? ""
    }));
  }
  if (Array.isArray(item.images) && item.images.length > 0) {
    mapped.images = item.images;
  }
  return mapped;
}

// Codex native item -> the shared canonical payload. Only field extraction
// lives here; titles and texts come from domain/timelineItemContract.mjs so a
// Codex command and a Claude command render through the same code path.
export function codexCanonicalPayload(item) {
  switch (item?.type) {
    case "userMessage":
      return { text: (item.content ?? [])
        .map((content) => content?.type === "text" ? content.text : `[${content?.type}]`)
        .join("\n") };
    case "agentMessage":
      return { text: item.text ?? "" };
    case "reasoning":
      return { summary: [...(item.summary ?? [])].join("\n"), text: [...(item.content ?? [])].join("\n") };
    case "plan":
      return { text: item.text ?? "" };
    case "commandExecution":
      return {
        command: item.command ?? "",
        output: item.aggregatedOutput ?? "",
        toolInput: item.command ?? null
      };
    case "fileChange": {
      const paths = (item.changes ?? []).map((change) => change?.path).filter(Boolean);
      return {
        paths,
        changeCount: item.changes?.length ?? 0,
        toolInput: paths.length ? paths.join("\n") : null
      };
    }
    case "mcpToolCall":
      return {
        tool: { server: item.server ?? null, name: item.tool ?? null },
        argumentsText: providerSafeToolText(item.arguments, { pretty: true }),
        toolInput: item.arguments ?? null
      };
    case "dynamicToolCall":
      return {
        tool: { name: item.tool ?? null },
        argumentsText: providerSafeToolText(item.arguments, { pretty: true }),
        toolInput: item.arguments ?? null
      };
    case "webSearch":
      return { query: item.query ?? "", toolInput: item.query ?? null };
    case "imageView":
      return { imagePath: item.path ?? "" };
    default:
      return { text: item?.text ?? "" };
  }
}

function normalizedCodexPresentationRole(value) {
  const normalized = typeof value === "string"
    ? value.trim().toLowerCase().replaceAll("-", "_")
    : "";
  if (["final", "finalanswer", "final_answer"].includes(normalized)) return "final_answer";
  if (["analysis", "commentary", "progress"].includes(normalized)) return "commentary";
  return normalized || null;
}

function fileChangeKind(kind) {
  if (typeof kind === "string") {
    return kind;
  }
  if (kind && typeof kind.type === "string") {
    return kind.type;
  }
  return "update";
}
