import { assertInstallationRevision } from "../domain/installationReview.mjs";
import { basename, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { McpRegistryReadRepository } from "./mcpRegistryReadRepository.mjs";
import { logError } from "../utils/errorDiagnostics.mjs";

// Each method executes inside one transaction owned by the database Worker.
export class McpRegistryDatabase {
  constructor(store) { this.store = store; }

  credentialMigrationReferences() {
    return [...new Set(this.store.selectAll(`SELECT credential_ref FROM mcp_server_registry
      WHERE credential_ref IS NOT NULL UNION SELECT credential_ref FROM mcp_server_package_versions
      WHERE credential_ref IS NOT NULL UNION SELECT credential_ref FROM agent_mcp_assignments
      WHERE credential_ref IS NOT NULL`).map(row => row.credential_ref))];
  }

  list() { return new McpRegistryReadRepository(this.store).list(); }

  defaultEnabledServerIds() { return new McpRegistryReadRepository(this.store).defaultEnabledServerIds(); }

  get(serverId) { return new McpRegistryReadRepository(this.store).get(serverId); }

  installedForRequest(installRequestId) {
    if (!installRequestId) return null;
    const row = this.store.selectOne(`SELECT server_id FROM mcp_server_registry
      WHERE install_request_id = ?`, [installRequestId]);
    return row ? this.get(row.server_id) : null;
  }

  listPackageVersions(serverId) {
    const current = this.get(serverId);
    if (!current) throw registryError("MCP_SERVER_NOT_FOUND", "MCP Server not found.", 404);
    if (current.sourceKind === "direct") {
      throw registryError("MCP_PACKAGE_REQUIRED", "MCP Server was not installed from a package.", 409);
    }
    const history = this.store.selectAll(`SELECT revision, transport, source_kind, source_locator,
      source_revision, package_hash, credential_ref, credential_names_json, retained_at
      FROM mcp_server_package_versions WHERE server_id = ? ORDER BY revision DESC`, [serverId]);
    return [{ revision: current.configRevision, current: true, transport: current.transport,
      sourceKind: current.sourceKind,
      sourceLocator: current.sourceLocator, sourceRevision: current.sourceRevision,
      packageHash: current.packageHash, credentialNames: current.credentialNames,
      credentialsAvailable: current.hasCredentials, retainedAt: current.updatedAt },
    ...history.map((row) => ({ revision: row.revision, current: false, transport: row.transport,
      sourceKind: row.source_kind, sourceLocator: row.source_locator,
      sourceRevision: row.source_revision, packageHash: row.package_hash,
      credentialNames: JSON.parse(row.credential_names_json),
      credentialsAvailable: Boolean(row.credential_ref), retainedAt: row.retained_at }))];
  }

  enqueueCleanup(kind, target, serverId) {
    this.store.db.run(`INSERT OR IGNORE INTO mcp_cleanup_queue
      (cleanup_kind, target, server_id, created_at) VALUES (?, ?, ?, ?)`,
    [kind, target, serverId, new Date().toISOString()]);
  }

  saveVerified(verified, metadata = {}) {
    const serverId = metadata.serverId ?? `mcp:${randomUUID()}`;
    const now = new Date().toISOString();
    this.store.db.run(`INSERT INTO mcp_server_registry
      (server_id, name, url, transport, command, args_json, cwd,
       enabled, tool_count, verified_at, last_checked_at, last_check_status,
       observed_tool_names_json, source_kind, source_locator, source_revision, package_root,
       package_hash, descriptor_path, credential_ref, credential_names_json, install_request_id,
       created_at, updated_at, runtime_profile, last_error_code)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [serverId, verified.name, verified.url ?? "", verified.transport, verified.command ?? null,
      JSON.stringify(verified.args ?? []), verified.cwd ?? null, metadata.authorizationRequired ? 0 : 1,
      verified.toolCount, metadata.authorizationRequired ? "" : now,
      metadata.authorizationRequired && !metadata.observedAuthFailure ? null : now,
      metadata.authorizationRequired ? "authentication_required" : "available",
      JSON.stringify(verified.toolNames), metadata.sourceKind ?? "direct", metadata.sourceLocator ?? null,
      metadata.sourceRevision ?? null, metadata.packageRoot ?? null, metadata.packageHash ?? null,
      metadata.descriptorPath ?? null, metadata.credentialRef ?? null,
      JSON.stringify(metadata.credentialNames ?? []), metadata.installRequestId ?? null, now, now, verified.runtimeProfile ?? null,
      metadata.observedAuthFailure ? "MCP_AUTHENTICATION_REQUIRED" : null]);
    this.store.scheduleSave();
    if (!metadata.authorizationRequired) this.#recordRuntimeEventBestEffort({ serverId, stage: "tools-list", status: "success",
      toolCount: verified.toolCount });
    return this.get(serverId);
  }

  setEnabled(serverId, enabled) {
    if (typeof enabled !== "boolean") throw registryError("INVALID_INPUT", "enabled must be boolean.", 400);
    const current = this.get(serverId);
    if (!current) throw registryError("MCP_SERVER_NOT_FOUND", "MCP Server not found.", 404);
    if (current.enabled === enabled) return { ...current, idempotentReplay: true };
    this.store.db.run("UPDATE mcp_server_registry SET enabled = ?, updated_at = ? WHERE server_id = ?",
      [enabled ? 1 : 0, new Date().toISOString(), serverId]);
    this.store.scheduleSave();
    return this.get(serverId);
  }

  listForAgent(agentId) {
    if (!this.store.getAgent(agentId)) throw registryError("AGENT_NOT_FOUND", "Agent not found.", 404);
    return this.store.selectAll(
      "SELECT server_id FROM agent_mcp_assignments WHERE agent_id = ? ORDER BY added_at, server_id",
      [agentId]
    ).map((row) => row.server_id);
  }

  assignmentDetailsForAgent(agentId) {
    if (!this.store.getAgent(agentId)) throw registryError("AGENT_NOT_FOUND", "Agent not found.", 404);
    return this.store.selectAll(`SELECT server_id, credential_ref, credential_names_json,
      credential_revision, tool_allowlist_json FROM agent_mcp_assignments
      WHERE agent_id = ? ORDER BY added_at, server_id`,
    [agentId]).map((row) => ({ serverId: row.server_id,
      hasOwnCredentials: Boolean(row.credential_ref),
      credentialNames: JSON.parse(row.credential_names_json),
      credentialRevision: row.credential_revision,
      toolAllowlist: row.tool_allowlist_json === null ? null : JSON.parse(row.tool_allowlist_json) }));
  }

  deletionImpact(serverId) {
    const server = this.get(serverId);
    if (!server) throw registryError("MCP_SERVER_NOT_FOUND", "MCP Server not found.", 404);
    const assignedAgents = this.store.selectAll(`SELECT a.agent_id, a.name
      FROM agent_mcp_assignments link JOIN agents a ON a.agent_id = link.agent_id
      WHERE link.server_id = ? ORDER BY a.name, a.agent_id`, [serverId])
      .map((row) => ({ agentId: row.agent_id, name: row.name }));
    const history = this.store.selectAll(`SELECT package_root, credential_ref
      FROM mcp_server_package_versions WHERE server_id = ?`, [serverId]);
    const legacyCredentials = this.store.selectAll(`SELECT credential_ref
      FROM agent_mcp_assignments WHERE server_id = ? AND credential_ref IS NOT NULL`, [serverId]);
    return {
      serverId, configRevision: server.configRevision,
      canRemove: true,
      blockingCode: null,
      assignedAgents,
      managedPackageCopies: new Set([server.packageRoot,
        ...history.map((row) => row.package_root)].filter(Boolean)).size,
      credentialReferences: new Set([server.credentialRef,
        ...history.map((row) => row.credential_ref),
        ...legacyCredentials.map((row) => row.credential_ref)].filter(Boolean)).size,
      originalSourceWillBeDeleted: false
    };
  }

  recordRuntimeEvent(input) {
    if (!input || !["tools-list", "tool-call"].includes(input.stage)
      || !["success", "failed"].includes(input.status)
      || !this.store.selectOne("SELECT 1 AS present FROM mcp_server_registry WHERE server_id = ?",
        [input.serverId])) return;
    if (input.status === "failed") logError("mcp-registry.runtime-failure", {
      name: "McpRuntimeError", code: input.errorCode, message: "MCP runtime operation failed."
    }, { serverId: input.serverId, providerId: input.providerId, logicalSessionId: input.logicalSessionId,
      bindingId: input.bindingId, stage: input.stage, toolName: input.toolName });
    const safeCode = input.status === "failed"
      ? ["MCP_CONNECTION_FAILED", "MCP_RUNTIME_TIMEOUT", "MCP_TOOLS_EMPTY",
        "MCP_TOOLS_TOO_MANY", "MCP_TOOL_SCHEMA_INVALID", "MCP_TOOL_NAME_CONFLICT",
        "MCP_CREDENTIAL_MISSING", "MCP_TOOL_RESULT_ERROR"].includes(input.errorCode)
        ? input.errorCode : input.stage === "tools-list" ? "MCP_CONNECTION_FAILED" : "MCP_TOOL_CALL_FAILED"
      : null;
    const observedAt = new Date().toISOString();
    if (input.stage === "tools-list") {
      const names = input.toolNames;
      const validNames = Array.isArray(names) && names.length > 0 && names.length <= 256
        && names.length === input.toolCount && new Set(names).size === names.length
        && names.every(name => typeof name === "string" && name.length > 0 && name.length <= 200);
      if (input.status === "success" && validNames) {
        // Observations must not change verified_at/config revision: those are
        // connection-cache inputs and would force another tools/list forever.
        this.store.db.run(`UPDATE mcp_server_registry SET tool_count = ?,
          observed_tool_names_json = ?, last_checked_at = ?, last_check_status = 'available',
          last_error_code = NULL WHERE server_id = ?`,
        [names.length, JSON.stringify(names), observedAt, input.serverId]);
      } else if (input.status === "failed") {
        this.store.db.run(`UPDATE mcp_server_registry SET last_checked_at = ?,
          last_check_status = 'unavailable', last_error_code = ? WHERE server_id = ?`,
        [observedAt, safeCode, input.serverId]);
      }
    }
    this.store.db.run(`INSERT INTO mcp_runtime_events
      (event_id, server_id, agent_id, provider_id, logical_session_id, provider_binding_id,
       stage, status, error_code, tool_name, tool_count, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [`mcp_event:${randomUUID()}`, input.serverId, input.agentId ?? null, input.providerId ?? null,
      input.logicalSessionId ?? null, input.bindingId ?? null, input.stage, input.status,
      safeCode, typeof input.toolName === "string" ? input.toolName.slice(0, 200) : null,
      Number.isSafeInteger(input.toolCount) ? input.toolCount : null, new Date().toISOString()]);
    this.store.db.run(`DELETE FROM mcp_runtime_events WHERE event_id IN (
      SELECT event_id FROM mcp_runtime_events WHERE server_id = ?
      ORDER BY rowid DESC LIMIT -1 OFFSET 200
    )`, [input.serverId]);
    this.store.scheduleSave();
  }

  runtimeEvents(serverId, limit = 50) {
    if (!this.get(serverId)) throw registryError("MCP_SERVER_NOT_FOUND", "MCP Server not found.", 404);
    const bounded = Number.isSafeInteger(limit) ? Math.max(1, Math.min(limit, 100)) : 50;
    return this.store.selectAll(`SELECT event_id, server_id, agent_id, provider_id,
      logical_session_id, provider_binding_id, stage, status, error_code, tool_name,
      tool_count, created_at FROM mcp_runtime_events WHERE server_id = ?
      ORDER BY rowid DESC LIMIT ?`, [serverId, bounded])
      .map((row) => ({ eventId: row.event_id, serverId: row.server_id,
        agentId: row.agent_id, providerId: row.provider_id,
        logicalSessionId: row.logical_session_id, bindingId: row.provider_binding_id,
        stage: row.stage, status: row.status, errorCode: row.error_code,
        toolName: row.tool_name, toolCount: row.tool_count, createdAt: row.created_at }));
  }

  latestRuntimeEvent(serverId, stage, logicalSessionId = null) {
    if (!["tools-list", "tool-call"].includes(stage)) return null;
    const row = logicalSessionId
      ? this.store.selectOne(`SELECT status, error_code, tool_name, tool_count,
        provider_binding_id, created_at FROM mcp_runtime_events
        WHERE server_id = ? AND stage = ? AND logical_session_id = ?
        ORDER BY rowid DESC LIMIT 1`, [serverId, stage, logicalSessionId])
      : this.store.selectOne(`SELECT status, error_code, tool_name, tool_count,
        provider_binding_id, created_at FROM mcp_runtime_events
        WHERE server_id = ? AND stage = ?
        ORDER BY rowid DESC LIMIT 1`, [serverId, stage]);
    return row ? { status: row.status, errorCode: row.error_code,
      toolName: row.tool_name, toolCount: row.tool_count,
      bindingId: row.provider_binding_id, createdAt: row.created_at } : null;
  }

  #prunePackageVersions(serverId) {
    const stale = this.store.selectAll(`SELECT revision, package_root, credential_ref
      FROM mcp_server_package_versions WHERE server_id = ?
      ORDER BY revision DESC LIMIT -1 OFFSET 5`, [serverId]);
    for (const row of stale) {
      this.store.db.run(`DELETE FROM mcp_server_package_versions
        WHERE server_id = ? AND revision = ?`, [serverId, row.revision]);
    }
    for (const path of new Set(stale.map((row) => row.package_root).filter(Boolean))) {
      const remaining = this.store.selectOne(`SELECT 1 AS present FROM mcp_server_registry
        WHERE package_root = ? UNION SELECT 1 FROM mcp_server_package_versions
        WHERE package_root = ? LIMIT 1`, [path, path]);
      if (!remaining) this.enqueueCleanup("package_path", path, serverId);
    }
    for (const ref of new Set(stale.map((row) => row.credential_ref).filter(Boolean))) {
      const remaining = this.store.selectOne(`SELECT 1 AS present FROM mcp_server_registry
        WHERE credential_ref = ? UNION SELECT 1 FROM mcp_server_package_versions
        WHERE credential_ref = ? UNION SELECT 1 FROM agent_mcp_assignments
        WHERE credential_ref = ? LIMIT 1`, [ref, ref, ref]);
      if (!remaining) this.enqueueCleanup("credential_ref", ref, serverId);
    }
  }

  #recordRuntimeEventBestEffort(input) {
    try { this.recordRuntimeEvent(input); }
    catch (error) { logError("mcp-registry.record-runtime-event", error); /* diagnostics must not change an installation or verification result */ }
  }

  cleanupRows(serverId, limit) {
    return serverId
      ? this.store.selectAll(`SELECT cleanup_kind, target, server_id FROM mcp_cleanup_queue
        WHERE server_id = ? ORDER BY attempts, created_at LIMIT ?`, [serverId, limit])
      : this.store.selectAll(`SELECT cleanup_kind, target, server_id FROM mcp_cleanup_queue
        ORDER BY attempts, created_at LIMIT ?`, [limit]);
  }

  packageReferenced(target) {
    return Boolean( this.store.selectOne(`SELECT 1 AS present FROM mcp_server_registry
      WHERE package_root = ? UNION SELECT 1 FROM mcp_server_package_versions
      WHERE package_root = ? LIMIT 1`, [target, target]));
  }

  credentialReferenced(target) {
    return Boolean( this.store.selectOne(`SELECT 1 AS present FROM mcp_server_registry
      WHERE credential_ref = ? UNION SELECT 1 FROM mcp_server_package_versions
      WHERE credential_ref = ? UNION SELECT 1 FROM agent_mcp_assignments
      WHERE credential_ref = ? LIMIT 1`, [target, target, target]));
  }

  finishCleanup(kind, target) {
    this.store.db.run(`DELETE FROM mcp_cleanup_queue
      WHERE cleanup_kind = ? AND target = ?`, [kind, target]);
  }

  retryCleanup(kind, target) {
    this.store.db.run(`UPDATE mcp_cleanup_queue SET attempts = attempts + 1
      WHERE cleanup_kind = ? AND target = ?`, [kind, target]);
  }

  cleanupCount(serverId) {
    return serverId
      ? this.store.selectOne(`SELECT COUNT(*) AS count FROM mcp_cleanup_queue WHERE server_id = ?`, [serverId]).count
      : this.store.selectOne("SELECT COUNT(*) AS count FROM mcp_cleanup_queue").count;
  }

  retainedVersion(serverId, revision) {
    return this.store.selectOne(`SELECT * FROM mcp_server_package_versions
      WHERE server_id = ? AND revision = ?`, [serverId, revision]);
  }

  replacePackage({serverId, current, verified, source, credentialRef, credentialNames, retireCredential, now}) {
    this.store.db.run(`INSERT OR IGNORE INTO mcp_server_package_versions
      (server_id, revision, name, url, transport, command, args_json, cwd,
       tool_count, verified_at, source_kind, source_locator, source_revision,
       package_root, package_hash, descriptor_path, credential_ref, credential_names_json, retained_at)
      SELECT server_id, config_revision, name, url, transport, command, args_json, cwd,
             tool_count, verified_at, source_kind, source_locator, source_revision,
             package_root, package_hash, descriptor_path, credential_ref, credential_names_json, ?
      FROM mcp_server_registry WHERE server_id = ?`, [now, serverId]);
    this.store.db.run(`UPDATE mcp_server_registry SET name = ?, url = ?, transport = ?,
      command = ?, args_json = ?, cwd = ?, tool_count = ?, verified_at = ?,
      last_checked_at = ?, last_check_status = 'available', last_error_code = NULL,
      observed_tool_names_json = ?, source_kind = ?, source_locator = ?, source_revision = ?,
      package_root = ?, package_hash = ?, descriptor_path = ?, credential_ref = ?,
      credential_names_json = ?, config_revision = config_revision + 1, updated_at = ?
      WHERE server_id = ? AND config_revision = ?`,
    [verified.name, verified.url ?? "", verified.transport, verified.command ?? null,
      JSON.stringify(verified.args ?? []), verified.cwd ?? null, verified.toolCount,
      now, now, JSON.stringify(verified.toolNames), source.kind, source.locator,
      source.revision, source.root, source.hash, source.descriptorPath, credentialRef,
      JSON.stringify(credentialNames),
      now, serverId, current.configRevision]);
    if (this.store.db.getRowsModified() !== 1) {
      throw registryError("MCP_CONFIG_STALE", "MCP Server configuration changed during verification.", 409);
    }
    if (retireCredential && current.credentialRef) {
      this.store.db.run(`UPDATE mcp_server_package_versions SET credential_ref = NULL
        WHERE server_id = ? AND credential_ref = ?`, [serverId, current.credentialRef]);
      this.enqueueCleanup("credential_ref", current.credentialRef, serverId);
    }
    this.#prunePackageVersions(serverId);
  }

  replaceConfig({serverId, current, verified, credentialRef, credentialNames, now}) {
    this.store.db.run(`UPDATE mcp_server_registry SET name = ?, url = ?, transport = ?,
      command = ?, args_json = ?, cwd = ?, tool_count = ?, verified_at = ?,
      last_checked_at = ?, last_check_status = 'available', last_error_code = NULL,
      observed_tool_names_json = ?, credential_ref = ?, credential_names_json = ?,
      config_revision = config_revision + 1, runtime_profile = ?,
      updated_at = ? WHERE server_id = ? AND config_revision = ?`,
    [verified.name, verified.url ?? "", verified.transport, verified.command ?? null,
      JSON.stringify(verified.args ?? []), verified.cwd ?? null, verified.toolCount,
      now, now, JSON.stringify(verified.toolNames), credentialRef,
      JSON.stringify(credentialNames),
      verified.runtimeProfile ?? null, now, serverId, current.configRevision]);
    if (this.store.db.getRowsModified() !== 1) {
      throw registryError("MCP_CONFIG_STALE", "MCP Server configuration changed during verification.", 409);
    }
    // Completing a never-verified pending installation makes the resource
    // available. Session activation remains entirely user controlled.
    if (current.verifiedAt === "" && current.lastCheckStatus === "authentication_required") {
      this.store.db.run("UPDATE mcp_server_registry SET enabled = 1 WHERE server_id = ?", [serverId]);
    }
    if (current.credentialRef && current.credentialRef !== credentialRef) {
      this.enqueueCleanup("credential_ref", current.credentialRef, serverId);
    }
  }

  assignment(agentId, serverId) {
    return this.store.selectOne(`SELECT credential_ref, credential_names_json,
      credential_revision, tool_allowlist_json
      FROM agent_mcp_assignments WHERE agent_id = ? AND server_id = ?`, [agentId, serverId]);
  }

  updateAssignment({agentId, serverId, assigned, existing, credentialRef, credentialNames, toolAllowlistJson, replacement, configRevision}) {
    const active = this.assignment(agentId, serverId);
    if (this.get(serverId)?.configRevision !== configRevision || JSON.stringify(active ?? null) !== JSON.stringify(existing ?? null)) {
      throw registryError("MCP_CONFIG_STALE", "MCP assignment changed during configuration.", 409);
    }
    if (!assigned) {
      this.store.db.run("DELETE FROM agent_mcp_assignments WHERE agent_id = ? AND server_id = ?",
        [agentId, serverId]);
    } else if (!existing) {
      this.store.db.run(`INSERT INTO agent_mcp_assignments
        (agent_id, server_id, added_at, credential_ref, credential_names_json,
         credential_revision, tool_allowlist_json)
        VALUES (?, ?, ?, ?, ?, ?, ?)`, [agentId, serverId, new Date().toISOString(),
          credentialRef, JSON.stringify(credentialNames), replacement ? 1 : 0,
          toolAllowlistJson]);
    } else {
      this.store.db.run(`UPDATE agent_mcp_assignments SET credential_ref = ?,
        credential_names_json = ?, credential_revision = credential_revision + ?,
        tool_allowlist_json = ?
        WHERE agent_id = ? AND server_id = ?`,
      [credentialRef, JSON.stringify(credentialNames),
        credentialRef !== existing.credential_ref ? 1 : 0,
        toolAllowlistJson, agentId, serverId]);
    }
    if (existing?.credential_ref && existing.credential_ref !== credentialRef) {
      this.enqueueCleanup("credential_ref", existing.credential_ref, serverId);
    }
  }

  #checkRevision(serverId, revision) {
    if (revision !== undefined && this.get(serverId)?.configRevision !== revision)
      throw registryError("MCP_CONFIG_STALE", "Configuration changed during check.", 409);
  }

  recordCheckSuccess(serverId, checkedAt, verified, revision) {
    this.#checkRevision(serverId, revision);
    this.store.db.run(`UPDATE mcp_server_registry SET
      tool_count = ?, verified_at = ?, last_checked_at = ?, last_check_status = 'available',
      last_error_code = NULL, observed_tool_names_json = ? WHERE server_id = ?`,
    [verified.toolCount, checkedAt, checkedAt, JSON.stringify(verified.toolNames), serverId]);
    this.#recordRuntimeEventBestEffort({ serverId, stage: "tools-list", status: "success",
      toolCount: verified.toolCount });
  }

  recordCheckFailure(serverId, checkedAt, safeCode, revision) {
    this.#checkRevision(serverId, revision);
    this.store.db.run(`UPDATE mcp_server_registry SET
      last_checked_at = ?, last_check_status = 'unavailable', last_error_code = ?
      WHERE server_id = ?`,
    [checkedAt, safeCode, serverId]);
    this.#recordRuntimeEventBestEffort({ serverId, stage: "tools-list", status: "failed",
      errorCode: safeCode });
  }

  remove(serverId, packageRoot, expectedRevision) {
    const server = this.get(serverId);
    if (!server) return false;
    if (server.builtin) throw registryError("MCP_BUILTIN_REQUIRED", "Built-in Computer Use can be disabled, but not uninstalled.", 409);
    if (expectedRevision !== undefined) assertInstallationRevision(expectedRevision,server,this.deletionImpact(serverId));
    const history = this.store.selectAll(`SELECT package_root, credential_ref
      FROM mcp_server_package_versions WHERE server_id = ?`, [serverId]);
    const packagePaths = [...new Set([server.packageRoot, ...history.map((row) => row.package_root)]
      .filter(Boolean))];
    for (const path of packagePaths) assertManagedPackagePath(packageRoot, serverId, path);
    const credentialRefs = [...new Set([server.credentialRef,
      ...history.map((row) => row.credential_ref)].filter(Boolean))];
    const legacyCredentials = this.store.selectAll(`SELECT credential_ref
      FROM agent_mcp_assignments WHERE server_id = ? AND credential_ref IS NOT NULL`, [serverId]);
    this.store.db.run("DELETE FROM agent_mcp_assignments WHERE server_id = ?", [serverId]);
    this.store.db.run("DELETE FROM mcp_server_registry WHERE server_id = ?", [serverId]);
    // The cleanup worker checks all remaining installation/history/legacy
    // references before removing a secret shared with another installation.
    for (const row of legacyCredentials) this.enqueueCleanup("credential_ref", row.credential_ref, serverId);
    for (const path of packagePaths) this.enqueueCleanup("package_path", path, serverId);
    for (const ref of credentialRefs) this.enqueueCleanup("credential_ref", ref, serverId);
    return true;
  }

  enabledServerRows() {
    return this.store.selectAll(`
      SELECT server_id, name, url, transport, command, args_json, cwd, runtime_profile,
             verified_at, credential_ref, NULL AS assignment_credential_ref,
             NULL AS tool_allowlist_json
      FROM mcp_server_registry WHERE enabled = 1 ORDER BY server_id
    `);
  }

  installationRevisionRows() {
    return this.store.selectAll(`
      SELECT server_id, url, transport, command, args_json, cwd, enabled,
             updated_at, verified_at, credential_ref
      FROM mcp_server_registry ORDER BY server_id
    `);
  }

  agentServerRows(agentId) {
    return this.store.selectAll(`
      SELECT s.server_id, s.name, s.url, s.transport, s.command, s.args_json, s.cwd, s.runtime_profile,
             s.verified_at, s.credential_ref, a.credential_ref AS assignment_credential_ref,
             a.credential_revision, a.tool_allowlist_json
      FROM mcp_server_registry s
      JOIN agent_mcp_assignments a ON a.server_id = s.server_id
      WHERE a.agent_id = ? AND s.enabled = 1 ORDER BY s.server_id
    `, [agentId]);
  }

  agentRevisionRows(agentId) {
    return this.store.selectAll(`
      SELECT s.server_id, s.url, s.transport, s.command, s.args_json, s.cwd, s.enabled,
             s.updated_at, s.verified_at, s.credential_ref,
             a.credential_ref AS assignment_credential_ref, a.credential_revision,
             a.tool_allowlist_json
      FROM mcp_server_registry s JOIN agent_mcp_assignments a ON a.server_id = s.server_id
      WHERE a.agent_id = ? ORDER BY s.server_id
    `, [agentId]);
  }
}

function assertManagedPackagePath(root, serverId, path) {
  const name = basename(path);
  const identity = serverId.slice(4);
  if (resolve(path) !== join(root, name)
    || (name !== identity && !new RegExp(`^${identity}-v[1-9][0-9]*-[a-f0-9-]{36}$`).test(name))) {
    throw registryError("MCP_PACKAGE_LOCATION_INVALID", "Managed MCP package location is invalid.", 409);
  }
}

function registryError(code, message, statusCode) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
}
