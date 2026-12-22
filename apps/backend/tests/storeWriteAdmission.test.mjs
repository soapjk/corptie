import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AsyncCorptieStore } from "../src/store/asyncCorptieStore.mjs";
import { migrateStoreOffMainThread } from "../src/store/storeMigrationRunner.mjs";
import { probeStoreWrite, writeProbes } from "../src/store/storeWriteAdmission.mjs";
import { storeDomainOperations } from "../src/store/storeDomainContract.mjs";
import { requiresFreshRead } from "../src/store/queryCachePolicy.mjs";
import { CoordinationShadowDatabaseService } from "../src/store/coordinationShadowDatabaseService.mjs";
import { SqliteQueryObservability } from "../src/store/queryObservability.mjs";
import { DatabaseWorkerActivity, databaseActivity } from "../src/store/databaseWorkerActivity.mjs";
import { StoreTransactionCoordinator } from "../src/store/storeTransactionCoordinator.mjs";

const reads = ["pollAutomationNotifications", "channelMailboxShouldWake", "coordinationShadowCaptureAutomationOwner",
  "taskCoordinationValidateMailbox", "prepareStartupSessionInventory"];
test("read-only operations are fresh reads and only declared writes may short-circuit", () => {
  for (const method of reads) {
    assert.equal(storeDomainOperations[method].kind, "read", method);
    assert.ok(requiresFreshRead(method), method);
  }
  for (const method of Object.keys(writeProbes)) assert.equal(storeDomainOperations[method].kind, "write", method);
});

test("SQLite enforces read-only probes and restores normal writes on failure", () => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec("CREATE TABLE attempts(n)");
    const handlers = { probeRuntimeQueueDecision() { database.exec("INSERT INTO attempts VALUES(1)"); } };
    assert.throws(() => probeStoreWrite({ db: { database } }, "decideRuntimeQueueOperation", [], handlers, fn => fn()), /readonly/);
    assert.equal(database.prepare("SELECT COUNT(*) n FROM attempts").get().n, 0);
    database.exec("INSERT INTO attempts VALUES(2)");
  } finally { database.close(); }
});

const claim = { environment: "development", now: "2026-02-01T00:00:00.000Z",
  leaseUntil: "2026-02-01T00:01:00.000Z", leaseOwner: "host:one" };
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "corptie-write-admission-"));
  const paths = { dbPath: join(directory, "db.sqlite"), configPath: join(directory, "config.json"), dataRoot: directory };
  const stores = [];
  let db;
  t.after(async () => {
    db?.close();
    await Promise.all(stores.map(store => store.close()));
    await rm(directory, { recursive: true, force: true });
  });
  await migrateStoreOffMainThread(paths);
  async function open() {
    const store = new AsyncCorptieStore({ ...paths, readConcurrency: 1, startupTimeoutMs: 15000 });
    stores.push(store);
    await store.initialize();
    return store;
  }
  const store = await open();
  db = new DatabaseSync(paths.dbPath);
  return { store, db, open };
}

