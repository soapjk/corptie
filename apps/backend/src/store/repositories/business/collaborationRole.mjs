import { cachedRecord } from "../../queryCache.mjs";

export function createCollaborationRoleRecords(store) {
  return {
    createRole({ agentId, name, description, status, capabilitiesJson, createdAt, updatedAt }) {
      return store.db.run(`INSERT INTO agents (
        agent_id, name, description, status, capabilities_json, current_session_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)
      ON CONFLICT(agent_id) DO UPDATE SET
        name = excluded.name,
        description = excluded.description,
        status = excluded.status,
        capabilities_json = excluded.capabilities_json,
        updated_at = excluded.updated_at`, [agentId, name, description, status, capabilitiesJson, createdAt, updatedAt]);
    },

    roleById(roleId) {
      return cachedRecord(store.db, "collaborationRole.roleById", [roleId], () => store.selectOne("SELECT * FROM agents WHERE agent_id = ?", [roleId]));
    },

    roleForSessions(sessionId, logicalSessionId) {
      return store.selectOne(`SELECT a.* FROM agents a
       JOIN agent_sessions s ON s.agent_id = a.agent_id
       WHERE s.session_id IN (?, ?) AND s.unbound_at IS NULL
       ORDER BY s.bound_at DESC LIMIT 1`, [sessionId, logicalSessionId]);
    },

    roleBySessionName(logicalSessionId, legacySessionId) {
      return store.selectOne(`SELECT a.* FROM agents a
       JOIN agent_sessions binding ON binding.agent_id = a.agent_id
       WHERE binding.unbound_at IS NULL
         AND binding.session_id IN (?, ?)
       ORDER BY binding.bound_at DESC LIMIT 1`, [logicalSessionId, legacySessionId]);
    },

    listRoles() {
      return store.selectAll("SELECT * FROM agents ORDER BY name ASC");
    },

    sessionRole(sessionId) {
      return store.selectOne("SELECT agent_id FROM agent_sessions WHERE session_id = ? AND unbound_at IS NULL", [sessionId]);
    },

    activeBinding(roleId, sessionId) {
      return store.selectOne("SELECT binding_id FROM agent_sessions WHERE agent_id = ? AND session_id = ? AND unbound_at IS NULL", [roleId, sessionId]);
    },

    insertBinding(bindingId, agentId, sessionId, boundAt) {
      return store.db.run("INSERT INTO agent_sessions (binding_id, agent_id, session_id, bound_at, unbound_at) VALUES (?, ?, ?, ?, NULL)", [bindingId, agentId, sessionId, boundAt]);
    },

    setSessionRole(roleId, timestamp, sessionId, roleIdAt4) {
      return store.db.run(`UPDATE sessions SET
           agent_id = ?,
           session_kind = CASE
             WHEN session_kind = 'legacy' AND project_id IS NULL AND task_id IS NULL THEN 'assistantChat'
             ELSE session_kind
           END,
           updated_at = ?
         WHERE id = ?
           AND (
             agent_id IS NOT ?
             OR (session_kind = 'legacy' AND project_id IS NULL AND task_id IS NULL)
           )`, [roleId, timestamp, sessionId, roleIdAt4]);
    },

    setCurrentSession(sessionId, timestamp, roleId, sessionIdAt4) {
      return store.db.run(`UPDATE agents SET current_session_id = ?, updated_at = ?
           WHERE agent_id = ? AND current_session_id IS NOT ?`, [sessionId, timestamp, roleId, sessionIdAt4]);
    },

    unbindRole(timestamp, roleId) {
      return store.db.run("UPDATE agent_sessions SET unbound_at = ? WHERE agent_id = ? AND unbound_at IS NULL", [timestamp, roleId]);
    },

    clearCurrentSession(timestamp, roleId) {
      return store.db.run("UPDATE agents SET current_session_id = NULL, updated_at = ? WHERE agent_id = ?", [timestamp, roleId]);
    },

    boundRoleIds(normalizedSessionId, currentSessionId, sessionId) {
      return store.selectOne(`SELECT a.agent_id
       FROM agents a
       LEFT JOIN agent_sessions s
         ON s.agent_id = a.agent_id
        AND s.session_id = ?
        AND s.unbound_at IS NULL
       WHERE a.current_session_id = ? OR s.session_id = ?
       LIMIT 1`, [normalizedSessionId, currentSessionId, sessionId]);
    },

    unbindSession(timestamp, normalizedSessionId) {
      return store.db.run("UPDATE agent_sessions SET unbound_at = ? WHERE session_id = ? AND unbound_at IS NULL", [timestamp, normalizedSessionId]);
    },

    selectCurrentSession(agent_id, timestamp, agentId) {
      return store.db.run(`UPDATE agents SET
           current_session_id = (
             SELECT session_id FROM agent_sessions
             WHERE agent_id = ? AND unbound_at IS NULL
             ORDER BY bound_at DESC LIMIT 1
           ),
           updated_at = ?
         WHERE agent_id = ?`, [agent_id, timestamp, agentId]);
    },

    relatedSessions() {
      return store.selectAll(`SELECT DISTINCT session_id
       FROM (
         SELECT current_session_id AS session_id
         FROM agents
         WHERE current_session_id IS NOT NULL
         UNION
         SELECT session_id
         FROM agent_sessions
         WHERE unbound_at IS NULL
       )
       WHERE session_id NOT IN (SELECT id FROM sessions)`);
    }
  };
}
