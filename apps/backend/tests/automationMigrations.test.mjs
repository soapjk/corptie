import { baselineSql } from "../../../scripts/database-upgrades/baselines.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { migrateAutomationSources, migrateAutomationCompletedStatusV1 } from "../src/store/migrations/automationMigrations.mjs";
import { EXPECTED_SCHEMA_VERSION } from "../src/store/schemaVersion.mjs";

for (const version of [37, 38]) test(`upgrading v${version} permits a null deadline without losing dates, sources, runs, triggers or indexes`, async () => {
  const store = new CorptieStore({
    dbPath: ":memory:", configPath: "/unused-automation-migration-config", manageProcessEnvironment: false
  });
  try {
    await store.initialize({ performMigrations: false, resolveDataPath: false, initializeRuntimeIndexes: false });
    store.db.run(baselineSql());
    const schema = table => store.selectAll(
      "SELECT type, name, sql FROM sqlite_schema WHERE tbl_name = ? AND sql IS NOT NULL ORDER BY name", [table]
    );
    const objects = schema("scheduled_session_tasks");
    const definition = objects.find(row => row.type === "table").sql;
    const dependencies = objects.filter(row => row.type !== "table");
    const legacy = definition.replace(/\bexpires_at TEXT\b/, "expires_at TEXT NOT NULL");
    assert.notEqual(legacy, definition);
    store.db.run("DROP TABLE scheduled_session_tasks");
    store.db.run(legacy);
    for (const object of dependencies) store.db.run(object.sql);
    store.db.run(`PRAGMA user_version = ${version}`);
    store.db.run(`INSERT INTO scheduled_session_tasks(task_id,logical_session_id,name,message_json,schedule_type,
        interval_seconds,timezone,source_type,source_id,environment,next_run_at,expires_at,created_at,updated_at)
      VALUES('bounded','logical:test','Existing plan','{"text":"check"}','interval',3600,'UTC','session',
        'logical:test','development','2027-01-01T01:00:00.000Z','2027-01-02T00:00:00.000Z','then','now');
      INSERT INTO scheduled_session_runs(run_id,run_key,task_id,scheduled_for,trigger_kind,trigger_reason,status,created_at,updated_at)
      VALUES('run:previous','bounded:previous','bounded','2027-01-01T00:00:00.000Z','scheduled','schedule_due','completed','then','now')`);
    const {task_id, ...automation} = store.selectOne("SELECT * FROM scheduled_session_tasks");
    const {task_id: parent, agent_task_id, ...run} = store.selectOne("SELECT * FROM scheduled_session_runs");
    assert.equal(store.migrate(), true);
    assert.equal(store.selectOne("PRAGMA user_version").user_version, EXPECTED_SCHEMA_VERSION);
    assert.deepEqual(store.selectOne("SELECT * FROM session_automations"), {...automation,automation_id:task_id});
    assert.deepEqual(store.selectOne("SELECT * FROM scheduled_session_runs"),
      {...run,automation_id:parent,agent_operation_id:agent_task_id});
    assert.deepEqual(schema("session_automations").filter(row => row.type !== "table").map(row => row.name),
      dependencies.map(row => row.name.replace("scheduled_session_tasks","session_automations")));
    store.db.run(`INSERT INTO session_automations(automation_id,logical_session_id,message_json,schedule_type,
      timezone,environment,created_at,updated_at) VALUES('indefinite','logical:test','{}','once','UTC','development','now','now');
      UPDATE session_automations SET expires_at=NULL WHERE automation_id='bounded'`);
    assert.equal(store.selectOne("SELECT count(*) AS n FROM session_automations WHERE expires_at IS NULL").n,2);
    assert.deepEqual(store.selectAll("PRAGMA foreign_key_check"), []);
    assert.equal(store.migrate(), false);
  } finally {
    await store.close();
  }
});

test("completed-status migration rolls back a failed copy and can be retried", async () => {
  const store = new CorptieStore({
    dbPath: ":memory:", configPath: "/unused-automation-migration-config",
    manageProcessEnvironment: false
  });
  try {
    await store.initialize({ performMigrations: false, resolveDataPath: false, initializeRuntimeIndexes: false });
    store.db.run(baselineSql());
    const tableSQL = () => store.selectOne(
      "SELECT sql FROM sqlite_master WHERE name = 'scheduled_session_tasks'"
    ).sql;
    const oldSchema = tableSQL().replace("'cancelled', 'completed', 'expired'", "'cancelled', 'expired'");
    assert.notEqual(oldSchema, tableSQL());
    const legacySchema = oldSchema.replace(/source_type TEXT CHECK[\s\S]*?(?=FOREIGN KEY \(project_id\))/, "creator_type TEXT NOT NULL, creator_id TEXT NOT NULL, ");
    store.db.run("PRAGMA foreign_keys = OFF");
    store.db.run("DROP TABLE scheduled_session_tasks");
    store.db.run(legacySchema);
    store.db.run("PRAGMA foreign_keys = ON");
    store.db.run(`INSERT INTO scheduled_session_tasks (
      task_id, logical_session_id, message_json, schedule_type, timezone,
      creator_type, creator_id, environment, created_at, updated_at, expires_at
    ) VALUES ('migration:test', 'logical:test', '{}', 'once', 'UTC',
      'session', 'logical:test', 'development',
      '2026-01-01', '2026-01-01', '2027-01-01')`);
    const before = store.selectAll("SELECT * FROM scheduled_session_tasks");
    const run = store.db.run.bind(store.db);
    const failure = new Error("injected copy failure");
    const context = {
      db: { run(sql, params) {
        if (sql.includes("INSERT INTO scheduled_session_tasks_completed_v1")) throw failure;
        return run(sql, params);
      } },
      selectOne: store.selectOne.bind(store)
    };
    assert.throws(() => migrateAutomationCompletedStatusV1(context), error => error === failure);
    assert.equal(tableSQL(), legacySchema);
    assert.deepEqual(store.selectAll("SELECT * FROM scheduled_session_tasks"), before);
    assert.equal(store.selectOne("PRAGMA foreign_keys").foreign_keys, 1);
    assert.equal(store.selectOne(
      "SELECT name FROM sqlite_master WHERE name = 'scheduled_session_tasks_completed_v1'"
    ), null);
    migrateAutomationCompletedStatusV1({ ...context, db: store.db });
    assert.deepEqual(store.selectAll("SELECT * FROM scheduled_session_tasks"), before);
    store.db.run("UPDATE scheduled_session_tasks SET status = 'completed'");
    const upgraded = tableSQL();
    migrateAutomationCompletedStatusV1({ ...context, db: store.db });
    assert.equal(tableSQL(), upgraded);
    assert.equal(store.selectOne("PRAGMA foreign_keys").foreign_keys, 1);
    assert.deepEqual(store.selectAll("PRAGMA foreign_key_check"), []);
    store.db.run("UPDATE scheduled_session_tasks SET creator_type='agent', creator_id='old-role', status='active'");
    store.runInTransaction(() => migrateAutomationSources(store.db));
    const unclaimed = store.selectOne(`SELECT source_type AS sourceType,source_id AS sourceId,status,
        last_error_code AS lastErrorCode FROM scheduled_session_tasks WHERE task_id='migration:test'`);
    assert.equal(unclaimed.sourceType, null);
    assert.equal(unclaimed.sourceId, null);
    assert.equal(unclaimed.status, "error");
    assert.equal(unclaimed.lastErrorCode, "AUTOMATION_TAKEOVER_REQUIRED");
    assert.doesNotMatch(tableSQL(), /creator_type|creator_id/);
  } finally {
    await store.close();
  }
});
