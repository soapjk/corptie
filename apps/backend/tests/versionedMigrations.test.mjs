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
import { requiresSchemaBackup } from "../src/store/migrations/versionRules.mjs";
import { configureStoreDatabase } from "../src/store/storeDatabaseConnection.mjs";
import { baselines, baselineSql, restoreBaseline } from "../../../scripts/database-upgrades/baselines.mjs";
import { addWorker, installV48, projectSeed } from "./helpers/sessionIdentityFixture.mjs";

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

function assertDeliveryTargets(db, table) {
  for (const name of ["cleanup_claim_release", "coordination_wait_delivery_revision"]) {
    assert.equal(db.get("SELECT tbl_name FROM sqlite_schema WHERE type='trigger' AND name=?", [name])?.tbl_name, table);
  }
  assert.deepEqual(db.all(`SELECT "table" AS target,"to" AS key,on_delete FROM pragma_foreign_key_list('worktree_cleanup_claims')`),
    [{ target: table, key: "operation_id", on_delete: "CASCADE" }]);
  // SQLite resolves column names inside a trigger body when the write compiles.
  db.get(`EXPLAIN UPDATE ${table} SET state='completed' WHERE operation_id='probe'`);
  db.get("EXPLAIN UPDATE child_reclamation_receipts SET completed_at='now' WHERE operation_id='probe'");
}

test("v57 repairs numeric summary codes once without changing other sessions, content or sort times", async t => {
  const store = await memory(t);
  const { db } = store;
  installV48(db);
  db.run(`INSERT INTO tasks(id,project_id,main_agent_id,created_at,updated_at)
    VALUES('t:p','p','agent:1','then','now'),('t:c','p','agent:1','then','now')`);
  addWorker(db, "t:p", "public:p", "logical:p");
  addWorker(db, "t:c", "public:c", "logical:c");
  upgrade(store, loadMigrationSteps().filter(step => step.version <= 56));
  const failed = { state: "failed", content: { focus: "Keep", progress: "75%" }, errorCode: -32603 };
  db.run("UPDATE logical_sessions SET user_summary_json=? WHERE logical_session_id='logical:p'", [JSON.stringify(failed)]);
  db.run("UPDATE logical_sessions SET user_summary_json=? WHERE logical_session_id='logical:c'",
    [JSON.stringify({ state: "blocked", errorCode: "DENIED" })]);
  db.run(`INSERT INTO session_summary_jobs(worker_session_id,status,error_code,requested_at)
    VALUES('logical:p','failed','-32603.0','then')`);
  const row = id => db.get(`SELECT ownership_revision, updated_at, user_summary_json
    FROM logical_sessions WHERE logical_session_id=?`, [id]);
  const before = row("logical:p"), untouched = row("logical:c");
  assert.equal(upgrade(store), true);
  const after = row("logical:p");
  assert.deepEqual(JSON.parse(after.user_summary_json), { ...failed, errorCode: "-32603" });
  assert.equal(after.ownership_revision, before.ownership_revision + 1);
  assert.equal(after.updated_at, before.updated_at);
  assert.deepEqual(row("logical:c"), untouched);
  assert.equal(db.get("SELECT error_code FROM session_summary_jobs WHERE worker_session_id='logical:p'").error_code, "-32603");
  assert.equal(upgrade(store), false);
  assert.deepEqual(row("logical:p"), after);
});

test("CorptieStore.initialize installs delivery triggers directly on the final table", async t => {
  const store = new CorptieStore({ dbPath: ":memory:", manageProcessEnvironment: false });
  const steps = [];
  await store.initialize({ resolveDataPath: false, initializeRuntimeIndexes: false, deferHistoryBackfill: true,
    onMigrationProgress: event => steps.push(event.step) });
  t.after(() => store.close());
  assert.ok(steps.includes("install-session-schema"));
  assert.ok(!steps.includes("session-identity"));
  assertDeliveryTargets(store.db, "child_session_delivery_operations");
  assert.equal(store.db.get("SELECT 1 FROM sqlite_schema WHERE name='child_task_delivery_operations'"), null);
  assert.equal(store.migrate(), false);
});

