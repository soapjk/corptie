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
  store.createTask({ id: "task:upgrade", projectId: "work:upgrade", title: "Upgrade" });
  store.createSession({ id: "session:upgrade", title: "Upgrade", provider: "codex-app-server",
    status: "running", sessionKind: "worker", agentId: "agent:upgrade",
    projectId: "work:upgrade", taskId: "task:upgrade" });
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
  store.db.run("DELETE FROM memory_recall_audit_entries");
  store.db.run(`UPDATE memory_recall_audit SET injection_status = NULL, diagnostics_json = ?
    WHERE id = 'memory-recall:upgrade'`, [JSON.stringify({ injection: { status: "provider_accepted" },
    candidateEntries: [], selectedEntries: [{ id: "memory:m1", content: "snapshot m1", snapshotAtRecall: true },
      { id: "memory:m2", content: "snapshot m2", snapshotAtRecall: true }] })]);
  store.db.run("DELETE FROM data_migrations WHERE migration_id = 'memory-recall-entries-v1'");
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
