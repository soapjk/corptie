// Moves recall snapshots out of memory_recall_audit.diagnostics_json.
//
// Before this migration one audit row kept the snapshot of every memory it
// selected inside a single JSON blob, so the same memory content was rewritten
// on every recall (the same 30 KB of memory text became 16 MB for one session)
// and every reader had to parse the whole blob to answer a question about one
// memory. The entries table stores the snapshots once, keyed by the audit and
// the memory it belongs to.
//
// The pass is batched by rowid: a single transaction over ~120 MB of JSON would
// hold the write lock for the whole rewrite and grow the WAL by the same
// amount. Every batch is idempotent (INSERT OR IGNORE, json_remove on an
// already stripped row is a no-op), so an interrupted upgrade simply runs the
// pass again from the start.
const MIGRATION_ID = "memory-recall-entries-v1";
const BATCH_ROWS = 500;

// Snapshots we still have: one row per selected memory, in recall order.
const insertSnapshotEntriesSql = `
  INSERT OR IGNORE INTO memory_recall_audit_entries (audit_id, memory_id, position, entry_json)
  SELECT audit.id, json_extract(entry.value, '$.id'), entry.key, entry.value
  FROM memory_recall_audit AS audit,
       json_each(audit.diagnostics_json, '$.selectedEntries') AS entry
  WHERE audit.rowid BETWEEN ? AND ?
    AND json_extract(entry.value, '$.id') IS NOT NULL`;

// Audits recorded before snapshots existed only list the selected ids. Keep the
// hit (entry_json stays NULL) so the Memory Hit list does not silently lose
// every memory that was recalled then.
const insertIdOnlyEntriesSql = `
  INSERT OR IGNORE INTO memory_recall_audit_entries (audit_id, memory_id, position, entry_json)
  SELECT audit.id, CAST(ids.value AS TEXT), ids.key, NULL
  FROM memory_recall_audit AS audit, json_each(audit.selected_ids_json) AS ids
  WHERE audit.rowid BETWEEN ? AND ?
    AND json_extract(audit.diagnostics_json, '$.selectedEntries') IS NULL`;

// json_extract in the SET list reads the pre-update row, so the status is taken
// from the diagnostics that still contains the injection block.
const stripSnapshotsSql = `
  UPDATE memory_recall_audit
  SET diagnostics_json = json_remove(diagnostics_json, '$.selectedEntries'),
      injection_status = json_extract(diagnostics_json, '$.injection.status')
  WHERE rowid BETWEEN ? AND ?
    AND json_extract(diagnostics_json, '$.selectedEntries') IS NOT NULL`;

const backfillStatusSql = `
  UPDATE memory_recall_audit
  SET injection_status = json_extract(diagnostics_json, '$.injection.status')
  WHERE injection_status IS NULL AND json_valid(diagnostics_json)`;

export function migrateMemoryRecallEntries({ db, selectOne, runInTransaction, onProgress }) {
  if (selectOne("SELECT 1 AS applied FROM data_migrations WHERE migration_id = ?", [MIGRATION_ID])) return false;
  const bounds = selectOne(
    "SELECT coalesce(min(rowid), 0) AS low, coalesce(max(rowid), 0) AS high FROM memory_recall_audit");
  const low = Number(bounds?.low ?? 0);
  const high = Number(bounds?.high ?? 0);
  for (let from = low; from <= high; from += BATCH_ROWS) {
    const to = from + BATCH_ROWS - 1;
    runInTransaction(() => {
      db.run(insertSnapshotEntriesSql, [from, to]);
      db.run(insertIdOnlyEntriesSql, [from, to]);
      db.run(stripSnapshotsSql, [from, to]);
    });
    onProgress?.(from);
  }
  runInTransaction(() => {
    db.run(backfillStatusSql);
    db.run("INSERT INTO data_migrations (migration_id, applied_at) VALUES (?, ?)",
      [MIGRATION_ID, new Date().toISOString()]);
  });
  return true;
}
