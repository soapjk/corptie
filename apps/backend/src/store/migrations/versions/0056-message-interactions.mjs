export function apply(db) {
  db.run(`CREATE TABLE message_interaction_states (
    session_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    definition_key TEXT NOT NULL,
    schema_version INTEGER NOT NULL CHECK(schema_version=1),
    definition_json TEXT NOT NULL,
    values_json TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision>0),
    submitted_message_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY(session_id, message_id)
  ) WITHOUT ROWID`);
}

export function verify(db) {
  return Boolean(db.get(`SELECT 1 FROM pragma_table_list
    WHERE name='message_interaction_states' AND type='table' AND wr=1 AND ncol=10`))
    && db.get(`SELECT group_concat(name) AS keys FROM
      (SELECT name FROM pragma_table_info('message_interaction_states') WHERE pk>0 ORDER BY pk)`)?.keys === "session_id,message_id";
}
