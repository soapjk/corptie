import { logError } from "../utils/errorDiagnostics.mjs";
import { randomUUID } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { normalizeMcpToolResult } from "../application/toolResultContent.mjs";

export function createCatalogBackedMcpServer(options = {}) {
  if (!options.client) throw new TypeError("Catalog-backed MCP requires an authenticated backend client.");
  const client = options.client;
  let observedRevision = null;
  let revisionCheckRunning = false;
  let notifiedRevision = null;
  let notificationAttempts = 0;
  let lastNotificationAt = 0;
  const clock = options.clock ?? Date.now;
  const notifyRevision = async (revision) => {
    if (revision !== notifiedRevision) {
      notifiedRevision = revision;
      notificationAttempts = 0;
    }
    if (notificationAttempts >= 3
      || (notificationAttempts > 0 && clock() - lastNotificationAt < 5_000)) return;
    notificationAttempts += 1;
    lastNotificationAt = clock();
    await server.sendToolListChanged();
  };
  const server = new Server(
    { name: "corptie-tool-host", version: "0.6.0" },
    {
      capabilities: { tools: { listChanged: true } },
      instructions: "Tool definitions are supplied exclusively by the authoritative Corptie Tool Host catalog for this exact Session and Provider binding."
    }
  );
  async function listTools(signal, canRetry) {
    signal?.throwIfAborted();
    const observationId = randomUUID();
    const diagnostic = (status, errorCode = null) => {
      // stderr only: stdout belongs to the MCP transport. Never log schemas,
      // environment, credentials, prompts, or backend error bodies.
      try {
        (options.recordDiagnostic ?? ((event) => console.error("[corptie-tool-host-mcp]", JSON.stringify(event))))({
          stage: "tools-list", status, observationId, errorCode
        });
      } catch { /* Diagnostics cannot alter protocol behavior. */ }
    };
    diagnostic("received");
    try {
      const result = await client.get("/internal/session/tool/catalog", { observationId }, { signal });
      signal?.throwIfAborted();
      observedRevision = result.revision ?? observedRevision;
      diagnostic("catalog-returned");
      return { tools: (result.tools ?? []).map(toMcpDefinition) };
    } catch (error) {
      diagnostic("rejected", error.code ?? "SESSION_TOOL_CATALOG_FAILED");
      // A concurrent catalog transition needs a new observation, never a
      // replay of tools/call. Pinned/denied requests cannot opt into this.
      if (canRetry && !signal?.aborted && error.code === "PROVIDER_TOOL_OBSERVATION_STALE" && error.details?.retryList === true) {
        return listTools(signal, false);
      }
      logError("catalog-mcp.list", error);
      throw error;
    }
  }
  server.setRequestHandler(ListToolsRequestSchema, (_, { signal }) => listTools(signal, true));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    try {
      const result = await client.post("/internal/session/tool", {
        tool: request.params.name,
        arguments: request.params.arguments ?? {}
      });
      if (request.params.name === "corptie_tool_domain_load"
        && ["applying", "applied"].includes(result?.status)) {
        await checkRevision();
      }
      return normalizeMcpToolResult(result);
    } catch (error) {
      logError("catalog-mcp.call", error);
      return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify({ code: error.code ?? "SESSION_TOOL_FAILED", error: error.message }) }]
      };
    }
  });
  let startupTimer;
  const checkRevision = async () => {
    if (revisionCheckRunning) return;
    revisionCheckRunning = true;
    try {
      const result = await client.get("/internal/session/tool/catalog/revision");
      if (client.startupTicket && !startupTimer) {
        startupTimer = setTimeout(() => { startupTimer = null; void checkRevision(); }, 500);
        startupTimer.unref?.();
      }
      const next = result.revision ?? null;
      if (observedRevision != null && next != null && next !== observedRevision) {
        await notifyRevision(next);
      } else if (observedRevision == null) {
        observedRevision = next;
      }
    } catch (error) {
      logError("catalog-mcp.revision", error);
      // The authenticated backend can be briefly unavailable during a local
      // restart. The next poll retries without terminating the MCP transport.
    } finally {
      revisionCheckRunning = false;
    }
  };
  const unsubscribe = typeof client.subscribeCatalogChanges === "function"
    ? client.subscribeCatalogChanges(checkRevision)
    : null;
  const pollIntervalMs = Number(options.pollIntervalMs ?? (unsubscribe ? 0 : 1_000));
  const revisionTimer = pollIntervalMs > 0 ? setInterval(checkRevision, pollIntervalMs) : null;
  revisionTimer?.unref?.();
  // Close the small race between the initial tools/list and event subscription.
  if (unsubscribe) queueMicrotask(checkRevision);
  if (revisionTimer || unsubscribe) server.onclose = () => {
    clearTimeout(startupTimer);
    if (revisionTimer) clearInterval(revisionTimer);
    unsubscribe?.();
  };
  return server;
}

function toMcpDefinition(definition) {
  return {
    name: definition.name,
    description: definition.description ?? "",
    inputSchema: definition.inputSchema,
    ...(definition.annotations ? { annotations: definition.annotations } : {})
  };
}
