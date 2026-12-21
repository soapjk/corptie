import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { migrateStoreOffMainThread } from "../src/store/storeMigrationRunner.mjs";
import { LEGACY_BASE_VERSION, EXPECTED_SCHEMA_VERSION, validateManifest, readSchemaVersion } from "../src/store/schemaVersion.mjs";
import { loadMigrationSteps, runVersionedMigrations } from "../src/store/migrations/runVersionedMigrations.mjs";
import { checkUpgradeSpace } from "../src/store/migrations/schemaBackup.mjs";
import { configureStoreDatabase } from "../src/store/storeDatabaseConnection.mjs";
import { baselines, restoreBaseline } from "../../../scripts/database-upgrades/baselines.mjs";

async function memory(t) {
  const store = new CorptieStore({ dbPath: ":memory:", manageProcessEnvironment: false });
  await store.initialize({ performMigrations: false, resolveDataPath: false, initializeRuntimeIndexes: false });
  t.after(() => store.close());
  return store;
}

function upgrade(store, entries, onProgress) {
  return runVersionedMigrations({
    db: store.db, runInTransaction: store.runInTransaction.bind(store),
    migrateLegacy: store.migrateLegacy.bind(store), onProgress
  }, entries);
}

const first = {
  version: 46, id: "create-example", sha256: "a".repeat(64),
  apply(db) {
    assert.equal(readSchemaVersion(db), LEGACY_BASE_VERSION);
    db.run("CREATE TABLE upgrade_example(id INTEGER PRIMARY KEY)");
  },
  verify: db => Boolean(db.get("SELECT 1 FROM sqlite_schema WHERE name='upgrade_example'"))
};
const second = {
  version: 47, id: "seed-example", sha256: "b".repeat(64),
  apply: db => db.run("INSERT INTO upgrade_example VALUES(1)"),
  verify: db => Boolean(db.get("SELECT 1 FROM upgrade_example WHERE id=1"))
};

for (const preview of [false, true]) test("v48 installs cleanup receipts on v47 " +
  (preview ? "without losing pending development requests" : "without running legacy initialization"),async t=>{
  const store = await memory(t);
  const steps = loadMigrationSteps();
  upgrade(store, steps.filter(step => step.version <= 47));
  const db = store.db;
  assert.equal(readSchemaVersion(db),47);
  assert.equal(db.get("SELECT 1 FROM sqlite_schema WHERE name='session_cleanup_items'"),null);
  if (preview) {
    db.run(`CREATE TABLE session_cleanup_items(
      actor_id TEXT NOT NULL, request_id TEXT NOT NULL, project_id TEXT NOT NULL,
      task_id TEXT NOT NULL, logical_id TEXT NOT NULL, stamp TEXT NOT NULL,
      reason TEXT, operation_id TEXT, PRIMARY KEY(actor_id,request_id,task_id)
    ) WITHOUT ROWID;
    INSERT INTO session_cleanup_items VALUES ('local','batch','project','a','logical:a','a',NULL,NULL),
      ('local','batch','project','b','logical:b','b','SESSION_BUSY',NULL)`);
  }
  const target = steps.filter(step => step.version <= 48);
  assert.ok(upgrade(store,target));
  assert.equal(readSchemaVersion(db),48);
  assert.ok(db.get("SELECT 1 FROM pragma_table_info('session_cleanup_items') WHERE name='completed_at'"));
  if (preview) {
    assert.equal(db.get("SELECT completed_at FROM session_cleanup_items WHERE task_id='a'").completed_at,null);
    assert.ok(db.get("SELECT completed_at FROM session_cleanup_items WHERE task_id='b'").completed_at);
  }
  assert.equal(upgrade(store,target),false);
});

test("WAL contention is bounded before schema inspection and rejection leaves journal mode untouched", () => {
  const statements = [];
  const connection = { run(sql) { statements.push(sql); } };
  assert.throws(() => configureStoreDatabase(connection, {}, () => {
    assert.deepEqual(statements, ["PRAGMA busy_timeout = 5000"]);
    throw new Error("incompatible schema");
  }), /incompatible schema/);
  assert.equal(statements.length, 1);
});

