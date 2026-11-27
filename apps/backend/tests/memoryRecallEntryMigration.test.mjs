import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { migrateMemoryRecallEntries } from "../src/store/migrations/memoryRecallEntryMigrations.mjs";

function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE data_migrations (migration_id TEXT PRIMARY KEY, applied_at TEXT NOT NULL);
    CREATE TABLE memory_recall_audit (
      id TEXT PRIMARY KEY, session_id TEXT, phase TEXT NOT NULL, mode TEXT NOT NULL,
      reason TEXT NOT NULL, scope_json TEXT NOT NULL DEFAULT '{}',
      candidate_ids_json TEXT NOT NULL DEFAULT '[]', selected_ids_json TEXT NOT NULL DEFAULT '[]',
      diagnostics_json TEXT NOT NULL DEFAULT '{}', injection_status TEXT, created_at TEXT NOT NULL
    );
    CREATE TABLE memory_recall_audit_entries (
      audit_id TEXT NOT NULL, memory_id TEXT NOT NULL, position INTEGER NOT NULL, entry_json TEXT,
      PRIMARY KEY (audit_id, memory_id)
    ) WITHOUT ROWID;
  `);
  const adapter = {
    run: (sql, params = []) => (params.length ? db.prepare(sql).run(...params) : db.exec(sql))
  };
  const insert = (id, selectedIds, selectedEntries, status) => db.prepare(`INSERT INTO memory_recall_audit
    (id, session_id, phase, mode, reason, scope_json, candidate_ids_json, selected_ids_json,
     diagnostics_json, created_at) VALUES (?, 's', 'turn', 'auto', 'r', '{}', '[]', ?, ?, ?)`)
    .run(id, JSON.stringify(selectedIds),
      JSON.stringify(selectedEntries ? { selectedEntries, candidateEntries: [{ id: "cand" }], injection: { status } }
        : { candidateEntries: [], injection: { status } }), "2026-11-27T00:00:00Z");
  const entry = (id) => ({ id, kind: "preference", content: `content ${id}`, snapshotAtRecall: true });
  insert("recall:with-snapshots", ["m1", "m2"], [entry("m1"), entry("m2")], "provider_accepted");
  insert("recall:ids-only", ["legacy"], null, "provider_accepted");
  insert("recall:empty", [], null, "not_selected");
  return { db, adapter };
}

test("Recall snapshots move into the entries table once and keep every hit", (t) => {
  const { db, adapter } = fixture(t);
  const progress = [];
  const migrated = migrateMemoryRecallEntries({
    db: adapter,
    selectOne: (sql, args = []) => db.prepare(sql).get(...args),
    runInTransaction: (operation) => operation(),
    onProgress: () => progress.push(1)
  });
  assert.equal(migrated, true);
  assert.deepEqual(
    db.prepare("SELECT audit_id, memory_id, position, entry_json IS NULL AS no_snapshot FROM memory_recall_audit_entries ORDER BY audit_id, memory_id").all()
      .map(row => [row.audit_id, row.memory_id, row.position, row.no_snapshot]),
    [["recall:ids-only", "legacy", 0, 1], ["recall:with-snapshots", "m1", 0, 0], ["recall:with-snapshots", "m2", 1, 0]]);
  assert.deepEqual(JSON.parse(db.prepare("SELECT entry_json FROM memory_recall_audit_entries WHERE memory_id = 'm2'").get().entry_json),
    { id: "m2", kind: "preference", content: "content m2", snapshotAtRecall: true });
  const stored = db.prepare("SELECT diagnostics_json, injection_status FROM memory_recall_audit WHERE id = 'recall:with-snapshots'").get();
  const diagnostics = JSON.parse(stored.diagnostics_json);
  assert.equal(diagnostics.selectedEntries, undefined);
  // The scoring preview stays in the audit body; only the snapshots move out.
  assert.deepEqual(diagnostics.candidateEntries, [{ id: "cand" }]);
  assert.equal(stored.injection_status, "provider_accepted");
  assert.deepEqual(db.prepare("SELECT id, injection_status FROM memory_recall_audit ORDER BY id").all()
    .map(row => [row.id, row.injection_status]),
    [["recall:empty", "not_selected"], ["recall:ids-only", "provider_accepted"], ["recall:with-snapshots", "provider_accepted"]]);
  assert.ok(progress.length >= 1);
});

test("Rerunning the migration is a no-op after the marker is recorded", (t) => {
  const { db, adapter } = fixture(t);
  const options = {
    db: adapter,
    selectOne: (sql, args = []) => db.prepare(sql).get(...args),
    runInTransaction: (operation) => operation()
  };
  assert.equal(migrateMemoryRecallEntries(options), true);
  const before = db.prepare("SELECT count(*) AS n FROM memory_recall_audit_entries").get().n;
  assert.equal(migrateMemoryRecallEntries(options), false);
  assert.equal(db.prepare("SELECT count(*) AS n FROM memory_recall_audit_entries").get().n, before);
  assert.equal(db.prepare("SELECT count(*) AS n FROM data_migrations").get().n, 1);
});

test("An interrupted pass resumes without duplicating entries", (t) => {
  const { db, adapter } = fixture(t);
  // Simulate a crash after the snapshots were copied but before the strip and
  // the marker: the rerun must fill the gaps and stay idempotent.
  db.exec(`INSERT INTO memory_recall_audit_entries (audit_id, memory_id, position, entry_json)
    VALUES ('recall:with-snapshots', 'm1', 0, '{"id":"m1"}')`);
  const options = {
    db: adapter,
    selectOne: (sql, args = []) => db.prepare(sql).get(...args),
    runInTransaction: (operation) => operation()
  };
  assert.equal(migrateMemoryRecallEntries(options), true);
  assert.deepEqual(db.prepare("SELECT memory_id FROM memory_recall_audit_entries WHERE audit_id = 'recall:with-snapshots' ORDER BY position").all()
    .map(row => row.memory_id), ["m1", "m2"]);
  assert.equal(JSON.parse(db.prepare("SELECT diagnostics_json FROM memory_recall_audit WHERE id = 'recall:with-snapshots'").get().diagnostics_json)
    .selectedEntries, undefined);
});
