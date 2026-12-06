// Each checkpoint covers the same rows as its changes. A restart resumes at the
// next row, including when an entire batch contained no matching records.
export function migrateRowBatches(db, migrationId, table, migrate, size = 512) {
  for (const _ of migrationPages(db, migrationId, table, migrate, size)) {}
}

export function* migrationPages(db, migrationId, table, migrate, size = 512) {
  if (db.get("SELECT 1 FROM data_migrations WHERE migration_id=?", [migrationId])) return;
  db.run("CREATE TABLE IF NOT EXISTS migration_row_progress(id TEXT PRIMARY KEY, last_row INTEGER NOT NULL)");
  let cursor = db.get("SELECT last_row FROM migration_row_progress WHERE id=?", [migrationId])?.last_row;
  for (;;) {
    const first = db.get(`SELECT MIN(rowid) AS first FROM ${table}
      ${cursor == null ? "" : "WHERE rowid>?"}`, cursor == null ? [] : [cursor]).first;
    const end = first == null ? null : first + size - 1;
    db.run("BEGIN IMMEDIATE");
    try {
      if (end == null) {
        db.run("INSERT INTO data_migrations VALUES (?,?)", [migrationId, new Date().toISOString()]);
        db.run("DELETE FROM migration_row_progress WHERE id=?", [migrationId]);
      } else {
        migrate(cursor ?? Number.MIN_SAFE_INTEGER, end);
        db.run("INSERT OR REPLACE INTO migration_row_progress VALUES (?,?)", [migrationId,end]);
      }
      db.run("COMMIT");
    } catch (error) {
      db.run("ROLLBACK");
      throw error;
    }
    yield; // COMMIT precedes every yield, including the completion marker.
    if (end == null) return;
    cursor = end;
  }
}