for (const version of [46, 47, 48]) test(`v${version} upgrades pending delivery and releases its claim on completion`, async t => {
  const store = await memory(t);
  const { db } = store;
  // v46 exercises the real legacy installer that used to fail while installing
  // cleanup_claim_release. Also cover stores restored from the released DDL.
  if (version !== 46) {
    db.run(baselineSql());
    db.run("PRAGMA user_version=45");
  }
  upgrade(store, loadMigrationSteps().filter(step => step.version <= version));
  assert.equal(readSchemaVersion(db), version);
  assertDeliveryTargets(db, "child_task_delivery_operations");
  db.run(projectSeed);
  db.run(`INSERT INTO tasks(id,project_id,main_agent_id,parent_task_id,created_at,updated_at)
    VALUES('t:p','p','agent:1',NULL,'then','now'),('t:c','p','agent:1','t:p','then','now')`);
  addWorker(db, "t:p", "public:p", "logical:p");
  addWorker(db, "t:c", "public:c", "logical:c");
  db.run(`INSERT INTO child_task_delivery_operations(rowid,operation_id,child_task_id,parent_task_id,project_id,
      approval_operation_id,snapshot_json,actor_json,progress_json,state,revision,created_at,updated_at)
    VALUES(73,'delivery','t:c','t:p','p','child-deliver:logical:p:t:c:request:t:c',
      '{"taskId":"t:c","parentTaskId":"t:p","projectId":"p","sessionIds":["public:c"]}',
      '{"type":"parent_session","id":"logical:p"}','{"purpose":"deliver_only"}','waiting',7,'then','now');
    INSERT INTO worktree_cleanup_claims VALUES('repo','tree','delivery');
    INSERT INTO event_outbox(outbox_id,topic,event_type,payload_json,created_at)
      VALUES('effect','coordination-effects:v1','child.delivery','{"phase":"waiting","input":{"operationId":"delivery"}}','now');
    INSERT INTO coordination_waits VALUES('effect','delivery','worktree_free','job','tree')`);
  const receipts = db.all("SELECT * FROM data_migrations ORDER BY migration_id");
  assert.equal(store.migrate(), true);
  assertDeliveryTargets(db, "child_session_delivery_operations");
  assert.equal(db.get("SELECT 1 FROM sqlite_schema WHERE sql GLOB '*child_task_delivery_operations*'"), null);
  assert.equal(readSchemaVersion(db), EXPECTED_SCHEMA_VERSION);
  const migrated = db.all("SELECT * FROM data_migrations ORDER BY migration_id");
  const recording = migrated.filter(row => row.migration_id === "turn-token-usage");
  assert.equal(recording.length, 1);
  assert.ok(Number.isFinite(Date.parse(recording[0].applied_at)));
  assert.deepEqual(migrated.filter(row => row.migration_id !== "turn-token-usage"), receipts);
  assert.equal(db.get("SELECT count(*) n FROM turn_token_usage").n, 0);
  const op = db.get("SELECT rowid,* FROM child_session_delivery_operations WHERE operation_id='delivery'");
  assert.deepEqual([op.rowid,op.child_worker_session_id,op.parent_worker_session_id,op.revision,op.state],
    [73,"logical:c","logical:p",7,"waiting"]);
  assert.equal(op.approval_operation_id, "child-deliver:logical:p:logical:c:request:t:c");
  assert.deepEqual(JSON.parse(op.snapshot_json), { workerSessionId:"logical:c", parentWorkerSessionId:"logical:p",
    projectId:"p", sessionIds:["public:c"] });
  assert.deepEqual(JSON.parse(op.actor_json), { type:"parent_session", id:"logical:p" });
  assert.equal(store.migrate(), false);
  assert.equal(db.get("SELECT operation_id FROM worktree_cleanup_claims").operation_id, "delivery");
  assert.equal(db.get("SELECT owner FROM coordination_waits WHERE effect_id='effect'").owner, "delivery");
  const insert = `INSERT INTO child_session_delivery_operations(operation_id,child_worker_session_id,
    parent_worker_session_id,project_id,approval_operation_id,snapshot_json,actor_json,created_at,updated_at)
    VALUES('another','logical:c','logical:p','p',?,'{}','{}','now','now')`;
  assert.throws(() => db.run(insert, ["another-approval"]), /UNIQUE.*child_worker_session_id/);
  db.run("UPDATE child_session_delivery_operations SET state='completed' WHERE operation_id='delivery'");
  assert.equal(db.get("SELECT 1 FROM worktree_cleanup_claims"), null);
  assert.equal(db.get("SELECT 1 FROM coordination_waits WHERE effect_id='effect'"), null);
  assert.deepEqual(db.get(`SELECT status,json_extract(payload_json,'$.phase') AS phase FROM event_outbox
    WHERE outbox_id='effect'`), { status:"published", phase:"completed" });
  assert.throws(() => db.run(insert, [op.approval_operation_id]), /UNIQUE.*approval_operation_id/);
  db.run(insert, ["another-approval"]);
  assert.deepEqual(db.all("PRAGMA foreign_key_check"), []);
});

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
  assert.equal(store.db.get("SELECT 1 FROM sqlite_schema WHERE name='schema_migration_history'"), null);
  assert.equal(store.db.get("SELECT count(*) n FROM upgrade_example").n, 0);
  assert.deepEqual(events.map(e => e.progressSeq), events.map((_, index) => index + 1));
  assert.equal(events.at(-1).step, second.id);
  const resumed = [];
  assert.ok(upgrade(store, [first, second], event => resumed.push(event.step)));
  assert.deepEqual(resumed, [second.id, second.id]);
  assert.equal(readSchemaVersion(store.db), 47);
  assert.equal(upgrade(store, [first, second]), false);
  assert.deepEqual(store.db.all("SELECT id FROM upgrade_example"), [{ id: 1 }]);
  assert.equal(store.db.get("SELECT 1 FROM sqlite_schema WHERE name='schema_migration_history'"), null);
  assert.throws(() => upgrade(store, [first]), { code: "SCHEMA_TOO_NEW" });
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
  assert.throws(() => upgrade(store, [first]), /upgrade_example already exists/);
  assert.equal(readSchemaVersion(store.db), 45);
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

