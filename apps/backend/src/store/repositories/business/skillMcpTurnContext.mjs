export function createSkillMcpTurnContextRecords(store) {
  return {
    capabilityCatalog() {
      return store.selectAll(`SELECT skill_id AS id, 'skill' AS kind,
    COALESCE(NULLIF(manifest_name, ''), name) AS name, 0 AS enabled FROM skill_registry
    UNION ALL SELECT server_id AS id, 'mcp' AS kind, name, 0 AS enabled FROM mcp_server_registry
    ORDER BY kind, id LIMIT 13`, []);
    }
  };
}
