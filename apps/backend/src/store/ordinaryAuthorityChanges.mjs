// Connection-local row identities. SQLite rolls these entries back with the
// domain mutation, including writes performed by foreign keys and triggers.
const identities = {
  logical_sessions: { logical_session_id: "logical", legacy_session_id: "session" },
  provider_thread_bindings: { logical_session_id: "logical", binding_id: "binding" },
  session_capability_grants: { session_id: "session" },
  session_ability_preferences: { logical_session_id: "logical" },
  session_ability_activations: { logical_session_id: "logical" },
  agent_skill_links: { agent_id: "agent" },
  session_tool_catalog_materializations: { logical_session_id: "logical", provider_binding_id: "binding" },
  coordination_requests: { request_id: "request", main_session_id: "logical", shadow_session_id: "logical" },
  coordination_shadow_sessions: { main_session_id: "logical", shadow_session_id: "logical" }
};

export function trackOrdinaryAuthorityChanges(db) {
  db.exec("CREATE TEMP TABLE ordinary_authority_changes (scope TEXT PRIMARY KEY) WITHOUT ROWID");
  for (const [table, fields] of Object.entries(identities)) {
    for (const [operation, records] of [["INSERT", ["NEW"]], ["DELETE", ["OLD"]], ["UPDATE", ["OLD", "NEW"]]]) {
      const body = records.flatMap(record => Object.entries(fields).map(([column, type]) =>
        `INSERT INTO ordinary_authority_changes SELECT '${type}:' || ${record}.${column}
           WHERE ${record}.${column} IS NOT NULL ON CONFLICT DO NOTHING;`)).join("\n");
      db.exec(`CREATE TEMP TRIGGER authority_${table}_${operation} AFTER ${operation} ON main.${table} BEGIN ${body} END`);
    }
  }
  const read = db.prepare("SELECT scope FROM temp.ordinary_authority_changes LIMIT 4097");
  const clear = db.prepare("DELETE FROM temp.ordinary_authority_changes");
  return tables => {
    if (!tables?.some(table => Object.hasOwn(identities, table)) && tables) return undefined;
    const rows = read.all();
    clear.run();
    // A large bulk change takes the conservative table invalidation path.
    if (rows.length > 4096) return undefined;
    return { tables: tables?.filter(table => Object.hasOwn(identities, table)), keys: rows.map(row => row.scope) };
  };
}
