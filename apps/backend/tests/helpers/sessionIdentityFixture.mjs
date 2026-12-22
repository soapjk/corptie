import { NativeDatabase } from "../../src/store/nativeDatabase.mjs";
import { retireSessionProjection } from "../../src/store/sessionErasure.mjs";
import { loadMigrationSteps, runVersionedMigrations } from "../../src/store/migrations/runVersionedMigrations.mjs";
import { baselineSql } from "../../../../scripts/database-upgrades/baselines.mjs";

export function upgrade(db, entries = loadMigrationSteps(), onProgress) {
  return runVersionedMigrations({ db, onProgress, runInTransaction(fn) {
    db.run("BEGIN IMMEDIATE");
    try { fn(); db.run("COMMIT"); }
    catch (error) { db.run("ROLLBACK"); throw error; }
  } }, entries);
}

export function emptyDatabase(t) {
  const db = new NativeDatabase(":memory:");
  db.run("PRAGMA foreign_keys=ON");
  t.after(() => db.close());
  return db;
}

export const projectSeed = `
  INSERT INTO agents(agent_id,name,created_at,updated_at) VALUES('agent:1','One','now','now'),('agent:2','Two','now','now');
  INSERT INTO workspaces(workspace_id,kind,ownership,created_at,updated_at)
    VALUES('ws','linkedLocal','userManaged','now','now');
  INSERT INTO projects(id,workspace_id,name,created_at,updated_at) VALUES('p','ws','Project','now','now');`;

// Seed the historical schema, never the implementation being exercised.
export function installV48(db) {
  db.run(baselineSql());
  db.run("PRAGMA user_version=45");
  upgrade(db, loadMigrationSteps().filter(entry => entry.version <= 48));
  db.run(projectSeed);
}

export async function v48(t) {
  const db = emptyDatabase(t);
  installV48(db);
  return db;
}

// Only the v48 upgrade may produce a worker whose public and logical IDs differ.
export function migrateWorkerFixture(store, { sessionId, provider, turnId }) {
  const { db } = store;
  installV48(db);
  db.run(`INSERT INTO project_contributors(project_id,agent_id,created_at) VALUES('p','agent:1','then');
    INSERT INTO tasks(id,project_id,main_agent_id,created_at,updated_at)
      VALUES('retired','p','agent:1','then','now')`);
  const logicalSessionId = "session:migrated";
  addWorker(db, "retired", sessionId, logicalSessionId, "Migrated");
  db.run("UPDATE sessions SET provider=?,raw_json=? WHERE id=?", [provider, JSON.stringify({ activeTurnId: turnId }), sessionId]);
  store.migrate();
  return { agent: store.getAgent("agent:1"), project: store.getProject("p"), task: store.getWorkerSession(logicalSessionId) };
}

// Leave the reference rows intact so the read itself must reject a retired owner.
export function retireWorkerFixture(store, sessionId) {
  store.runInTransaction(() => {
    store.db.run("UPDATE sessions SET deleted_at='2026-01-01T00:00:00.000Z' WHERE id=?", [sessionId]);
    retireSessionProjection(store.db, sessionId);
  });
}

export function addWorker(db, task, projection, logical, title = projection, projectId = "p") {
  db.run(`INSERT INTO sessions(id,title,agent,agent_id,provider,status,project_id,task_id,session_kind,created_at,updated_at)
    VALUES(?,?,'One','agent:1','test','idle',?,?,'worker','now','now')`, [projection,title,projectId,task]);
  if (logical) db.run(`INSERT INTO logical_sessions(logical_session_id,legacy_session_id,project_id,session_kind,
      title,lifecycle_state,created_at,updated_at) VALUES(?,?,?,'worker',?,'in_progress','now','now')`,
    [logical,projection,projectId,title]);
}
