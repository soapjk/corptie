import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { inspectHistory, purgeHistory } from "../scripts/purgeDeletedTaskHistory.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { createCodeTaskObservabilityRecords } from "../src/store/repositories/business/codeTaskObservability.mjs";

test("offline cleanup requires an erased worker, a retired projection and the exact reviewed revision", async t => {
  const root = await mkdtemp(join(tmpdir(), "corptie-worker-cleanup-"));
  const seed = new CorptieStore({ dbPath: join(root, "db.sqlite"), configPath: join(root, "config.json"), dataRoot: root });
  t.after(() => rm(root, { recursive: true, force: true }));
  await seed.initialize();
  try {
    createCodeTaskObservabilityRecords(seed).createSchema();
    const agent = seed.createAgent({ name: "Owner" });
    const project = seed.createProject({ name: "Offline", contributorAgentIds: [agent.agentId] });
    for (const title of ["retired", "keep"]) {
      const worker = seed.createWorkerSession({ id: "session:" + title, projectId: project.id, title, mainAgentId: agent.agentId });
      seed.createSession({ id: worker.id, workerSessionId: worker.id, title, projectId: project.id,
        sessionKind: "worker", provider: "test", agentId: agent.agentId });
    }
  } finally { await seed.close(); }

  const db = new DatabaseSync(seed.dbPath);
  try {
    db.exec(`UPDATE logical_sessions SET deletion_status='delete_failed' WHERE logical_session_id='session:retired';
      INSERT INTO execution_checklist_plans VALUES('plan','session:retired','session:retired','instruction','{}','now');
      INSERT INTO execution_checklist_runtime VALUES('plan',1,'needs_attention',1,'session:retired',NULL,'{}','now');`);
    assert.deepEqual(inspectHistory(db, root).workerSessions, []);
    db.exec("INSERT INTO erased_session_ids VALUES('session:retired')");
    assert.throws(() => inspectHistory(db, root), /live session/);
    db.exec("UPDATE sessions SET deleted_at='now' WHERE id='session:retired'");
    db.exec(`INSERT INTO coordination_shadow_sessions
      (main_session_id,parent_worker_session_id,shadow_session_id,scope_json,created_at,updated_at)
      VALUES('session:retired','session:retired','session:shadow','{}','now','now')`);
    assert.throws(() => inspectHistory(db, root), /coordination references/);
    db.exec("DELETE FROM coordination_shadow_sessions WHERE main_session_id='session:retired'");
    const preview = inspectHistory(db, root);
    assert.deepEqual(preview.workerSessions, ["session:retired"]);
    assert.deepEqual(preview.sessions, [["session:retired", "session:retired"]]);
    db.exec("UPDATE logical_sessions SET ownership_revision=ownership_revision+1 WHERE logical_session_id='session:retired'");
    assert.throws(() => purgeHistory(db, root, preview.confirmation), /Scope changed/);
    const approved = inspectHistory(db, root);
    assert.notEqual(approved.confirmation, preview.confirmation);
    const guard = () => db.prepare("SELECT sql FROM sqlite_schema WHERE name='worker_projection_identity'").get().sql;
    const original = guard();
    assert.equal(purgeHistory(db, root, approved.confirmation).workerSessions, 1);
    assert.equal(guard(), original);
    assert.deepEqual(db.prepare("SELECT logical_session_id FROM logical_sessions WHERE session_kind='worker'").all()
      .map(row => row.logical_session_id), ["session:keep"]);
    assert.equal(db.prepare("SELECT id FROM sessions WHERE id='session:retired'").get(), undefined);
  } finally { db.close(); }
});