test("only a populated store crossing the session identity boundary needs a backup", () => {
  assert.equal(requiresSchemaBackup(0, 49), true); // populated, unversioned legacy store
  assert.equal(requiresSchemaBackup(44, 48), false);
  assert.equal(requiresSchemaBackup(48, 49), true);
  assert.equal(requiresSchemaBackup(48, 50), true);
  assert.equal(requiresSchemaBackup(49, 49), false);
  assert.equal(requiresSchemaBackup(49, 50), false);
  assert.equal(requiresSchemaBackup(48, EXPECTED_SCHEMA_VERSION), true);
  assert.equal(requiresSchemaBackup(52, EXPECTED_SCHEMA_VERSION), false);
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

test("ambiguous v48 owners leave the live database and the protected backup at v48", async t => {
  const dataRoot = await mkdtemp(join(tmpdir(), "corptie-owner-upgrade-"));
  t.after(() => rm(dataRoot, { recursive: true, force: true, maxRetries: 3 }));
  const paths = { dataRoot, dbPath:join(dataRoot,"db.sqlite"), configPath:join(dataRoot,"config.json") };
  await restoreBaseline(paths, baselines.find(entry => entry.version === 48));
  const source = new DatabaseSync(paths.dbPath);
  try {
    source.exec(`INSERT INTO sessions(id,title,agent,agent_id,provider,status,project_id,task_id,session_kind,created_at,updated_at)
        VALUES ('s1','First','Old','agent:old','test','idle','project:old','task:old','worker','then','now'),
          ('s2','Second','Old','agent:old','test','idle','project:old','task:old','worker','then','now');
      INSERT INTO session_items(rowid,id,session_id,turn_id,turn_status,type,title,text,created_at)
        VALUES(93,'item','s1','turn','completed','userMessage','','preserve','now')`);
  } finally { source.close(); }
  await assert.rejects(migrateStoreOffMainThread(paths), /MULTIPLE_WORKERS/);
  const backups = join(dataRoot,"backups","schema-upgrades");
  const [id] = await readdir(backups);
  const receipt = JSON.parse(await readFile(join(backups,id,"operation.json"),"utf8"));
  assert.equal(receipt.state,"recovery_required");
  assert.equal(receipt.sourceVersion,48);
  assert.equal(receipt.actualVersion,48);
  assert.equal(receipt.targetVersion,EXPECTED_SCHEMA_VERSION);
  for (const file of [paths.dbPath,receipt.backup]) {
    const db = new DatabaseSync(file,{readOnly:true});
    try {
      assert.equal(db.prepare("PRAGMA user_version").get().user_version,48);
      assert.equal(db.prepare("SELECT count(*) AS n FROM sessions WHERE task_id='task:old'").get().n,2);
      assert.equal(db.prepare("SELECT rowid FROM session_items WHERE text='preserve'").get().rowid,93);
      assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='tasks'").get());
      assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);
    } finally { db.close(); }
  }
});

test("v52 duplicate pending effects survive v53, including failure rollback and reopen", async t => {
  const store = await memory(t);
  const entries = loadMigrationSteps();
  upgrade(store, entries.filter(step => step.version <= 52));
  const step = entries.find(step => step.version === 53);
  store.db.run(projectSeed);
  store.db.run(`INSERT INTO logical_sessions(logical_session_id,project_id,title,session_kind,role_id,created_at,updated_at)
    VALUES('session:one','p','Reserved','worker','agent:1','now','now');
    INSERT INTO session_deletion_operations(operation_id,worker_session_id,idempotency_key,state,stage,input_json,created_at,updated_at)
    VALUES('delete:one','session:one','one','failed','outcome_unknown','{}','then','then'),
          ('delete:two','session:one','two','failed','cleanup','{}','then','then')`);
  const stages = () => store.selectAll("SELECT stage FROM session_deletion_operations ORDER BY operation_id").map(r => r.stage);
  for (const id of ["old:1", "old:2"]) {
    store.enqueueEventOutbox({ outboxId: id, topic: "coordination-effects:v1", eventType: "checklist.reconcile",
      payload: { phase: "pending", input: { planId: "same" } }, createdAt: "2026-01-01T00:00:00Z" });
  }
  const rows = () => store.selectAll("SELECT * FROM coordination_effect_queue ORDER BY outbox_id");
  const before = rows();
  assert.equal(before.length, 2);
  assert.throws(() => upgrade(store, entries.map(entry => entry === step ? { ...entry, verify: () => false } : entry)), /v53/);
  assert.equal(readSchemaVersion(store.db), 52);
  assert.deepEqual(stages(), ["outcome_unknown", "cleanup"]);
  assert.equal(store.db.get("SELECT 1 FROM sqlite_schema WHERE name='coordination_pending_refresh_input'"), null);
  assert.deepEqual(rows(), before);
  assert.equal(upgrade(store, entries), true);
  assert.equal(step.verify(store.db), true);
  assert.deepEqual(stages(), ["receipt_missing", "cleanup"]);
  assert.equal(upgrade(store, entries), false);
  assert.deepEqual(rows(), before);
});

test("v62 preserves both pending selection intents and allows the new completed-only policy", async t => {
  const store = await memory(t);
  const entries = loadMigrationSteps();
  upgrade(store,entries.filter(s=>s.version<=61));
  const insert = intent=>store.db.run(`INSERT INTO session_cleanup_items
    (actor_id,request_id,project_id,worker_session_id,logical_id,stamp,intent)
    VALUES('local',?,'work','session:1','session:1','unchanged',?)`,[intent,intent]);
  insert("single");
  insert("batch");
  assert.throws(()=>insert("completed"));
  upgrade(store,entries);
  insert("completed");
  assert.throws(()=>insert("invalid"));
  assert.equal(upgrade(store,entries),false);
  assert.deepEqual(store.selectAll(`SELECT intent FROM session_cleanup_items
    WHERE intent=request_id AND stamp='unchanged' AND completed_at IS NULL ORDER BY intent`).map(row=>row.intent),
    ["batch","completed","single"]);
});

test("v54 keeps pending cleanups conservative and never publishes historical orphan documents", async t => {
  const store = await memory(t);
  const entries = loadMigrationSteps();
  upgrade(store, entries.filter(step => step.version <= 53));
  store.db.run(projectSeed);
  store.db.run(`INSERT INTO session_cleanup_items(actor_id,request_id,project_id,worker_session_id,logical_id,stamp)
    VALUES('user:local-macos','pending1','p','session:one','session:one','unchanged');
    INSERT INTO artifacts(artifact_id,project_id,title,visibility,scope,created_by_actor_id,created_at,updated_at)
    VALUES('old','p','History','session_private','session','user','now','now')`);
  upgrade(store, entries);
  assert.equal(store.selectOne("SELECT intent FROM session_cleanup_items WHERE stamp='unchanged'").intent,"batch");
  assert.equal(store.selectOne("SELECT retained_after_deletion flag FROM artifacts WHERE artifact_id='old'").flag,0);
});