test("real WAL workers answer unchanged requests while a different connection owns the writer", { timeout: 40000 }, async t => {
  const { store, db } = await fixture(t);
  await store.createSession({ id: "test", status: "idle", provider: "mock", title: "Local" });
  await store.initializeReliableMessageSchema();
  await store.initializeClientImageUploadSchema();
  await store.initializeBenchmarkSchema();
  await store.ensureFirstRunAssistantGreeting("test");
  const builtin = { command: "node", args: ["test"], cwd: "/tmp" };
  await store.ensureBuiltinComputerUse(builtin);
  await store.setRuntimeState("worktree:auto-follow:v1", { w: { revision: 7, enabled: true } });
  const request = { operationId: "test:repeat", args: [{ kind: "local_user" }, []] };
  assert.equal(await store.recordArtifactSearchUsage(request), true);
  const command = { principal: "client", requestId: "local:1", sessionId: "test", kind: "send", fingerprint: "hash" };
  assert.equal((await store.claimClientCommandReceipt(command)).inserted, true);
  assert.equal((await store.settleClientCommandReceipt("client", "local:1", "accepted", null, {})).changed, true);
  const receipts = () => db.prepare("SELECT count(*) AS n FROM store_write_receipts").get().n;
  const before = receipts();
  let changes = 0;
  store.setStateDirtyListener(() => changes++);
  db.exec("BEGIN IMMEDIATE");
  try {
    assert.equal(await store.initializeBenchmarkSchema(), true);
    assert.deepEqual(await store.initializeReliableMessageSchema(), { ready: true });
    assert.deepEqual(await store.initializeClientImageUploadSchema(), { ready: true });
    assert.deepEqual(await store.reconcileInterruptedSkillInstallations(), []);
    assert.equal(await store.ensureFirstRunAssistantGreeting("test"), true);
    assert.equal((await store.ensureBuiltinComputerUse(builtin)).command, "node");
    assert.equal((await store.claimClientCommandReceipt(command)).inserted, false);
    await assert.rejects(store.claimClientCommandReceipt({ ...command, fingerprint: "changed" }), { code: "IDEMPOTENCY_CONFLICT" });
    assert.equal((await store.settleClientCommandReceipt("client", "local:1", "accepted", null, {})).changed, false);
    assert.deepEqual(await store.synchronizeMailboxQueuePage(), { queued: [], nextCursor: 0 });
    assert.deepEqual(await store.synchronizeChannelDeliveryQueue(), { queued: [], hasMore: false, nextCursor: 0 });
    assert.equal(await store.channelMailboxRecoverInterruptedBatches(), undefined);
    assert.equal(await store.channelMailboxReconcileUncertainBatches(), undefined);
    assert.equal(await store.sessionChannelClaimDelivery("missing"), null);
    assert.deepEqual(await store.channelMailboxCandidates("missing"), []);
    assert.equal(await store.channelMailboxWaitMs("missing"), 0);
    assert.equal(await store.coordinationShadowChannelRecipient({ message: { senderSessionId: "test", recipientSessionId: "other" } }), null);
    await assert.rejects(store.sessionChannelResolveDeliveryRoute("missing"), { code: "CHANNEL_DELIVERY_ENVELOPE_MISSING" });
    assert.equal(await store.removeUnstartedCoordinationMessage("test", "missing"), false);
    assert.deepEqual(await store.recoverProviderTerminalEffects(), { recovered: 0 });
    assert.deepEqual(await store.reconcileWorkerSessionExecutionPage(), { aligned: 0, nextCursor: null });
    assert.equal((await store.settleTaskSessionExecution("test")).changed, false);
    assert.equal((await store.settleWorkerSessionWorkspaceContinuation("missing")).changed, false);
    assert.deepEqual(await store.claimDueScheduledSessionTasks(claim), []);
    assert.equal(await store.maintainCleanupClaims("host", []), undefined);
    assert.equal((await store.changeWorktreeAutoFollow("w", 7, { enabled: true })).changed, false);
    assert.equal((await store.changeWorktreeAutoFollow("w", 6, { enabled: false })).conflict, true);
    assert.equal((await store.decideRuntimeQueueOperation({ operationId: "missing" })).task, null);
    assert.equal(await store.recordRuntimeQueueBlock({ operationId: "missing" }, {}), null);
    assert.equal(await store.releaseLiveQueuedMessage("test", "missing"), false);
    assert.equal(await store.claimCoordinationEffect("missing"), null);
    assert.equal(await store.claimProviderTerminalEffect("missing"), null);
    assert.equal(await store.advanceFeishuDeliveryCursor("test", 1), null);
    assert.deepEqual(await store.feishuDeliveredItemIds("missing", []), []);
    assert.deepEqual(await store.drainArtifactIndexJobs(), { processed: 0, hasMore: false });
    assert.deepEqual(await store.cleanupClientImageUploads(), { removed: 0 });
    assert.deepEqual(await store.pruneExpiredReliableMessageReceipts(claim.now), { removed: 0 });
    assert.equal(await store.drainSessionErasurePage("missing"), null);
    assert.equal(await store.advanceSessionErasure("missing", "complete"), undefined);
    assert.equal(await store.acknowledgeProviderOutbox("missing"), false);
    assert.equal((await store.markProductEventPublished("product-event:missing")).published, true);
    assert.equal(await store.acknowledgeKnowledgeEffect("missing"), true);
    assert.equal(await store.sessionMailboxReportDispatchBlock({ status: "queued" }), undefined);
    assert.equal(await store.sessionMailboxValidateOperation({ source: {} }), undefined);
    const work = { operationId: "missing", sessionId: "test", source: {} };
    assert.equal(await store.sessionMailboxCanDispatchOperation(work), true);
    assert.equal((await store.sessionMailboxDispatchDecision(work)).allowed, true);
    assert.equal((await store.markSessionMessagesRead("test", 0, true)).changed, false);
    assert.equal((await store.pollAutomationNotifications("development", null)).reset, true);
    assert.deepEqual(await store.prepareStartupSessionInventory(), []);
    assert.equal(await store.coordinationShadowCaptureAutomationOwner("test", {}), null);
    assert.ok(!await store.channelMailboxShouldWake("missing"));
    await assert.rejects(store.taskCoordinationValidateMailbox({}, {}), { code: "COORDINATION_AUTHORIZATION_REVOKED" });
    assert.equal(await store.recordArtifactSearchUsage(request), true);
    await assert.rejects(store.recordArtifactSearchUsage({ ...request, args: [] }), { code: "IDEMPOTENCY_CONFLICT" });
    assert.equal(changes, 0);
  } finally { db.exec("ROLLBACK"); }
  assert.equal(receipts(), before);
  assert.equal((await store.changeWorktreeAutoFollow("w", 7, { enabled: false })).changed, true);
  assert.equal(receipts(), before + 1);
  assert.equal(changes, 1);
  db.exec("DROP INDEX client_message_receipts_expiry");
  await store.initializeReliableMessageSchema();
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='client_message_receipts_expiry'").get());
  assert.equal(receipts(), before + 2);
});

