import { logError } from "../utils/errorDiagnostics.mjs";
import { TOOL_HOST_BOOTSTRAP_ABI_DEFINITIONS } from "../application/hostToolCatalog.mjs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { normalizeMcpToolResult } from "../application/toolResultContent.mjs";

export function createCatalogBackedMcpServer(options = {}) {
  if (!options.client) throw new TypeError("Catalog-backed MCP requires an authenticated backend client.");
  const client = options.client;
  const server = new Server(
    { name: "corptie-tool-host", version: "0.6.0" },
    {
      capabilities: { tools: {} },
      instructions: "Use these MCP operations to discover and call tools authorized for the current Corptie Session."
    }
  );
  // No backend round trip, pending grant, or per-connection version subscription.
  // Only calls cross the authenticated boundary and resolve live permissions.
  server.setRequestHandler(ListToolsRequestSchema, async (_, { signal }) => {
    signal?.throwIfAborted();
    return { tools: TOOL_HOST_BOOTSTRAP_ABI_DEFINITIONS.map(toMcpDefinition) };
  });
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    try {
      if (!TOOL_HOST_BOOTSTRAP_ABI_DEFINITIONS.some(tool => tool.name === request.params.name)) {
        throw Object.assign(new Error("Unknown Corptie gateway operation."), { code: "HOST_TOOL_UNSUPPORTED" });
      }
      const result = await client.post("/internal/session/tool", {
        tool: request.params.name,
        arguments: request.params.arguments ?? {}
      });
      return normalizeMcpToolResult(result);
    } catch (error) {
      logError("catalog-mcp.call", error);
      return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify({ code: error.code ?? "SESSION_TOOL_FAILED", error: error.message }) }]
      };
    }
  });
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
