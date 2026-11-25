import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { migrateServiceRoleReference } from "../src/store/migrations/collaborationDirectoryMigrations.mjs";

test("upgrading a service preserves its configuration and consumers across repeated migration", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE agents(agent_id TEXT PRIMARY KEY);
    CREATE TABLE services(service_id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT,
      owner_agent_id TEXT NOT NULL REFERENCES agents(agent_id) ON DELETE RESTRICT,
      current_version TEXT, status TEXT, endpoint TEXT, repository_root TEXT, metadata_json TEXT,
      created_at TEXT, updated_at TEXT);
    CREATE TABLE service_consumers(service_id TEXT REFERENCES services(service_id) ON DELETE CASCADE);
    INSERT INTO agents VALUES ('resource');
    INSERT INTO services VALUES ('service','Name','','resource','1','running','local://service',NULL,'{}','t1','t2');
    INSERT INTO service_consumers VALUES ('service');`);
  const run = sql => db.exec(sql);
  const selectAll = sql => db.prepare(sql).all();
  migrateServiceRoleReference({run}, selectAll);
  migrateServiceRoleReference({run}, selectAll);
  const row = db.prepare("SELECT * FROM services").get();
  assert.equal(row.role_id, "resource");
  assert.equal(row.endpoint, "local://service");
  assert.equal(row.updated_at, "t2");
  db.exec("DELETE FROM agents WHERE agent_id='resource'");
  assert.equal(db.prepare("SELECT role_id FROM services").get().role_id, null);
  assert.equal(db.prepare("SELECT service_id FROM service_consumers").get().service_id, "service");
  assert.deepEqual(selectAll("PRAGMA foreign_key_check"), []);
});