test("competing workers recheck leases under the writer and preserve poll versions", { timeout: 40000 }, async t => {
  const { store, open } = await fixture(t);
  const other = await open();
  const task = await store.createScheduledSessionTask({
    automationId: "automation:race", logicalSessionId: "logical:test", name: "poll",
    message: { text: "check" }, scheduleType: "process", timezone: "UTC",
    missedPolicy: "coalesce_once", sourceType: "session", sourceId: "logical:test",
    environment: claim.environment, createdAt: claim.now, nextRunAt: claim.now, expiresAt: "2027-01-01T00:00:00.000Z"
  });
  const claimed = (await Promise.all([store.claimDueScheduledSessionTasks(claim),
    other.claimDueScheduledSessionTasks({ ...claim, leaseOwner: "host:two" })])).flat();
  assert.equal(claimed.length, 1);
  const patch = { processState: { status: "running" }, nextRunAt: claim.leaseUntil, leaseOwner: null, leaseExpiresAt: null };
  const result = await store.updateScheduledSessionTask(task.automationId, patch, task.resourceVersion);
  assert.equal(result.resourceVersion, task.resourceVersion + 1);
  assert.equal(result.leaseOwner, null);
  assert.deepEqual(result.processState, patch.processState);
  assert.deepEqual(result.message, task.message);
  await assert.rejects(other.updateScheduledSessionTask(task.automationId, patch, task.resourceVersion), { code: "RESOURCE_VERSION_CONFLICT" });
});

