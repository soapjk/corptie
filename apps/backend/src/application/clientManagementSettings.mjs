import { gatewayFolders } from "./windowsGatewayWorkspaces.mjs";
import { DesktopSettings } from "./desktopSettings.mjs";
import { createHash } from "node:crypto";
import { builtinRoleAvatarId } from "../domain/builtinRoleAvatar.mjs";
import { validateEntityName } from "../domain/projectTaskValidation.mjs";
import { deviceError } from "./clientDeviceAuthority.mjs";
import { knowledgeCommand } from "./knowledgeCommandPort.mjs";

const invalid = () => { throw deviceError("INVALID_SETTINGS_INPUT", 400); };
const fields = (input, allowed) => {
  if (!input || typeof input !== "object" || Array.isArray(input)
    || Object.keys(input).some(key => !allowed.includes(key))) invalid();
};
const text = (value, limit = 512) => {
  if (typeof value !== "string" || value.length > limit || value.includes("\0")) invalid();
  return value;
};
const key = value => {
  if (!text(value).trim() || /[\/\\\x00-\x1f]/.test(value) || value === "." || value === "..") invalid();
  return value;
};
function ids(values) {
  if (!Array.isArray(values) || values.length > 1024) invalid();
  return [...new Set(values.map(key))].sort();
}
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const botSummary = bot => ({
  id: bot.id, name: bot.name, enabled: bot.enabled === true, running: bot.runtime === "running",
  connected: bot.connectionStatus === "connected"
});

const profileNames = ["codex", "choiceParser", "pty"];
const proxyKeys = ["httpProxy", "httpsProxy", "allProxy", "noProxy"];
function safeProxyField(field, value) {
  if (typeof value !== "string" || value.length > 2048) return false;
  if (!value) return true;
  if (field === "noProxy") return /^[\w.,:\-\[\]*/ ]+$/.test(value);
  if (!/^(?:https?|socks5h?|socks4a?):\/\/(?:[\w.-]+|\[[\da-f:]+\])(?::\d+)?\/?$/i.test(value)) return false;
  try { return Boolean(new URL(value).hostname); } catch { return false; }
}

function proxyView(id, profile) {
  const value = { id, enabled: profile.enabled === true };
  for (const field of proxyKeys) {
    const raw = profile[field] ?? "";
    if (safeProxyField(field, raw)) value[field] = raw;
  }
  return { ...value, revision: digest(value) };
}

// Only named user-facing settings leave the paired boundary. Raw settings, tool
// definitions, credentials, local paths and runtime diagnostics stay on the host.
export class ClientManagementSettings {
  constructor({ store, settings, gateway, mcp, skills, backgroundAgentService, assistantService, proxyChanged, emit }) {
    this.desktop = new DesktopSettings({store, settings, gateway, mcp, skills, backgroundAgentService, assistantService, emit});
    Object.assign(this, { store, settings, gateway, mcp, proxyChanged, emit });
  }

