import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { migrateProjectIdentity } from "../src/store/migrations/projectIdentityMigration.mjs";

function fixture(t) {
  const connection = new DatabaseSync(":memory:");
  t.after(() => connection.close());
  connection.exec(`
    PRAGMA foreign_keys=ON;
    CREATE TABLE works(id TEXT PRIMARY KEY);
    CREATE TABLE git_repositories(repository_id TEXT PRIMARY KEY);
    INSERT INTO works VALUES ('work:retained');
    INSERT INTO git_repositories VALUES ('repository:distinct');
    CREATE TABLE tasks(id TEXT PRIMARY KEY, work_id TEXT REFERENCES works(id),
      project_id TEXT REFERENCES git_repositories(repository_id),
      creation_intent_json TEXT, creation_intent_fingerprint TEXT);
    CREATE TABLE sessions(id TEXT PRIMARY KEY, work_id TEXT REFERENCES works(id), session_kind TEXT);
    CREATE UNIQUE INDEX idx_sessions_work_chat ON sessions(work_id) WHERE session_kind='workChat';
    CREATE TABLE artifacts(artifact_id TEXT PRIMARY KEY, work_id TEXT REFERENCES works(id),
      visibility TEXT CHECK(visibility IN ('work_private','session_private')), scope TEXT DEFAULT 'work');
    CREATE TABLE artifact_versions(artifact_id TEXT REFERENCES artifacts(artifact_id), body TEXT);
    CREATE TABLE work_contributors(work_id TEXT REFERENCES works(id), agent_id TEXT, PRIMARY KEY(work_id,agent_id));
    CREATE VIRTUAL TABLE artifact_search_fts USING fts5(artifact_id UNINDEXED, work_id UNINDEXED, title,summary,kind,category_path,tags,aliases,keywords,body);
    INSERT INTO artifact_search_fts(rowid,artifact_id,work_id,title,body) VALUES (71,'artifact:existing','work:retained','title','uniquephrase');
    INSERT INTO sessions VALUES ('session:existing','work:retained','workChat');
    INSERT INTO artifacts VALUES ('artifact:existing','work:retained','work_private','work');
    INSERT INTO artifact_versions VALUES ('artifact:existing','workId and work:retained are literal content');
    INSERT INTO work_contributors VALUES ('work:retained','agent:owner');
    INSERT INTO tasks VALUES ('task:existing','work:retained','repository:distinct',
      '{"request":{"workId":"work:retained","projectId":"repository:distinct","title":"workChat","eventId":"event:1"}}','old');
  `);
  return {
    get: (sql, params = []) => connection.prepare(sql).get(...params),
    all: (sql, params = []) => connection.prepare(sql).all(...params),
    run: (sql, params = []) => params.length ? connection.prepare(sql).run(...params) : connection.exec(sql)
  };
}

test("Project upgrade preserves identities, contributor scope, constraints and Task replay", t => {
  const db = fixture(t);
  migrateProjectIdentity(db);
  migrateProjectIdentity(db);
  const task = db.get("SELECT * FROM tasks");
  assert.equal(task.project_id, "work:retained");
  assert.equal(task.repository_id, "repository:distinct");
  const { request } = JSON.parse(task.creation_intent_json);
  assert.deepEqual(request, { projectId: task.project_id, repositoryId: task.repository_id, title: "workChat", eventId: "event:1" });
  const { eventId, ...definition } = request;
  assert.equal(task.creation_intent_fingerprint, createHash("sha256").update(JSON.stringify(definition)).digest("hex"));
  assert.equal(db.get("SELECT agent_id FROM project_contributors WHERE project_id=?", [task.project_id]).agent_id, "agent:owner");
  assert.equal(db.get("SELECT session_kind FROM sessions").session_kind, "projectChat");
  assert.throws(() => db.run("INSERT INTO sessions VALUES ('duplicate','work:retained','projectChat')"), /UNIQUE/);
  assert.deepEqual({ ...db.get("SELECT visibility,scope FROM artifacts") }, { visibility: "project_private", scope: "project" });
  assert.equal(db.get("SELECT body FROM artifact_versions").body, "workId and work:retained are literal content");
  assert.deepEqual({ ...db.get("SELECT rowid,project_id FROM artifact_search_fts WHERE artifact_search_fts MATCH 'uniquephrase'") },
    { rowid: 71, project_id: "work:retained" });
  assert.deepEqual(db.all("PRAGMA foreign_key_check"), []);
});

test("conflicting persisted identities roll back the upgrade with foreign keys enabled", t => {
  const db = fixture(t);
  db.run(`UPDATE tasks SET creation_intent_json='{"request":{"projectId":"repository:one","repositoryId":"repository:other"}}'`);
  assert.throws(() => migrateProjectIdentity(db), /PROJECT_MIGRATION_CONFLICT/);
  assert.equal(db.get("SELECT id FROM works").id, "work:retained");
  assert.equal(db.get("SELECT session_kind FROM sessions").session_kind, "workChat");
  assert.equal(db.get("PRAGMA foreign_keys").foreign_keys, 1);
});

test("runtime rejects the retired session kind on read and write", async () => {
  const { inferSessionKind, assertExplicitSessionKind } = await import("../src/utils/sessionKinds.mjs");
  assert.throws(() => inferSessionKind({ sessionKind: "workChat", projectId: "work:retained" }), { code: "SESSION_KIND_INVALID" });
  assert.throws(() => assertExplicitSessionKind("workChat"), { code: "SESSION_KIND_INVALID" });
});