test("mailbox redirection starts with the task recipients, including deleted sessions, and ignores started mail", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE sessions(id PRIMARY KEY,deleted_at,session_kind,project_id);
      CREATE TABLE logical_sessions(logical_session_id PRIMARY KEY,legacy_session_id UNIQUE,deleted_at,session_kind,project_id);
      CREATE TABLE session_mailbox_messages(sequence INTEGER PRIMARY KEY,message_id,recipient_session_id,operation_id,
        disposition DEFAULT 'pending',channel_delivery_id,adopted_turn_id,intent,authorization_json DEFAULT '{"purpose":"shadow_report"}');
      CREATE INDEX idx_session_mailbox_pending ON session_mailbox_messages(recipient_session_id,disposition,intent,sequence);
      CREATE TABLE agent_operations(operation_id PRIMARY KEY,session_id,status,target_turn_id,started_at,source_json DEFAULT '{}',execution_evidence_json DEFAULT '{}');
      INSERT INTO sessions VALUES('s','deleted','worker','p'),('peer',NULL,'worker','p');
      INSERT INTO logical_sessions VALUES('owner',NULL,'deleted','worker','p'),('outside','peer',NULL,'worker','p');
      INSERT INTO agent_operations(operation_id,session_id,status,started_at) VALUES('a','s','cancelled',NULL),('b','s','queued',1),('c','peer','queued',NULL);
      INSERT INTO session_mailbox_messages(message_id,recipient_session_id,operation_id) VALUES('one','owner','a'),('two','owner','b'),('three','outside','c');`);
    const moved = [];
    const store = { selectAll(sql, args) {
      const plan = db.prepare("EXPLAIN QUERY PLAN " + sql).all(...args).map(row => row.detail);
      assert.ok(plan.some(s => /SEARCH mm USING .*idx_session_mailbox_pending.*recipient_session_id=.*disposition=/.test(s)), plan.join("\n"));
      return db.prepare(sql).all(...args);
    } };
    const context = { store, owner: () => ({ task: { id: "owner" } }), resolveRecipient: () => ({ status: "ready", sessionId: "new" }) };
    const mailbox = { retargetUnstarted(id) { moved.push(id); return true; } };
    const run = probe => CoordinationShadowDatabaseService.prototype.reconcileMailbox.call(context, mailbox, "main", probe, "owner");
    assert.equal(run(true), true);
    assert.deepEqual(moved, []);
    run(false);
    assert.deepEqual(moved, ["one"]);
    db.exec("UPDATE session_mailbox_messages SET disposition='ignored' WHERE message_id='one'");
    assert.equal(run(true), false);
  } finally { db.close(); }
});

test("slow logs are emitted outside transactions and lock age is separate from total request age", () => {
  const logs = [], metrics = new SqliteQueryObservability({ slowQueryMilliseconds: 0, logger: { warn: log => logs.push(log) } });
  const activity = new DatabaseWorkerActivity("fixture", "write", 0);
  activity.attach({ threadId: 1 });
  try {
    activity.startedAt -= 10000;
    const db = { run(sql) {
      if (sql === "BEGIN IMMEDIATE") assert.equal(databaseActivity("fixture")[0].writeTransaction, "begin_immediate");
    } };
    const tx = new StoreTransactionCoordinator({ readDatabase: () => db });
    const timings = {};
    metrics.deferSlowQueries = true;
    tx.runInTransaction(() => {
      const info = databaseActivity("fixture")[0];
      assert.equal(info.writeTransaction, "acquired");
      assert.ok(info.elapsedMs - info.transactionElapsedMs > 9000);
      metrics.measure("SELECT 'confidential'", "example", "selectOne", () => null);
      assert.equal(logs.length, 0);
    }, { statement: activity.statement, timings });
    metrics.flushSlowQueries();
    assert.equal(logs.length, 1);
    assert.doesNotMatch(logs[0], /confidential/);
    assert.equal(databaseActivity("fixture")[0].writeTransaction, undefined);
    assert.ok(timings.commitMs >= 0 && timings.writeTransactionMs >= timings.commitMs);
  } finally { activity.close(); metrics.close(); }
});

test("Session dispatch audit writes use their own identities without a knowledge receipt lookup", () => {
  for (const name of ["stageStandaloneMemoryAudit", "settleStandaloneMemoryAudit", "projectDispatchAudit"]) {
    assert.equal(storeDomainOperations[name].kind,"write");
    assert.equal(Object.hasOwn(writeProbes,name),false);
  }
});
