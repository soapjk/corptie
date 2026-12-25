// Start at upgrade. Context snapshots cannot reconstruct prior consumption.
export function apply(db) {
  db.run(`CREATE TABLE turn_token_usage (
      session_id TEXT NOT NULL, binding_id TEXT NOT NULL, turn_id TEXT NOT NULL,
      ended_ms INTEGER NOT NULL, provider_id TEXT NOT NULL,
      total INTEGER, input INTEGER, output INTEGER, cache_read INTEGER, cache_write INTEGER, thought INTEGER,
      PRIMARY KEY(session_id,binding_id,turn_id),
      FOREIGN KEY(session_id,binding_id,turn_id) REFERENCES session_turns(session_id,binding_id,turn_id) ON DELETE CASCADE
    ) WITHOUT ROWID;
    CREATE INDEX turn_token_usage_time ON turn_token_usage(ended_ms);
    INSERT INTO data_migrations(migration_id, applied_at) VALUES ('turn-token-usage', strftime('%Y-%m-%dT%H:%M:%fZ','now'));`);
}

export function verify(db) {
  return Boolean(db.get("SELECT 1 FROM pragma_table_list WHERE name='turn_token_usage' AND wr=1")
    && db.get("SELECT 1 FROM pragma_index_info('turn_token_usage_time') WHERE name='ended_ms'")
    && db.get("SELECT 1 FROM data_migrations WHERE migration_id='turn-token-usage'"));
}
