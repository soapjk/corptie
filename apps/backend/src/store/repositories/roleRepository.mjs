import { defaultRoleAvatarReference, randomRoleAvatarReference, validateRoleAvatarReference } from "../../domain/builtinRoleAvatar.mjs";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { resolveAgentWorkDir } from "../../runtime/agentWorkDir.mjs";
import { createdAtFromOrNow } from "../../utils/timestamps.mjs";
import { parseJson } from "../storedJson.mjs";
// Role persistence and skill assignment reuse the existing agents tables and Store connection.
export class RoleRepository {
  constructor({ getDatabase, environmentName, selectAll, selectOne, scheduleSave, getRegistrySkill, listRegistrySkillIdsForAgent, recordSkillRuntimeEvent, runInTransaction }) {
    this.getDatabase = getDatabase;
    this.environmentName = environmentName;
    this.selectAll = selectAll;
    this.selectOne = selectOne;
    this.scheduleSave = scheduleSave;
    this.getRegistrySkill = getRegistrySkill;
    this.listRegistrySkillIdsForAgent = listRegistrySkillIdsForAgent;
    this.recordSkillRuntimeEvent = recordSkillRuntimeEvent;
    this.runInTransaction = runInTransaction ?? (() => { throw new Error("RoleRepository requires the Store transaction coordinator."); });
  }

  get db() { return this.getDatabase(); }

  createRoleWithRegistrySkills(agentInput, skillIds = []) {
    return this.runInTransaction(() => {
      const normalized = this.#validateRegistrySkillIds(skillIds);
        const agent = this.createRole(agentInput);
        this.#replaceAgentRegistrySkills(agent.roleId, normalized);
        this.#recordSkillAssignmentDelta(agent.roleId, [], normalized);
        this.scheduleSave();
        return agent;
    });
  }

  createRoleWithRegistrySkillsIdempotently(agentInput, skillIds = [], request = {}) {
    return this.runInTransaction(() => {
      const normalized = this.#validateRegistrySkillIds(skillIds);
      const idempotencyKey = String(request.idempotencyKey ?? "").trim();
      const requestHash = String(request.requestHash ?? "").trim();
      const requestId = String(request.requestId ?? "").trim();
      if (!idempotencyKey || !requestHash || !requestId) {
        const error = new Error("Agent creation idempotency metadata is required.");
        error.code = "INVALID_INPUT";
        throw error;
      }

        const existing = this.selectOne(
          `SELECT idempotency_key, request_hash, agent_id, request_id, device_id, created_at
           FROM agent_creation_requests WHERE idempotency_key = ?`,
          [idempotencyKey]
        );
        if (existing) {
          if (existing.request_hash !== requestHash) {
            const error = new Error("Idempotency key was already used for different Agent creation parameters.");
            error.code = "IDEMPOTENCY_CONFLICT";
            error.statusCode = 409;
            error.existingRequestId = existing.request_id;
            throw error;
          }
          const agent = this.getRole(existing.agent_id);
          if (!agent) {
            const error = new Error("The Agent created by this idempotency key no longer exists.");
            error.code = "IDEMPOTENCY_RESOURCE_GONE";
            error.existingRequestId = existing.request_id;
            throw error;
          }
          return { role: agent, replayed: true, originalRequestId: existing.request_id };
        }

        const agent = this.createRole(agentInput);
        this.#replaceAgentRegistrySkills(agent.roleId, normalized);
        this.#recordSkillAssignmentDelta(agent.roleId, [], normalized);
        this.db.run(
          `INSERT INTO agent_creation_requests (
             idempotency_key, request_hash, agent_id, request_id, device_id, created_at
           ) VALUES (?, ?, ?, ?, ?, ?)`,
          [
            idempotencyKey,
            requestHash,
            agent.roleId,
            requestId,
            typeof request.deviceId === "string" && request.deviceId.trim() ? request.deviceId.trim() : null,
            createdAtFromOrNow()
          ]
        );
        this.scheduleSave();
        return { role: agent, replayed: false, originalRequestId: requestId };
    });
  }

  updateRoleWithRegistrySkills(agentId, agentInput, skillIds, expected = null) {
    return this.runInTransaction(() => {
      const normalized = skillIds == null ? null : this.#validateRegistrySkillIds(skillIds);
      const previous = normalized ? this.listRegistrySkillIdsForAgent(agentId) : null;
      if (expected && normalized && JSON.stringify([...previous].sort()) !== JSON.stringify(expected.skillIds)) {
        throw Object.assign(new Error("Role skills changed."), { code: "ROLE_CHANGED", statusCode: 409 });
      }
      const agent = this.updateRole(agentId, agentInput, expected?.updatedAt);
      if (!agent) {
        const error = new Error(`Agent not found: ${agentId}`);
        error.code = "AGENT_NOT_FOUND";
        error.statusCode = 404;
        throw error;
      }
      if (normalized) this.#replaceAgentRegistrySkills(agentId, normalized);
      if (normalized) this.#recordSkillAssignmentDelta(agentId, previous, normalized);
      this.scheduleSave();
      return agent;
    });
  }

