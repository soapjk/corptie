import { legacyAgentToRole, roleToLegacyAgentWire } from "../store/repositories/roleRepository.mjs";
import { agentFromRow as legacyAgentFromRow } from "./collaborationRecordProjection.mjs";
import { requiredId, requiredText, optionalText, stringList, domainError } from "./collaborationValidation.mjs";

// Role resources and their Session bindings share the product Store. Channel
// invalidation participates in the same transaction when a Session is detached.
export class CollaborationRoleDirectory {
  constructor({ store, clock, idFactory, requireAgent, transaction }) {
    Object.assign(this, { store, clock, idFactory, requireAgent, transaction });
  }

  requireRole(id) { return legacyAgentToRole(this.requireAgent(id)); }

  registerRole(input) {
    const roleId = requiredId(input.roleId, "roleId");
    const name = requiredText(input.name, "name");
    const timestamp = this.clock();
    const existing = this.getRole(roleId);
    this.store.records.collaborationRole.createRole({
      agentId: roleId,
      name,
      description: optionalText(input.description) ?? "",
      status: "available",
      capabilitiesJson: JSON.stringify(stringList(input.capabilities)),
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp
    });
    this.store.scheduleSave();
    return this.getRole(roleId);
  }

  getRole(roleId) {
    const row = this.store.records.collaborationRole.roleById(roleId);
    return row ? roleFromRow(row, this.store) : null;
  }

  getRoleForSession(sessionId) {
    const logical = this.store.getLogicalSession(sessionId)
      ?? this.store.getLogicalSessionByLegacySessionId(sessionId);
    const row = this.store.records.collaborationRole.roleForSessions(sessionId, logical?.legacySessionId ?? sessionId);
    return row ? roleFromRow(row, this.store, logical) : null;
  }

  resolveRoleBySessionName(sessionName) {
    const logical = this.store.getLogicalSessionByName(sessionName);
    if (!logical) return null;
    const row = this.store.records.collaborationRole.roleBySessionName(logical.logicalSessionId, logical.legacySessionId);
    return row ? roleFromRow(row, this.store, logical) : null;
  }

  listRoles(options = {}) {
    const agents = this.store.records.collaborationRole.listRoles()
      .map((row) => roleFromRow(row, this.store));
    return options.status ? agents.filter((agent) => agent.status === options.status) : agents;
  }

  bindRoleSession(input) {
    const agent = this.requireRole(input.roleId);
    const sessionId = requiredId(input.sessionId, "sessionId");
    const timestamp = this.clock();
    this.transaction(() => {
      const other = this.store.records.collaborationRole.sessionRole(sessionId);
      if (other && other.agent_id !== agent.roleId) {
        throw domainError("SESSION_ALREADY_BOUND", `Session ${sessionId} is already bound to agent ${other.agent_id}.`);
      }
      const current = this.store.records.collaborationRole.activeBinding(agent.roleId, sessionId);
      if (!current) {
        this.store.records.collaborationRole.insertBinding(this.idFactory(), agent.roleId, sessionId, timestamp);
      }
      this.store.records.collaborationRole.setSessionRole(agent.roleId, timestamp, sessionId, agent.roleId);
      // Re-observing an existing Provider projection must not rotate an Agent's
      // current Session through every historical active binding. Only a newly
      // created binding advances the recency cursor.
      if (!current) {
        this.store.records.collaborationRole.setCurrentSession(sessionId, timestamp, agent.roleId, sessionId);
      }
    });
    return this.getRole(agent.roleId);
  }

  unbindRoleSession(roleId) {
    const agent = this.requireRole(roleId);
    if (!agent.currentSessionId) return agent;
    const timestamp = this.clock();
    this.transaction(() => {
      this.store.records.collaborationRole.unbindRole(timestamp, agent.roleId);
      this.store.records.collaborationRole.clearCurrentSession(timestamp, agent.roleId);
    });
    return this.getRole(agent.roleId);
  }

  detachRoleSession(sessionId) {
    const normalizedSessionId = requiredId(sessionId, "sessionId");
    const agent = this.store.records.collaborationRole.boundRoleIds(normalizedSessionId, normalizedSessionId, normalizedSessionId);
    if (!agent) return null;

    const timestamp = this.clock();
    this.transaction(() => {
      this.store.records.collaborationRole.unbindSession(timestamp, normalizedSessionId);
      this.store.records.collaborationRole.selectCurrentSession(agent.agent_id, timestamp, agent.agent_id);
    });
    this.store.scheduleSave();
    return this.getRole(agent.agent_id);
  }

  detachMissingSessionBindings() {
    const sessionIds = this.store.records.collaborationRole.relatedSessions().map((row) => row.session_id);

    return sessionIds
      .map((sessionId) => this.detachSession(sessionId))
      .filter(Boolean);
  }
  registerAgent(input) { return roleToLegacyAgentWire(this.registerRole({ ...input, roleId: input.agentId })); }
  getAgent(id) { return roleToLegacyAgentWire(this.getRole(id)); }
  getAgentForSession(id) { return roleToLegacyAgentWire(this.getRoleForSession(id)); }
  resolveAgentBySessionName(name) { return roleToLegacyAgentWire(this.resolveRoleBySessionName(name)); }
  listAgents(options) { return this.listRoles(options).map(roleToLegacyAgentWire); }
  bindSession(input) { return roleToLegacyAgentWire(this.bindRoleSession({ ...input, roleId: input.agentId })); }
  unbindSession(id) { return roleToLegacyAgentWire(this.unbindRoleSession(id)); }
  detachSession(id) { return roleToLegacyAgentWire(this.detachRoleSession(id)); }

}

function roleFromRow(...args) { return legacyAgentToRole(legacyAgentFromRow(...args)); }
