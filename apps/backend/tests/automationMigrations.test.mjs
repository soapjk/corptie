import { prepareLegacySchemaFixture } from "./helpers/legacySchemaFixture.mjs";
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
    await store.initialize({ resolveDataPath: false });
    const schema = () => store.selectAll(
      "SELECT type, name, sql FROM sqlite_schema WHERE tbl_name = 'scheduled_session_tasks' AND sql IS NOT NULL ORDER BY name"
    );
    const objects = schema();
    const definition = objects.find(row => row.type === "table").sql;
    const dependencies = objects.filter(row => row.type !== "table");
    const legacy = definition.replace(/\bexpires_at TEXT\b/, "expires_at TEXT NOT NULL");
    assert.notEqual(legacy, definition);
    store.db.run("DROP TABLE scheduled_session_tasks");
    store.db.run(legacy);
    for (const object of dependencies) store.db.run(object.sql);
    prepareLegacySchemaFixture(store.db);
    store.db.run(`PRAGMA user_version = ${version}`);
    const input = {
      taskId: "bounded", logicalSessionId: "logical:test", name: "Existing plan",
      scheduleType: "interval", intervalSeconds: 3600, timezone: "UTC", message: { text: "check" },
      missedPolicy: "coalesce_once", sourceType: "session", sourceId: "logical:test",
      environment: "development", nextRunAt: "2027-01-01T01:00:00.000Z"
    };
    const task = store.createScheduledSessionTask({ ...input, expiresAt: "2027-01-02T00:00:00.000Z" });
    const run = store.createScheduledSessionRun({
      runId: "run:previous", runKey: "bounded:previous", taskId: task.taskId, scheduledFor: "2027-01-01T00:00:00.000Z",
      triggerKind: "scheduled", triggerReason: "schedule_due", status: "completed"
    });
    assert.equal(store.migrate(), true);
    assert.equal(store.selectOne("PRAGMA user_version").user_version, EXPECTED_SCHEMA_VERSION);
    assert.deepEqual(store.getScheduledSessionTask(task.taskId), task);
    assert.deepEqual(store.getScheduledSessionRun(run.runId), run);
    assert.deepEqual(schema().filter(row => row.type !== "table").map(row => row.name), dependencies.map(row => row.name));
    assert.equal(store.createScheduledSessionTask({ ...input, taskId: "indefinite" }).expiresAt, null);
    assert.equal(store.updateScheduledSessionTask("bounded", { expiresAt: null }).expiresAt, null);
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
    await store.initialize({ resolveDataPath: false });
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
    const unclaimed = store.getScheduledSessionTask("migration:test");
    assert.equal(unclaimed.sourceType, null);
    assert.equal(unclaimed.sourceId, null);
    assert.equal(unclaimed.status, "error");
    assert.equal(unclaimed.lastErrorCode, "AUTOMATION_TAKEOVER_REQUIRED");
    assert.doesNotMatch(tableSQL(), /creator_type|creator_id/);
  } finally {
    await store.close();
  }
});
