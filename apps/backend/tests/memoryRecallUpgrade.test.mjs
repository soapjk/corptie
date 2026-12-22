import { prepareLegacySchemaFixture } from "./helpers/legacySchemaFixture.mjs";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CorptieStore } from "../src/store/corptieStore.mjs";

// Guards the wiring, not just the migration body: the schema version bump, the
// added column, the batch progress and the read paths must all still line up on
// an install that already holds pre-split recall audits.
test("Schema upgrade moves stored recall snapshots into the entries table", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "corptie-memory-upgrade-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const dbPath = join(directory, "corptie.sqlite");
  const configPath = join(directory, "config.json");

  const store = new CorptieStore({ dbPath, configPath });
  await store.initialize();
  store.createAgent({ id: "agent:upgrade", name: "Upgrade" });
  store.createProject({ id: "work:upgrade", name: "Upgrade", contributorAgentIds: ["agent:upgrade"] });
  store.createWorkerSession({ id: "session:upgrade", projectId: "work:upgrade", title: "Upgrade", mainAgentId: "agent:upgrade" });
  store.createSession({ id: "session:upgrade", title: "Upgrade", provider: "codex-app-server",
    status: "running", sessionKind: "worker", agentId: "agent:upgrade",
    projectId: "work:upgrade", workerSessionId: "session:upgrade" });
  for (const id of ["m1", "m2"]) {
    store.createMemory({ id: `memory:${id}`, ownerType: "global", ownerId: "user:local",
      kind: "preference", content: `current ${id}` });
  }
  store.createMemoryRecallAudit({
    id: "memory-recall:upgrade", sessionId: "session:upgrade", phase: "turn", mode: "auto",
    reason: "upgrade", scope: {}, candidateIds: ["memory:m1", "memory:m2"],
    selectedIds: ["memory:m1", "memory:m2"],
    diagnostics: { injection: { status: "provider_accepted" },
      selectedEntries: [{ id: "memory:m1", content: "snapshot m1", snapshotAtRecall: true },
        { id: "memory:m2", content: "snapshot m2", snapshotAtRecall: true }] }
  });
  // Rewind the audit to the pre-migration shape and step the schema back so the
  // next initialize() really runs the upgrade instead of skipping it.
  // Restore the old definitions before removing the snapshot triggers they install.
  prepareLegacySchemaFixture(store.db);
  store.db.run(`DROP TRIGGER memory_hit_audit_insert;
    DROP TRIGGER memory_hit_audit_change;
    DROP TRIGGER memory_hit_audit_delete;
    DROP TABLE session_latest_memory_hits;
    DROP INDEX idx_memory_hits_entry_set;
    DELETE FROM data_migrations WHERE migration_id='session-latest-memory-hits-v1';
    DROP TRIGGER memory_snapshot_insert;
    DROP TRIGGER memory_snapshot_edit;
    DROP TABLE memory_recall_audit_entries;
    DROP TABLE memory_versions;`);
  store.db.run(`UPDATE memory_recall_audit SET injection_status = NULL, diagnostics_json = ?
    WHERE id = 'memory-recall:upgrade'`, [JSON.stringify({ injection: { status: "provider_accepted" },
    candidateEntries: [], selectedEntries: [{ id: "memory:m1", content: "snapshot m1", snapshotAtRecall: true },
      { id: "memory:m2", content: "snapshot m2", snapshotAtRecall: true }] })]);
  store.db.run("DELETE FROM data_migrations WHERE migration_id = 'memory-recall-deltas-v1'");
  store.db.run("PRAGMA user_version = 4");
  await store.close();

  const progress = [];
  const upgraded = new CorptieStore({ dbPath, configPath });
  await upgraded.initialize({ onMigrationProgress: event => progress.push(event) });
  t.after(() => upgraded.close());

  const stored = upgraded.db.get(
    "SELECT diagnostics_json, injection_status FROM memory_recall_audit WHERE id = 'memory-recall:upgrade'");
  assert.equal(stored.injection_status, "provider_accepted");
  assert.equal(JSON.parse(stored.diagnostics_json).selectedEntries, undefined,
    "the audit body must not keep a second copy of the snapshots");
  assert.deepEqual(upgraded.db.all(
    "SELECT memory_id, position FROM memory_recall_audit_entries ORDER BY position")
    .map(row => [row.memory_id, row.position]), [["memory:m1", 0], ["memory:m2", 1]]);
  // Hits and the audit page both keep answering from the entries table.
  assert.deepEqual(upgraded.listSessionMemoryHits("session:upgrade").map(hit => [hit.memoryId,
    hit.diagnostics.selectedEntries[0].content]), [["memory:m1", "snapshot m1"], ["memory:m2", "snapshot m2"]]);
  assert.deepEqual(upgraded.listMemoryRecallAudit({ sessionId: "session:upgrade" })[0]
    .diagnostics.selectedEntries.map(entry => entry.content), ["snapshot m1", "snapshot m2"]);
  assert.ok(progress.length > 0, "the upgrade must report progress while it rewrites the table");
  assert.equal(progress.at(-1).completed, progress.at(-1).total);
});

test("fingerprint references and an interrupted split preserve evidence when upgrading", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { migrateMemoryRecallVersions } = await import("../src/store/migrations/memoryRecallVersionMigrations.mjs");
  const db = new DatabaseSync(":memory:");
  const run = (sql,args=[]) => args.length ? db.prepare(sql).run(...args) : db.exec(sql);
  const selectAll = (sql,args=[]) => db.prepare(sql).all(...args);
  const selectOne = (sql,args=[]) => db.prepare(sql).get(...args);
  try {
    run(`CREATE TABLE data_migrations(migration_id,applied_at);
      CREATE TABLE memories(id,content,kind,owner_type,owner_id,primary_topic,updated_at,snapshot_revision);
      CREATE TABLE memory_recall_audit(id,created_at,selected_ids_json,diagnostics_json,injection_status);
      CREATE TABLE memory_versions(memory_id,fingerprint,content,kind,owner_type,owner_id,primary_topic);
      CREATE TABLE memory_recall_audit_entries(audit_id,role,memory_id,position,fingerprint);
      CREATE TABLE memory_recall_audit_entries_legacy(audit_id,memory_id,position,entry_json);
      INSERT INTO memory_recall_audit VALUES('a','01','["m","absent"]','{}',NULL),('b','02','["m"]','{}',NULL);
      INSERT INTO memory_versions VALUES('m','f','old','fact','project','p','engineering');
      INSERT INTO memory_recall_audit_entries VALUES('b','selected','m',0,'f');
      INSERT INTO memory_recall_audit_entries_legacy VALUES('a','m',0,
        '{"id":"m","content":"old","kind":"fact","ownerType":"work","ownerId":"p"}');`);
    const options = { db:{run},selectAll,selectOne,runInTransaction(fn) {
      run("BEGIN");
      try {fn();run("COMMIT");} catch(error) {run("ROLLBACK");throw error;}
    }};
    assert.throws(()=>migrateMemoryRecallVersions({...options,onProgress() {
      if (selectOne("SELECT count(*) n FROM memory_delta_cursor").n) throw Error("stop");
    }}),/stop/);
    migrateMemoryRecallVersions(options);
    assert.deepEqual(selectAll("SELECT revision FROM memory_recall_audit_entries ORDER BY audit_id,position").map(r=>r.revision),[1,null,1]);
    const [version] = selectAll("SELECT delta_json FROM memory_versions");
    assert.deepEqual(JSON.parse(version.delta_json),{content:"old",kind:"fact",ownerType:"project",ownerId:"p",primaryTopic:"engineering"});
  } finally { db.close(); }
});
