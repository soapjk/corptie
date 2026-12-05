
const escape = (value, limit = 160) => String(value ?? "").slice(0, limit)
  .replace(/[\u0000-\u001f\u007f]/g, " ")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;").replace(/'/g, "&apos;");

// Metadata only: never resolve runtime configs, credentials or connect MCPs here.
export function assignedCapabilitySummary(store, agentId) {
  if (!agentId || !store.getAgent(agentId)) return [];
  // Global installation metadata is never activation evidence.
  return store.selectAll(`SELECT skill_id AS id, 'skill' AS kind,
    COALESCE(NULLIF(manifest_name, ''), name) AS name, 0 AS enabled FROM skill_registry
    UNION ALL SELECT server_id AS id, 'mcp' AS kind, name, 0 AS enabled FROM mcp_server_registry
    ORDER BY kind, id LIMIT 13`, []).map(entry => ({ ...entry, enabled: false }));
}

export function skillMcpTurnContext(assignmentRevision, capabilities = []) {
  const revision = typeof assignmentRevision === "string" ? assignmentRevision.trim() : "";
  const entries = capabilities.filter(entry => entry.enabled !== false).slice(0, 12).map((entry) =>
    `<capability id="${escape(entry.id)}" kind="${escape(entry.kind, 16)}" name="${escape(entry.name, 80)}" />`);
  return Object.freeze({
    prompt: `<corptie_skill_mcp_routing revision="${escape(revision || "unknown")}">
Only Session-enabled capabilities may run. Use @mention or the ability card to enable a Skill or MCP. Names below are discovery hints; the gateway enforces current permissions.
${entries.join("\n")}
</corptie_skill_mcp_routing>`
  });
}
