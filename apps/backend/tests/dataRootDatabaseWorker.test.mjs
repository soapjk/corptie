import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import test from "node:test";
import { executeDataRootDatabaseOperation } from "../src/runtime/dataRootDatabaseOperations.mjs";
import { dataRootDatabaseOperation, closeDataRootDatabaseWorkers } from "../src/runtime/dataRootDatabasePort.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { readBackendUpgradeBlockers, readDataRootMigrationBlockers } from "../src/store/dataRootMigrationBlockers.mjs";
import { requiresFreshRead } from "../src/store/queryCachePolicy.mjs";

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "corptie-root-worker-"));
  const sourcePath = join(directory, "source.sqlite"), targetPath = join(directory, "target.sqlite");
  const database = new DatabaseSync(sourcePath);
  database.exec("CREATE TABLE sessions(id TEXT PRIMARY KEY); INSERT INTO sessions VALUES('session:test')");
  database.close();
  return { directory, sourcePath, targetPath, artifactsDirectory: directory };
}

test("offline upgrade reads the real schema, rejects active work and checks the migration backup", async () => {
  const f = await fixture();
  try {
    const db = new DatabaseSync(f.sourcePath);
    db.exec(`PRAGMA user_version = 43;
      CREATE TABLE session_turns(execution_status TEXT);
      CREATE TABLE agent_operations(status TEXT);
      CREATE TABLE scheduled_session_runs(status TEXT);
      CREATE TABLE worktree_integration_jobs(status TEXT);
      CREATE TABLE artifact_content_operations(status TEXT);
      INSERT INTO agent_operations VALUES ('queued');`);
    db.close();
    const check = await dataRootDatabaseOperation("upgradeCheck", { sourcePath: f.sourcePath, checkIdle: true });
    assert.equal(check.schemaVersion, 43);
    assert.deepEqual(check.blockers, [{ kind: "agent_work_queue", count: 1 }]);
    await dataRootDatabaseOperation("backup", f);
    const backup = await dataRootDatabaseOperation("upgradeCheck", { sourcePath: f.targetPath, verifyBackup: true });
    assert.equal(backup.schemaVersion, 43);
  } finally { await closeDataRootDatabaseWorkers(); await rm(f.directory, { recursive: true, force: true }); }
});

test("live and stopped upgrade checks retain unsent user messages without suppressing dispatch or migration blockers", async t => {
  const dir = await mkdtemp(join(tmpdir(), "corptie-upgrade-queue-"));
  const sourcePath = join(dir, "db.sqlite");
  const store = new CorptieStore({ dbPath: sourcePath, configPath: join(dir, "config.json"),
    dataRoot: dir, manageProcessEnvironment: false });
  t.after(async () => {
    await closeDataRootDatabaseWorkers();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  });
  await store.initialize({ resolveDataPath: false });
  assert.ok(requiresFreshRead("readBackendUpgradeBlockers"));
  const sessionId = "session:delivery", projectId = "work:demo", agentId = "agent:test";
  store.createAgent({ id: agentId, name: "Test" });
  store.createProject({ id: projectId, name: "Demo", contributorAgentIds: [agentId] });
  store.upsertSession({ id: sessionId, title: "Delivery", projectId, agentId, provider: "test", status: "complete" });
  const binding = { bindingId: "b", providerId: "test", providerSessionId: "p", routingVersion: 1 };
  const enqueue = (messageId, type) => store.createUserMessageDelivery({ deliveryId: "d:" + messageId, messageId,
    sessionId, agentId, binding, text: "private user message", source: { type } });
  const offline = async () => (await dataRootDatabaseOperation("upgradeCheck", { sourcePath, checkIdle: true })).blockers;
  const held = enqueue("paused", "desktop");
  store.updateAgentTask("paused", { source: { ...held.task.source, dispatchBlock: { kind: "paused", code: "MESSAGE_QUEUE_PAUSED" } } });
  enqueue("next", "remote-client");
  assert.deepEqual(readBackendUpgradeBlockers(store, true), []);
  assert.deepEqual(await offline(), []);
  assert.deepEqual(readDataRootMigrationBlockers(store), [{ kind: "agent_work_queue", count: 2 }]);
  assert.equal(store.getAgentTask("paused").status, "queued");
  assert.equal(store.getMessageDelivery("d:next").attemptCount, 0);
  store.updateMessageDelivery("d:next", { attemptCount: 1, lastAttemptAt: new Date().toISOString() });
  enqueue("automation", "scheduled_session_task");
  enqueue("active", "desktop");
  store.updateAgentTask("active", { status: "running", startedAt: new Date().toISOString() });
  store.db.run("UPDATE agent_operations SET execution_evidence_json=? WHERE operation_id='active'",
    [JSON.stringify({ restartRecovery: { state: "awaiting_provider_receipt" } })]);
  store.upsertSessionTurn({ sessionId, ...binding, turnId: "turn", executionStatus: "blocked", startedAt: new Date().toISOString() });
  const expected = [{ kind: "active_session_turns", count: 1 }, { kind: "agent_work_queue", count: 3 }];
  assert.deepEqual(await offline(), expected);
  assert.deepEqual(readBackendUpgradeBlockers(store), expected);
  const details = readBackendUpgradeBlockers(store, true);
  assert.equal(details[0].details[0].reason, "blocked");
  const receipt = details[1].details.find(d => d.reason === "receipt_pending");
  assert.equal(receipt.project, "Demo");
  assert.equal(receipt.session, "Delivery");
  assert.ok(receipt.elapsedSeconds >= 0);
  assert.ok(!JSON.stringify(details).includes("private user message"));
});

test("data-root SQL rejects the main thread and validates named operations", async () => {
  await assert.rejects(executeDataRootDatabaseOperation("backup", {}), { code: "DATABASE_THREAD_BOUNDARY" });
  await assert.rejects(dataRootDatabaseOperation("exec", { sourcePath: "/unused" }), { code: "DATA_ROOT_OPERATION_INVALID" });
});

test("data-root worker performs backup and checks table counts without a live Store handle", async () => {
  const f = await fixture();
  try {
    await dataRootDatabaseOperation("backup", f);
    const verified = await dataRootDatabaseOperation("verify", { ...f, keyTables: ["sessions"] });
    assert.equal(verified.databaseIntegrity, "ok");
    assert.deepEqual(verified.keyRecordCounts, { sessions: 1 });
  } finally { await closeDataRootDatabaseWorkers(); await rm(f.directory, { recursive: true, force: true }); }
});

test("locked data-root preflight times out without blocking heartbeat and can be reopened", async () => {
  const f = await fixture();
  let locker;
  try {
    locker = new Worker(new URL("./fixtures/databaseExclusiveLockWorker.mjs", import.meta.url), { workerData: { databasePath: f.sourcePath } });
    await once(locker, "message");
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 5);
    try {
      await assert.rejects(dataRootDatabaseOperation("preflight", f, { timeoutMs: 100 }), { code: "STORE_READ_TIMEOUT" });
      assert.ok(ticks >= 5, `main-loop ticks while SQLite waited: ${ticks}`);
    } finally { clearInterval(timer); }
    const exited = once(locker, "exit"); locker.postMessage("release"); await exited;
    await closeDataRootDatabaseWorkers();
    assert.deepEqual(await dataRootDatabaseOperation("preflight", f), { count: 0, bytes: 0 });
  } finally { await locker?.terminate(); await closeDataRootDatabaseWorkers(); await rm(f.directory, { recursive: true, force: true }); }
});
