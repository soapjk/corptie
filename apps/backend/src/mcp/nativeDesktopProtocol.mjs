// Keep the official launcher's end-of-turn hook private. Only the gateway
// supplies turn identity. No browser provider or second model is involved.
const inventory = {
  name: "computer_use_status",
  description: "Check if an application is listed by the desktop. Returns only the matching status. Does not open apps or request screenshots.",
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  inputSchema: { type: "object", required: ["application"], additionalProperties: false,
    properties: { application: { type: "string", minLength: 1, maxLength: 128 } } }
};

function status(value, isError = false) {
  return { content: [{ type: "text", text: value }], isError };
}

function inventoryResult(result, name) {
  if (result.isError) return status("DESKTOP_INVENTORY_FAILED", true);
  const text = result.content.filter(c => c.type === "text").map(c => c.text).join("\n");
  const apps = result.structuredContent?.apps;
  if (Array.isArray(apps)) {
    const match = apps.some(app => String(typeof app === "string" ? app : app?.name ?? "").toLowerCase().includes(name));
    return status(match ? "APP_LISTED" : "APP_NOT_LISTED");
  }
  // The launcher can render its inventory as text. Do not send the remainder
  // (other apps, window titles or instructions) to the model.
  if (!text.trim()) return status("DESKTOP_INVENTORY_EMPTY", true);
  if (text.toLowerCase().includes(name)) return status("APP_NAME_OBSERVED");
  return status("APP_NAME_NOT_OBSERVED");
}

export function nativeDesktopProtocol(client) {
  let turn, catalog;
  async function tools() {
    return (await (catalog ??= client.listTools())).tools;
  }
  return {
    async listTools() {
      const entries = await tools();
      if (!entries.some(t => t.name === "js")) throw Error("Official Computer Use has no js tool.");
      return { tools: [...entries.filter(t => t.name === "js" || t.name === "js_reset"), inventory] };
    },
    async callTool(request, schema, options) {
      const context = options?.executionContext;
      if (!context?.logicalSessionId || !context.turnId || !context.providerBindingId)
        throw Object.assign(Error("An active Computer Use turn is required."), { code: "MCP_TURN_REQUIRED" });
      if (!["js","js_reset",inventory.name].includes(request.name)) throw Error("Unsupported desktop action.");
      const { logicalSessionId: session_id, turnId: turn_id, providerBindingId } = context;
      if (turn && (turn.session_id !== session_id || turn.turn_id !== turn_id || turn.providerBindingId !== providerBindingId))
        throw Object.assign(Error("Computer Use turn changed."), { code: "MCP_INTERACTION_STALE" });
      const inspect = request.name === inventory.name;
      const application = request.arguments?.application;
      if (inspect && (typeof application !== "string" || !application.trim() || application.length > 128
        || Object.keys(request.arguments).length !== 1)) throw Error("Invalid application name.");
      const name = inspect ? "js" : request.name;
      if (!(await tools()).some(tool => tool.name === name)) throw Error("Desktop tool not available.");
      options.signal?.throwIfAborted();
      turn = { session_id, turn_id, providerBindingId };
      const result = await client.callTool({
        name,
        arguments: inspect ? { code: "await cua.getState();", title: "检查桌面应用列表" } : request.arguments,
        _meta: { "x-codex-turn-metadata": { thread_id: session_id, session_id, turn_id } }
      }, schema, options);
      return inspect ? inventoryResult(result, application.trim().toLowerCase()) : result;
    },
    async endTurn() {
      if (!turn || !(await tools()).some(t => t.name === "turn_ended")) return;
      const { session_id, turn_id } = turn;
      turn = undefined;
      await client.callTool({ name: "turn_ended", arguments: { hook_event_name: "Stop", session_id, turn_id } },
        undefined, { timeout: 3000 }).catch(() => {});
    }
  };
}
