import { BUILTIN_COMPUTER_USE_PROFILE } from "../application/computerUseProfiles.mjs";

// Shared SQL projection only. It never opens credentials or starts an MCP host.
export class McpRegistryReadRepository {
  constructor(store) { this.store = store; }

  list() {
    return this.store.selectAll(`
      SELECT server_id, name, url, transport, command, args_json, cwd, enabled, tool_count, verified_at,
             last_checked_at, last_check_status, last_error_code, observed_tool_names_json,
             source_kind, source_locator, source_revision, package_root, package_hash, descriptor_path,
             config_revision, runtime_profile,
             credential_ref, credential_names_json,
             created_at, updated_at,
             (SELECT COUNT(*) FROM agent_mcp_assignments a WHERE a.server_id = s.server_id) AS assignment_count
      FROM mcp_server_registry s ORDER BY created_at DESC, server_id DESC
    `).map(presentServer);
  }


  defaultEnabledServerIds() {
    return this.store.selectAll(`SELECT server_id FROM mcp_server_registry
      WHERE runtime_profile = ? AND source_kind = 'builtin' AND enabled = 1`, [BUILTIN_COMPUTER_USE_PROFILE])
      .map(row => row.server_id);
  }

  get(serverId) {
    const row = this.store.selectOne(`
      SELECT server_id, name, url, transport, command, args_json, cwd, enabled, tool_count, verified_at,
             last_checked_at, last_check_status, last_error_code, observed_tool_names_json,
             source_kind, source_locator, source_revision, package_root, package_hash, descriptor_path,
             config_revision, runtime_profile,
             credential_ref, credential_names_json,
             created_at, updated_at,
             (SELECT COUNT(*) FROM agent_mcp_assignments a WHERE a.server_id = s.server_id) AS assignment_count
      FROM mcp_server_registry s WHERE server_id = ?
    `, [serverId]);
    return row ? presentServer(row) : null;
  }

}

function presentServer(row) {
  const server = { serverId: row.server_id, name: row.name, url: row.url,
    transport: row.transport, enabled: Boolean(row.enabled), toolCount: row.tool_count,
    command: row.command, args: JSON.parse(row.args_json ?? "[]"), cwd: row.cwd,
    verifiedAt: row.verified_at, assignmentCount: row.assignment_count,
    configRevision: row.config_revision, runtimeProfile: row.runtime_profile ?? null,
    builtin: row.source_kind === "builtin" && row.runtime_profile === BUILTIN_COMPUTER_USE_PROFILE,
    defaultEnabled: row.source_kind === "builtin" && row.runtime_profile === BUILTIN_COMPUTER_USE_PROFILE,
    lastCheckedAt: row.last_checked_at, lastCheckStatus: row.last_check_status,
    lastErrorCode: row.last_error_code, observedToolNames: JSON.parse(row.observed_tool_names_json ?? "[]"),
    sourceKind: row.source_kind, sourceLocator: row.source_locator, sourceRevision: row.source_revision,
    packageRoot: row.package_root, packageHash: row.package_hash, descriptorPath: row.descriptor_path,
    hasCredentials: Boolean(row.credential_ref),
    credentialNames: JSON.parse(row.credential_names_json ?? "[]"),
    createdAt: row.created_at, updatedAt: row.updated_at };
  Object.defineProperty(server, "credentialRef", { value: row.credential_ref, enumerable: false });
  return server;
}

