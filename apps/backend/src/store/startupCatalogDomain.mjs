import { McpRegistryReadRepository } from "./mcpRegistryReadRepository.mjs";
import { BUILTIN_COMPUTER_USE_PROFILE, BUILTIN_COMPUTER_USE_SERVER_ID, COMPUTER_USE_BRIDGE_PROFILE } from "../application/computerUseProfiles.mjs";

export function ensureBuiltinComputerUse(store, config, probe = false) {
  const repository = new McpRegistryReadRepository(store);
  const rows = repository.list();
  const existing = rows.find(s => s.builtin)
    ?? rows.find(s => s.runtimeProfile === COMPUTER_USE_BRIDGE_PROFILE
      && s.name === "Computer Use" && !s.hasCredentials && s.sourceKind === "direct"
      && s.args.some(arg => arg.includes("codex-computer-use-mcp/dist/mcp-server.js")));
  const serverId = existing?.serverId ?? BUILTIN_COMPUTER_USE_SERVER_ID;
  const args = JSON.stringify(config.args);
  if (existing?.builtin && existing.command === config.command && existing.cwd === config.cwd
    && JSON.stringify(existing.args) === args) return existing;
  if (probe) return;
  const now = new Date().toISOString();
  if (existing) {
    store.db.run(`UPDATE mcp_server_registry SET command = ?, args_json = ?, cwd = ?,
      runtime_profile = ?, source_kind = 'builtin', tool_count = 0, verified_at = '',
      last_checked_at = NULL, last_check_status = 'not_checked', last_error_code = NULL,
      observed_tool_names_json = '[]', config_revision = config_revision + 1, updated_at = ?
      WHERE server_id = ?`, [config.command, args, config.cwd, BUILTIN_COMPUTER_USE_PROFILE, now, serverId]);
  } else {
    store.db.run(`INSERT INTO mcp_server_registry
      (server_id, name, url, transport, command, args_json, cwd, enabled, tool_count,
       verified_at, last_check_status, source_kind, runtime_profile, created_at, updated_at)
      VALUES (?, 'Computer Use', '', 'stdio', ?, ?, ?, 1, 0, '', 'not_checked', 'builtin', ?, ?, ?)`,
    [serverId, config.command, args, config.cwd, BUILTIN_COMPUTER_USE_PROFILE, now, now]);
  }
  store.scheduleSave();
  return repository.get(serverId);
}

export function reconcileInterruptedSkillInstallations(store) {
  return store.listPendingInstallOperations().map((operation) =>
      store.advanceInstallOperation(operation.operationId,
        operation.status === "activating" ? "repair_required" : "failed",
        { errorCode: "SKILL_INSTALL_INTERRUPTED" }));
}
