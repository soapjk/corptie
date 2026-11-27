import test from "node:test";
import assert from "node:assert/strict";
import { NativeDatabase } from "../src/store/nativeDatabase.mjs";
import { migrateCanonicalSessionNames } from "../src/store/migrations/sessionRoutingMigrations.mjs";

test("upgrade preserves visible titles and removes route labels and aliases", t => {
  const db = new NativeDatabase(":memory:");
  t.after(() => db.close());
  db.run(`CREATE TABLE sessions(id TEXT PRIMARY KEY,title TEXT,session_kind TEXT,task_id TEXT,project_id TEXT,deleted_at TEXT);
    CREATE TABLE tasks(id TEXT,title TEXT);
    CREATE TABLE projects(id TEXT,name TEXT);
    CREATE TABLE logical_sessions(logical_session_id TEXT,legacy_session_id TEXT,title TEXT,session_name TEXT,session_name_key TEXT);
    CREATE UNIQUE INDEX idx_logical_sessions_session_name ON logical_sessions(session_name_key);
    CREATE TABLE session_name_aliases(alias TEXT);
    INSERT INTO tasks VALUES('t','Current Task');
    INSERT INTO projects VALUES('w','Current Project');
    INSERT INTO sessions VALUES('a','original','assistantChat',NULL,NULL,NULL),
      ('b','original worker','worker','t','w',NULL),('c','old discussion','projectChat',NULL,'w',NULL);
    INSERT INTO logical_sessions VALUES('stable','a','old','Renamed','renamed'),
      ('worker','b','obsolete','obsolete','obsolete');`);
  migrateCanonicalSessionNames({db,selectAll:sql=>db.all(sql)});
  assert.deepEqual(db.all("SELECT title FROM sessions ORDER BY id").map(row=>row.title),
    ["Renamed","Current Task","Current Project · 讨论"]);
  assert.deepEqual(db.all("PRAGMA table_info(logical_sessions)").map(row=>row.name),
    ["logical_session_id","legacy_session_id"]);
  assert.equal(db.get("SELECT count(*) AS n FROM sqlite_master WHERE name='session_name_aliases'").n,0);
  assert.equal(db.get("SELECT logical_session_id FROM logical_sessions WHERE legacy_session_id='a'").logical_session_id,"stable");
});