test("manifest rejects duplicate numbers, gaps, duplicate IDs and invalid digests", () => {
  assert.equal(validateManifest([]), 45);
  assert.equal(validateManifest([first, second]), 47);
  for (const entries of [[first, first], [second], [first, { ...second, id: first.id }], [{ ...first, sha256: "" }]]) {
    assert.throws(() => validateManifest(entries), /Invalid schema migration/);
  }
});

test("a new store stops at 45, commits one step at a time and resumes after a rollback", async t => {
  const store = await memory(t);
  const events = [];
  assert.throws(() => upgrade(store, [first, { ...second, verify: () => false }], event => events.push(event)),
    /v47 \(seed-example\)/);
  assert.equal(readSchemaVersion(store.db), 46);
  assert.deepEqual(store.db.all("SELECT version FROM schema_migration_history"), [{ version: 46 }]);
  assert.equal(store.db.get("SELECT count(*) n FROM upgrade_example").n, 0);
  assert.deepEqual(events.map(e => e.progressSeq), events.map((_, index) => index + 1));
  assert.equal(events.at(-1).step, second.id);
  assert.ok(upgrade(store, [first, second]));
  assert.equal(readSchemaVersion(store.db), 47);
  assert.equal(upgrade(store, [first, second]), false);
  assert.deepEqual(store.db.all("SELECT id FROM upgrade_example"), [{ id: 1 }]);
  assert.equal(store.db.get("SELECT count(*) n FROM schema_migration_history").n, 2);
  for (const change of [{ id: "other-branch" }, { sha256: "c".repeat(64) }]) {
    assert.throws(() => upgrade(store, [{ ...first, ...change }, second]), { code: "SCHEMA_HISTORY_MISMATCH" });
  }
  store.db.run("DELETE FROM schema_migration_history WHERE version=46");
  assert.throws(() => upgrade(store, [first, second]), { code: "SCHEMA_HISTORY_MISMATCH" });
});

test("legacy incremental upgrades cannot skip the first manifest entry or commit a failed version", async t => {
  const store = await memory(t);
  store.migrateLegacy(0);
  store.db.run(`ALTER TABLE project_session_startup_operations DROP COLUMN requested_service_tier;
    PRAGMA user_version=44`);
  const run = store.db.run.bind(store.db);
  store.db.run = (sql, params) => {
    if (sql === "PRAGMA user_version = 46") throw new Error("injected failure before version");
    return run(sql, params);
  };
  assert.throws(() => upgrade(store, [first]), /injected failure before version/);
  assert.equal(readSchemaVersion(store.db), 45);
  assert.ok(store.db.get("SELECT 1 FROM pragma_table_info('project_session_startup_operations') WHERE name='requested_service_tier'"));
  assert.equal(store.db.get("SELECT 1 FROM sqlite_schema WHERE name IN ('upgrade_example','schema_migration_history')"), null);
  store.db.run = run;
  assert.ok(upgrade(store, [first]));
  store.db.run("PRAGMA user_version=45");
  assert.throws(() => upgrade(store, [first]), { code: "SCHEMA_HISTORY_MISMATCH" });
});

test("unknown v0, missing or wrongly typed current columns fail without silent repair", async t => {
  const store = await memory(t);
  store.db.run("CREATE TABLE unrelated(value TEXT)");
  assert.throws(() => store.migrate(), { code: "SCHEMA_UNKNOWN" });
  assert.equal(readSchemaVersion(store.db), 0);
  store.db.run("DROP TABLE unrelated");
  store.migrate();
  const table = "project_session_startup_operations";
  for (const type of [null, "INTEGER", "TEXT NOT NULL", "TEXT"]) {
    if (type) store.db.run(`ALTER TABLE ${table} ADD COLUMN requested_service_tier ${type}`);
    else store.db.run(`ALTER TABLE ${table} DROP COLUMN requested_service_tier`);
    if (type === "TEXT") break;
    assert.throws(() => store.migrate(), { code: "SCHEMA_INVALID" });
    if (type) store.db.run(`ALTER TABLE ${table} DROP COLUMN requested_service_tier`);
  }
  store.db.run(`ALTER TABLE ${table} DROP COLUMN requested_reasoning_level`);
  assert.throws(() => store.migrate(), /requested_reasoning_level/);
  assert.equal(readSchemaVersion(store.db), EXPECTED_SCHEMA_VERSION);
});