  setRoleRegistrySkills(agentId, skillIds = []) {
    return this.runInTransaction(() => {
      const normalized = this.#validateRegistrySkillIds(skillIds);
      const previous = this.listRegistrySkillIdsForAgent(agentId);
      if (!this.getRole(agentId)) {
        const error = new Error(`Agent not found: ${agentId}`);
        error.code = "AGENT_NOT_FOUND";
        error.statusCode = 404;
        throw error;
      }
        this.#replaceAgentRegistrySkills(agentId, normalized);
        this.#recordSkillAssignmentDelta(agentId, previous, normalized);

      this.scheduleSave();
      return normalized;
    });
  }

  #recordSkillAssignmentDelta(agentId, previous = [], next = []) {
    const before = new Set(previous);
    const after = new Set(next);
    for (const skillId of after) {
      if (before.has(skillId)) continue;
      this.recordSkillRuntimeEvent({
        stage: "assignment",
        status: "success",
        skillId,
        agentId,
        reason: "Skill assigned to Agent."
      });
    }
    for (const skillId of before) {
      if (after.has(skillId)) continue;
      this.recordSkillRuntimeEvent({
        stage: "assignment",
        status: "denied",
        skillId,
        agentId,
        reason: "Skill assignment removed from Agent."
      });
    }
  }

  #validateRegistrySkillIds(skillIds) {
    const normalized = [...new Set((skillIds ?? []).map((id) => String(id).trim()).filter(Boolean))];
    const missing = normalized.filter((skillId) => !this.getRegistrySkill(skillId));
    if (missing.length > 0) {
      const error = new Error(`Skill not found: ${missing.join(", ")}`);
      error.code = "SKILL_NOT_FOUND";
      throw error;
    }
    return normalized;
  }

  #replaceAgentRegistrySkills(agentId, skillIds) {
    const now = createdAtFromOrNow();
    this.db.run(`DELETE FROM agent_skill_links WHERE agent_id = ?`, [agentId]);
    for (const skillId of skillIds) {
      this.db.run(
        `INSERT INTO agent_skill_links (agent_id, skill_id, added_at) VALUES (?, ?, ?)`,
        [agentId, skillId, now]
      );
    }
    this.db.run(`DELETE FROM hub_intent_cache WHERE agent_id = ?`, [agentId]);
  }

  listRoles() {
    return this.selectAll(`SELECT * FROM agents ORDER BY created_at ASC`).map(roleFromRow);
  }

  getRole(agentId) {
    const row = this.selectOne(`SELECT * FROM agents WHERE agent_id = ?`, [agentId]);
    return row ? roleFromRow(row) : null;
  }

  migrateAgentAvailability() {
    return this.runInTransaction(() => {
      const migrationId = "agent-always-available-v1";
      if (this.selectOne("SELECT migration_id FROM data_migrations WHERE migration_id = ?", [migrationId])) {
        return [];
      }
      const affected = this.selectAll(
        `SELECT agent_id FROM agents WHERE status <> 'available'`
      ).map((row) => row.agent_id);
      const appliedAt = createdAtFromOrNow();
        if (affected.length > 0) {
          const placeholders = affected.map(() => "?").join(",");
          this.db.run(
            `UPDATE agents SET status = 'available', updated_at = ?
             WHERE agent_id IN (${placeholders})`,
            [appliedAt, ...affected]
          );
        }
        this.db.run(
          "INSERT INTO data_migrations (migration_id, applied_at) VALUES (?, ?)",
          [migrationId, appliedAt]
        );

      return affected;
    });
  }

  createRole(input = {}) {
    const id = input.id ?? `agent:${randomUUID()}`;
    const workDir = typeof input.workDir === "string" && input.workDir.trim()
      ? resolve(input.workDir.trim())
      : resolveAgentWorkDir({ agentId: id }, { environmentName: this.environmentName });
    const now = createdAtFromOrNow();
    this.db.run(
      `INSERT INTO agents (agent_id, name, description, status, capabilities_json, system_prompt, work_dir, avatar_path, current_session_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.name,
        input.description ?? "",
        "available",
        JSON.stringify(input.capabilities ?? []),
        input.systemPrompt ?? "",
        workDir,
        validateRoleAvatarReference(input.avatarPath) ?? randomRoleAvatarReference(),
        input.currentSessionId ?? null,
        now,
        now
      ]
    );
    this.scheduleSave();
    return this.getRole(id);
  }

  updateRole(agentId, input = {}, expectedUpdatedAt = null) {
    const existing = this.getRole(agentId);
    if (!existing) return null;
    if (expectedUpdatedAt && existing.updatedAt !== expectedUpdatedAt) {
      throw Object.assign(new Error("Role changed."), { code: "ROLE_CHANGED", statusCode: 409 });
    }
    const now = createdAtFromOrNow();
    const workDir = typeof input.workDir === "string" && input.workDir.trim()
      ? resolve(input.workDir.trim())
      : existing.workDir;
    // avatarPath 需区分「未传」与「显式置空」：传入 null / 空串表示清除头像，
    // 未传（不含该键）则保持原值。其余字段沿用 ?? 回退。
    const avatarPath = Object.prototype.hasOwnProperty.call(input, "avatarPath")
      ? (validateRoleAvatarReference(input.avatarPath) ?? defaultRoleAvatarReference(agentId))
      : existing.avatarPath;
    this.db.run(
      `UPDATE agents SET name = ?, description = ?, status = ?, system_prompt = ?, capabilities_json = ?, work_dir = ?, avatar_path = ?, updated_at = ? WHERE agent_id = ?`,
      [
        input.name ?? existing.name,
        input.description ?? existing.description,
        "available",
        input.systemPrompt ?? existing.systemPrompt ?? "",
        input.capabilities != null ? JSON.stringify(input.capabilities) : JSON.stringify(existing.capabilities ?? []),
        workDir,
        avatarPath,
        now,
        agentId
      ]
    );
    this.scheduleSave();
    return this.getRole(agentId);
  }

  deleteRole(agentId, expectedUpdatedAt = null) {
    if (expectedUpdatedAt && this.getRole(agentId)?.updatedAt !== expectedUpdatedAt) {
      throw Object.assign(new Error("Role changed."), { code: "ROLE_CHANGED", statusCode: 409 });
    }
    const sessionIds = this.selectAll(
      `SELECT session_id FROM agent_sessions WHERE agent_id = ? AND unbound_at IS NULL`,
      [agentId]
    ).map((row) => row.session_id);
    if (sessionIds.length > 0) {
      const placeholders = sessionIds.map(() => "?").join(",");
      const active = this.selectOne(
        `SELECT COUNT(*) AS count FROM sessions
         WHERE id IN (${placeholders}) AND status = 'running' AND deleted_at IS NULL`,
        sessionIds
      );
      if (active && active.count > 0) {
        const error = new Error("Agent has running sessions; stop them before deleting.");
        error.code = "AGENT_HAS_RUNNING_SESSIONS";
        throw error;
      }
    }
    const assignedProject = this.selectOne(
      "SELECT project_id FROM project_contributors WHERE agent_id = ? LIMIT 1",
      [agentId]
    );
    if (assignedProject) {
      const error = new Error(`Agent is still assigned to Project ${assignedProject.project_id}.`);
      error.code = "AGENT_ASSIGNED_TO_PROJECT";
      error.statusCode = 409;
      throw error;
    }
    this.db.run(`DELETE FROM agents WHERE agent_id = ?`, [agentId]);
    this.scheduleSave();
    return true;
  }
  // Legacy Store/wire facade: same implementation, IDs, transactions and records.
  listAgents() { return this.listRoles().map(roleToLegacyAgentWire); }
  getAgent(id) { return roleToLegacyAgentWire(this.getRole(id)); }
  createAgent(input) { return roleToLegacyAgentWire(this.createRole(input)); }
  updateAgent(id, input) { return roleToLegacyAgentWire(this.updateRole(id, input)); }
  deleteAgent(id) { return this.deleteRole(id); }
  createAgentWithRegistrySkills(input, skills) { return roleToLegacyAgentWire(this.createRoleWithRegistrySkills(input, skills)); }
  updateAgentWithRegistrySkills(id, input, skills) { return roleToLegacyAgentWire(this.updateRoleWithRegistrySkills(id, input, skills)); }
  setAgentRegistrySkills(id, skills) { return this.setRoleRegistrySkills(id, skills); }
  createAgentWithRegistrySkillsIdempotently(input, skills, request) {
    const { role, ...receipt } = this.createRoleWithRegistrySkillsIdempotently(input, skills, request);
    return { ...receipt, agent: roleToLegacyAgentWire(role) };
  }

}

function roleFromRow(row) {
  return {
    roleId: row.agent_id,
    name: row.name,
    description: row.description ?? "",
    // 防御性规范化：即使旧客户端或外部 SQL 写入了历史值，
    // 也不允许会话生命周期重新污染 Agent 可用性。
    status: "available",
    systemPrompt: row.system_prompt ?? "",
    capabilities: parseJson(row.capabilities_json, []),
    workDir: row.work_dir ?? null,
    avatarPath: row.avatar_path || defaultRoleAvatarReference(row.agent_id),
    currentSessionId: row.current_session_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

// Only compatibility boundaries translate legacy transport identities.
export function roleToLegacyAgentWire(role) {
  if (!role) return null;
  const { roleId, ...fields } = role;
  return { ...fields, agentId: roleId };
}

export function legacyAgentToRole(agent) {
  if (!agent) return null;
  const { agentId, ...fields } = agent;
  return { ...fields, roleId: agentId };
}
