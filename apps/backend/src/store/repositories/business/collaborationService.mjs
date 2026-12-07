export function createCollaborationServiceRecords(store) {
  return {
    list(options) {
    const conditions = [];
    const params = [];
    if (options.roleId) {
      conditions.push("role_id = ?");
      params.push(options.roleId);
    }
    if (options.status) {
      conditions.push("status = ?");
      params.push(options.status);
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    return store.selectAll(`SELECT * FROM services ${where} ORDER BY name ASC`, params);
    },

    register({ serviceId, name, description, roleId, currentVersion, status, endpoint, repositoryRoot, metadataJson, createdAt, updatedAt }) {
      return store.db.run(`INSERT INTO services (
        service_id, name, description, role_id, current_version, status, endpoint,
        repository_root, metadata_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(service_id) DO UPDATE SET
        role_id = excluded.role_id,
        name = excluded.name,
        description = excluded.description,
        current_version = excluded.current_version,
        status = excluded.status,
        endpoint = excluded.endpoint,
        repository_root = excluded.repository_root,
        metadata_json = excluded.metadata_json,
        updated_at = excluded.updated_at`, [serviceId, name, description, roleId, currentVersion, status, endpoint, repositoryRoot, metadataJson, createdAt, updatedAt]);
    },

    byId(serviceId) {
      return store.selectOne("SELECT * FROM services WHERE service_id = ?", [serviceId]);
    },

    addConsumer(serviceId, agentId, createdAt) {
      return store.db.run("INSERT OR IGNORE INTO service_consumers (service_id, agent_id, created_at) VALUES (?, ?, ?)", [serviceId, agentId, createdAt]);
    },

    consumers(serviceId) {
      return store.selectAll(`SELECT a.* FROM agents a
       JOIN service_consumers c ON c.agent_id = a.agent_id
       WHERE c.service_id = ? ORDER BY a.name ASC`, [serviceId]);
    }
  };
}