test("capacity reserves both SQLite rebuild space and the backup on their own volumes", () => {
  const mib = 1024 * 1024;
  const free = (dev, bavail) => ({ dev, bavail, bsize: mib });
  const limit = { code: "SCHEMA_NO_SPACE" };
  assert.throws(() => checkUpgradeSpace(mib, free(1, 66), free(1, 66)), limit);
  assert.throws(() => checkUpgradeSpace(mib, free(1, 66), free(2, 64)), limit);
  assert.throws(() => checkUpgradeSpace(mib, free(1, 65), free(2, 65)), limit);
  checkUpgradeSpace(mib, free(1, 66), free(2, 65));
  checkUpgradeSpace(mib, free(1, 67), free(1, 67));
});

test("worker backs up WAL data before changes, preserves a failed attempt and skips steady-state backups", async t => {
  const root = await mkdtemp(join(tmpdir(), "corptie-protected-upgrade-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const paths = { dataRoot: root, dbPath: join(root, "db.sqlite"), configPath: join(root, "config.json") };
  const backups = join(root, "backups/schema-upgrades");
  await migrateStoreOffMainThread({ ...paths, dbPath: join(root, "fresh.sqlite") });
  await assert.rejects(readdir(backups), { code: "ENOENT" });
  await restoreBaseline(paths, baselines.find(item => item.label === "v44 missing tier"));
  const db = new DatabaseSync(paths.dbPath);
  t.after(() => db.close());
  db.exec(`PRAGMA busy_timeout=5000;
    PRAGMA journal_mode=WAL;
    PRAGMA wal_autocheckpoint=0;
    CREATE TABLE preserved(id INTEGER PRIMARY KEY);
    INSERT INTO preserved VALUES(17);
    ALTER TABLE project_session_startup_operations ADD COLUMN requested_service_tier INTEGER`);
  const status = async id => JSON.parse(await readFile(join(backups, id, "operation.json"), "utf8"));
  await assert.rejects(migrateStoreOffMainThread(paths), /requested_service_tier/);
  const [failedId] = await readdir(backups);
  const failed = await status(failedId);
  assert.equal(failed.state, "recovery_required");
  assert.equal(failed.actualVersion, 44);
  assert.equal(db.prepare("PRAGMA user_version").get().user_version, 44);
  db.exec("ALTER TABLE project_session_startup_operations DROP COLUMN requested_service_tier");
  const events = [];
  const result = await migrateStoreOffMainThread(paths, event => events.push(event));
  assert.equal(result.schemaVersion, EXPECTED_SCHEMA_VERSION);
  const receipt = await status(result.operationId);
  assert.equal(receipt.state, "completed");
  assert.equal(receipt.sourceVersion, 44);
  assert.notEqual(receipt.backup, failed.backup);
  assert.equal((await stat(receipt.backup)).mode & 0o777, 0o600);
  const snapshot = new DatabaseSync(receipt.backup, { readOnly: true });
  try {
    assert.equal(snapshot.prepare("PRAGMA user_version").get().user_version, 44);
    assert.equal(snapshot.prepare("SELECT id FROM preserved").get().id, 17);
    assert.equal(snapshot.prepare("SELECT 1 FROM pragma_table_info('project_session_startup_operations') WHERE name='requested_service_tier'").get(), undefined);
  } finally { snapshot.close(); }
  assert.deepEqual(events.map(e => e.progressSeq), events.map((_, i) => i + 1));
  assert.ok(events.some(e => e.step === "verified"));
  await migrateStoreOffMainThread(paths);
  assert.equal((await readdir(backups)).length, 2);
});