  async read(path, query, localMemory = false) {
    const [section, id] = path;
    if (id != null) key(id);
    if (query.size && section !== "memory") invalid();
    if (path.length === 2 && section === "roles") {
      const role = await this.store.getRole(id);
      if (!role) throw deviceError("ROLE_NOT_FOUND", 404);
      const [skillIds, mcpIds] = await Promise.all([
        this.store.listRegistrySkillIdsForAgent(id), this.mcp.listForAgent(id)
      ]);
      return { id, name: role.name, description: role.description, systemPrompt: role.systemPrompt,
        updatedAt: role.updatedAt, skillIds, mcpIds,
        ...(builtinRoleAvatarId(role.avatarPath) && { avatarReference: role.avatarPath }) };
    }
    if (path.length === 2 && section === "memory") {
      if (!localMemory) throw deviceError("LOCAL_USER_REQUIRED", 403);
      if (query.size) invalid();
      const { memory, audit } = await this.store.readUserMemoryDetail(id);
      if (memory.id !== id || memory.revoked_at) throw deviceError("MEMORY_VERSION_CONFLICT", 409);
      // Keep raw audit snapshots, author IDs, routing details and source payloads on the host.
      return { id, version: memory.version, history: audit.filter(a => a.memoryId === id).map(a => ({
        id: a.id, action: a.action, createdAt: a.createdAt,
        ...(a.action === "consolidate" && a.after?.id === id && memory.promotion_status === "active" &&
          memory.version === a.after.version && { canUndoMerge: true }),
        ...(a.before && a.before.id === id && !a.before.revoked_at && typeof a.before.content === "string"
          && ["update", "rollback"].includes(a.action) && { previousContent: a.before.content })
      })) };
    }
    if (path.length !== 1) invalid();
    switch (section) {
      case "proxy": {
        const profiles = this.settings.settings().agentProxy;
        return profileNames.filter(name => profiles[name]).map(name => proxyView(name, profiles[name]));
      }
      case "gateway":
        return { bots: (await this.gateway.listBots()).map(bot => ({
          ...botSummary(bot), ...(localMemory && { pairing: this.desktop.pairing(bot) })
        })),
          ...(localMemory && {folders:gatewayFolders(this.settings)}),
          trustedWorkspaceCount: this.settings.settings().gateway?.trustedWorkspaces?.length ?? 0 };
      case "mcps":
        return (await this.mcp.list()).map(item => ({ id: item.serverId, name: item.name, enabled: item.enabled === true }));
      case "memory":
        return this.memoryPage(query, localMemory);
      case "memory-jobs":
        return (await this.store.readUserMemoryJobs()).map(row => ({
          id: row.session_id, status: row.state, updatedAt: row.updated_at
        }));
      default: throw deviceError("ROUTE_NOT_AVAILABLE", 404);
    }
  }

  async memoryPage(query, localMemory = false) {
    const allowed = ["query", "roleId", "cursor", "status"];
    if (localMemory) allowed.push("ownerType", "ownerId", "kind", "trustLevel");
    for (const field of query.keys()) {
      if (!allowed.includes(field) || query.getAll(field).length !== 1) invalid();
    }
    const ownerType = query.get("ownerType"), kind = query.get("kind"), trustLevel = query.get("trustLevel");
    if (query.has("ownerId") !== query.has("ownerType") ||
      (ownerType != null && (query.has("roleId") || !["global","project","workerSession","agent"].includes(ownerType)))) invalid();
    if (kind != null && !["fact","lesson","procedure","preference","feedback","dev_experience","skill","episodic"].includes(kind)) invalid();
    if (trustLevel != null && !["trusted","untrusted"].includes(trustLevel)) invalid();
    const status = query.get("status") ?? "active";
    if (!["active", "candidate"].includes(status) && !(localMemory && status === "revoked")) invalid();
    let cursor = null;
    if (query.has("cursor")) {
      try {
        const parsed = JSON.parse(Buffer.from(text(query.get("cursor"), 2048), "base64url").toString());
        cursor = { updatedAt: text(parsed.updatedAt, 64), id: key(parsed.id) };
        if (!cursor.updatedAt) invalid();
      } catch { invalid(); }
    }
    const page = await this.store.readUserMemoryPage({
      ...(ownerType ? { ownerType, ownerId: key(query.get("ownerId")) }
        : query.has("roleId") ? { ownerType: "agent", ownerId: key(query.get("roleId")) } : { global: true }),
      ...(kind && { kind }), ...(trustLevel && { trustLevel }),
      ...(status === "revoked" ? { status: "active", revokedOnly: true } : { status }), ...(status === "candidate" && { sourceType: "extracted" }),
      query: text(query.get("query") ?? "", 256).trim(), cursor, limit: 50
    });
    return { items: page.items.map(row => ({
      id: row.id, ownerType: row.owner_type, content: row.content, kind: row.kind, version: row.version,
      ...(localMemory && { ownerId: row.owner_id, trustLevel: row.trust_level, sourceType: row.source_type,
        ...(row.revoked_at && { revoked: true }) }),
      reviewable: row.source_type === "extracted" && row.promotion_status === "candidate"
    })), nextCursor: page.nextCursor ? Buffer.from(JSON.stringify(page.nextCursor)).toString("base64url") : null };
  }

  async write(path, input, deviceId, revalidate, localMemory = false) {
    const [section, id, action, server] = path;
    path.slice(1).forEach(key);
    if (section === "local") {
      if (!localMemory || path.length !== 2) throw deviceError("CAPABILITY_UNSUPPORTED",403);
      return this.desktop.run(id,input,deviceId,revalidate);
    }
    if (section === "roles" && path.length <= 2) return this.saveRole(id, input, deviceId);
    if (section === "roles" && path.length === 3 && action === "delete") {
      fields(input, ["expectedUpdatedAt"]);
      await this.store.deleteRole(id, key(input.expectedUpdatedAt));
      this.emit("AgentChanged", { action: "deleted", entity: { agentId: id } });
      return { id };
    }
    if (section === "memory" && path.length === 3 && action === "merge") {
      if (!localMemory) throw deviceError("LOCAL_USER_REQUIRED", 403);
      fields(input, ["sources","content","requestId","confirmed"]);
      if (input.confirmed !== true || !Array.isArray(input.sources) || input.sources.length < 2 || input.sources.length > 20 ||
          !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(key(input.requestId))) invalid();
      const memoryIds = input.sources.map(item => {
        fields(item, ["id","expectedVersion"]);
        if (!Number.isSafeInteger(item.expectedVersion) || item.expectedVersion < 1) invalid();
        return key(item.id);
      });
      const content = text(input.content,32768).trim();
      if (new Set(memoryIds).size !== memoryIds.length || memoryIds[0] !== id || !content) invalid();
      revalidate();
      const { memory } = await knowledgeCommand(this.store, "memoryLifecycleConsolidate", [{
        memoryIds, content, expectedVersions: input.sources.map(item => item.expectedVersion), actorId:"user:device:" + deviceId
      }], {operationId:"memory-merge:"+input.requestId});
      return { id:memory.id };
    }
    if (section === "memory" && (path.length === 1 || (path.length === 3 && ["rollback","undo-merge","restore"].includes(action)))) {
      if (!localMemory) throw deviceError("LOCAL_USER_REQUIRED", 403);
      const actorId = "user:device:" + deviceId;
      if (path.length === 1) {
        fields(input, ["ownerType", "ownerId", "kind", "content", "sourceSessionId", "requestId"]);
        const {requestId, ownerType, ownerId, kind, sourceSessionId} = input;
        if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(key(requestId)) ||
            !["global","agent","workerSession","project"].includes(ownerType) ||
            !["fact","procedure","lesson","feedback","dev_experience","preference","episodic"].includes(kind) ||
            (ownerType === "workerSession") !== (sourceSessionId != null)) invalid();
        const content = text(input.content,32768).trim();
        if (!content || (ownerType === "global" && ownerId !== "user:local")) invalid();
        const values = { ownerType, ownerId:key(ownerId), kind, content, ...(sourceSessionId != null && {sourceSessionId:key(sourceSessionId)}) };
        revalidate();
        const record = await knowledgeCommand(this.store, "createUserMemoryRecord", [values,{actorId}], {operationId:"memory:"+requestId});
        return {id:record.id};
      }
      fields(input, action === "restore" ? ["expectedVersion","confirmed"] : ["expectedVersion", "auditId", "confirmed"]);
      if (input.confirmed !== true || !Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1) invalid();
      const context = {actorId,memoryId:id,expectedVersion:input.expectedVersion};
      revalidate();
      if (action === "restore") {
        const { memory } = await knowledgeCommand(this.store, "setUserMemoryRevoked", [id, "restore", {}, context]);
        if (memory.id !== id || memory.revoked_at) throw deviceError("MEMORY_VERSION_CONFLICT",409);
        return {id};
      }
      const restored = action === "undo-merge" ?
        await knowledgeCommand(this.store,"memoryLifecycleRollbackConsolidation",[key(input.auditId),actorId,context]) :
        await knowledgeCommand(this.store,"rollbackUserMemoryAudit",[key(input.auditId),context]);
      if (restored.id !== id) throw deviceError("MEMORY_VERSION_CONFLICT",409);
      return {id};
    }
    if (section === "memory" && path.length === 2) {
      fields(input, ["action", "expectedVersion", "content"]);
      const { expectedVersion } = input;
      if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) invalid();
      const context = { actorId: "user:device:" + deviceId, expectedVersion };
      switch (input.action) {
        case "confirm":
        case "reject":
          await knowledgeCommand(this.store, "reviewUserMemoryRecord", [id, { action: input.action, expectedVersion }, context]);
          break;
        case "revoke": await knowledgeCommand(this.store, "setUserMemoryRevoked", [id, "revoke", {}, context]); break;
        case "edit":
          if (!text(input.content, 32768).trim()) invalid();
          await knowledgeCommand(this.store, "updateUserMemoryRecord", [id, { content: input.content }, context]);
          break;
        default: invalid();
      }
      return { id };
    }
    if (section === "proxy" && path.length === 1) return this.saveProxy(input);

    fields(input, ["enabled"]);
    if (typeof input.enabled !== "boolean") invalid();
    const { enabled } = input;
    if (section === "gateway" && path.length === 2) {
      const bot = await this.gateway.updateBot(id, { enabled });
      if (!bot) throw deviceError("BOT_NOT_FOUND", 404);
      this.emit("FeishuBotUpdated", { bot });
      return botSummary(bot);
    }
    if (section === "mcps" && path.length === 2) {
      const entity = await this.mcp.setEnabled(id, enabled);
      if (!entity) throw deviceError("MCP_SERVER_NOT_FOUND", 404);
      this.emit("McpServerChanged", { action: enabled ? "enabled" : "disabled", entity });
      return { id };
    }
    if (section === "roles" && action === "mcps" && path.length === 4) {
      if (!enabled) {
        const assignments = await this.mcp.assignmentDetailsForAgent(id);
        if (assignments.some(item => item.serverId === server && item.hasOwnCredentials)) {
          throw deviceError("MCP_CREDENTIALS_MANAGED_ON_HOST", 409);
        }
        revalidate();
      }
      const entity = await this.mcp.setAssignment(id, server, enabled);
      if (entity.changed !== false) this.emit("McpAssignmentChanged", { action: enabled ? "assigned" : "unassigned", entity });
      return { id: server };
    }
    throw deviceError("REQUEST_NOT_ALLOWED", 405);
  }

  async saveRole(id, input, deviceId) {
    fields(input, ["name", "description", "systemPrompt", "skillIds", "avatarReference", "requestId",
      ...(id ? ["expectedUpdatedAt", "expectedSkillIds"] : [])]);
    if (!/^[\w-]{8,128}$/.test(text(input.requestId))) invalid();
    const draft = { name: validateEntityName(text(input.name), "name", "Role"),
      description: text(input.description, 8192), systemPrompt: text(input.systemPrompt, 65536) };
    if (input.avatarReference !== undefined) {
      if (!builtinRoleAvatarId(input.avatarReference)) invalid();
      draft.avatarPath = input.avatarReference;
    }
    const skills = ids(input.skillIds);
    if (id) {
      const previous = ids(input.expectedSkillIds);
      await this.store.updateRoleWithRegistrySkills(id, draft,
        JSON.stringify(previous) === JSON.stringify(skills) ? null : skills,
        { updatedAt: key(input.expectedUpdatedAt), skillIds: previous });
      this.emit("AgentChanged", { action: "updated", entity: { agentId: id } });
      return { id };
    }
    const { role, replayed } = await this.store.createRoleWithRegistrySkillsIdempotently(draft, skills, {
      idempotencyKey: "device-role:" + digest([deviceId, input.requestId]),
      requestHash: digest([draft, skills]), requestId: input.requestId, deviceId
    });
    if (!replayed) this.emit("AgentChanged", { action: "created", entity: { agentId: role.roleId } });
    return { id: role.roleId };
  }

  async saveProxy(input) {
    fields(input, ["id", "enabled", "revision", ...proxyKeys]);
    const profiles = this.settings.settings().agentProxy;
    const { id, enabled } = input;
    if (!profileNames.includes(id) || !profiles[id] || typeof enabled !== "boolean") invalid();
    const previous = proxyView(id, profiles[id]);
    if (input.revision !== previous.revision) throw deviceError("PROXY_CHANGED", 409);
    const next = { ...profiles[id], enabled };
    for (const field of proxyKeys) {
      if (!Object.hasOwn(input, field)) continue;
      if (!Object.hasOwn(previous, field) || !safeProxyField(field, input[field])) throw deviceError("PROXY_INVALID", 400);
      next[field] = input[field];
    }
    if (previous.revision === proxyView(id, next).revision) return previous;
    const saved = await this.settings.updateSettings({ agentProxy: { ...profiles, [id]: next } });
    if (id === "codex") await this.proxyChanged();
    return proxyView(id, saved.agentProxy[id]);
  }
}
