import {testWorkerAt} from "./helpers/testWorkerAt.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { AsyncCorptieStore } from "../src/store/asyncCorptieStore.mjs";
import { ProviderEventProjector } from "../src/application/providerEventProjector.mjs";
import { createSessionMessageOperation } from "../src/application/sessionMessageOperation.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { reconcileStartupExecution } from "../src/store/startupExecutionRepair.mjs";
import { recoverStartupExecutionOffMainThread } from "../src/store/startupExecutionRecoveryRunner.mjs";
import { createRuntimeFollowups, reconcileStartupQueue, runStartupMaintenanceSeries, scheduleBackendStartupMaintenance } from "../src/application/backendStartupMaintenance.mjs";
import { rejectUnavailableStoreRequest } from "../src/application/backendHttpGuards.mjs";

async function fixture(t, { dispatched = true, seedTurn = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), "corptie-startup-recovery-"));
  const store = new CorptieStore({ dbPath: join(root, "state.sqlite"), configPath: join(root, "config.json"),
    dataRoot: root, manageProcessEnvironment: false });
  t.after(async () => { await store.close({ checkpoint: false }); await rm(root, { recursive: true, force: true }); });
  await store.initialize({ resolveDataPath: false, initializeRuntimeIndexes: false });
  store.createAgent({ id: "agent:test", name: "Test", role: "independentContributor" });
  store.upsertSession({ id: "session:test", title: "Test", agentId: "agent:test", provider: "provider:test", status: "running" });
  const binding = { bindingId: "binding:test", providerId: "provider:test", providerSessionId: "thread:test", routingVersion: 1 };
  store.createUserMessageDelivery({ deliveryId: "delivery:test", messageId: "message:test",
    sessionId: "session:test", agentId: "agent:test", binding, text: "never replay this message" });
  store.claimAgentTask("message:test");
  if (dispatched) store.updateMessageDelivery("delivery:test", { status: "dispatching", attemptCount: 1, lastAttemptAt: new Date().toISOString() });
  if (seedTurn) store.upsertSessionTurn({ sessionId: "session:test", bindingId: binding.bindingId,
    routingVersion: 1, turnId: "turn:test", executionStatus: "running" });
  return store;
}

test("startup recovery is Worker-only and rejects non-durable stores", async () => {
  await assert.rejects(import("../src/store/startupExecutionRecoveryWorker.mjs"), { code: "DATABASE_WORKER_REQUIRED" });
  assert.throws(() => reconcileStartupExecution({}, {}), { code: "DATABASE_WORKER_REQUIRED" });
  await assert.rejects(recoverStartupExecutionOffMainThread({ dbPath: ":memory:" }), { code: "STARTUP_RECOVERY_PATH_REQUIRED" });
});

test("the recovery writer leaves health responsive and admission closed while SQLite is locked", async t => {
  const store = await fixture(t);
  let recovered = false;
  let admissions = 0;
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://localhost");
    const sendJson = (response, status, body) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(body)); };
    if (rejectUnavailableStoreRequest({ request, response, url, backendStoreReady: recovered, store, sendJson })) return;
    if (url.pathname === "/health") sendJson(response, 200, { storeReady: recovered });
    else { admissions += 1; sendJson(response, 200, {}); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const address = `http://127.0.0.1:${server.address().port}`;
  store.db.run("BEGIN IMMEDIATE");
  let locked = true;
  // These are the former synchronous entry points. The application bridge may
  // read only the path metadata while the Worker owns the SQLite connection.
  store.runInTransaction = () => assert.fail("recovery entered the main Store transaction");
  const recovery = reconcileStartupQueue(store, () => assert.fail("ordinary user work must not be replayed"))
    .then(counts => { recovered = true; return counts; });
  let beats = 0;
  const timer = setInterval(() => { beats += 1; }, 5);
  try {
    for (let i = 0; i < 3; i++) {
      assert.deepEqual(await (await fetch(`${address}/health`)).json(), { storeReady: false });
      const message = await fetch(`${address}/sessions/session:test/messages`, { method: "POST", body: "{}" });
      assert.equal(message.status, 503);
      assert.equal((await message.json()).code, "BACKEND_STORE_INITIALIZING");
      await delay(20);
    }
    assert.equal(recovered, false);
    assert.equal(admissions, 0);
    assert.ok(beats >= 3, "a busy recovery connection cannot block the main event loop");
    store.db.run("COMMIT"); locked = false;
    assert.deepEqual(await recovery, { tasks: 1, deliveries: 1, collaborationDeliveries: 0, sessionCollaborationDeliveries: 0, turns: 0 });
    assert.equal(store.getAgentTask("message:test").status, "running");
    assert.equal(store.getAgentTask("message:test").executionEvidence.restartRecovery.state, "awaiting_provider_receipt");
    assert.deepEqual(await (await fetch(`${address}/health`)).json(), { storeReady: true });
  } finally {
    clearInterval(timer);
    if (locked) { store.db.run("ROLLBACK"); locked = false; }
    await recovery.catch(() => {});
  }
});

test("a Worker statement failure rolls back every repair and publishes no registration", async t => {
  const store = await fixture(t);
  const tables = ["agent_operations", "message_deliveries", "session_items", "session_turns", "sessions"];
  const snapshot = () => tables.map(table => store.selectAll(`SELECT * FROM ${table}`));
  const before = snapshot();
  store.db.run("CREATE TRIGGER startup_repair_fault BEFORE UPDATE ON message_deliveries BEGIN SELECT RAISE(ABORT, 'injected recovery failure'); END");
  let notifications = 0;
  store.setStateDirtyListener(() => { notifications += 1; });
  await assert.rejects(reconcileStartupQueue(store, () => assert.fail("register before COMMIT")), /injected recovery failure/);
  assert.deepEqual(snapshot(), before);
  assert.equal(notifications, 0);
  store.db.run("DROP TRIGGER startup_repair_fault");
  const first = await reconcileStartupQueue(store, () => assert.fail("ordinary work was replayed"));
  assert.equal(first.tasks, 1);
  const repaired = snapshot();
  const second = await reconcileStartupQueue(store, () => assert.fail("ordinary work was replayed"));
  assert.equal(second.tasks, 0);
  assert.deepEqual(snapshot(), repaired);
});

const inline = source => new URL(`data:text/javascript,${encodeURIComponent(source)}`);

test("a crashed Worker rejects its lost completion receipt without retrying", async () => {
  const options = { dbPath: "startup-crash-test" };
  const settings = { createWorker: testWorkerAt(inline("process.exit(17)")) };
  const first = recoverStartupExecutionOffMainThread(options, settings);
  assert.equal(recoverStartupExecutionOffMainThread(options, settings), first, "one Worker per database");
  await assert.rejects(first, { code: "STARTUP_RECOVERY_OUTCOME_UNKNOWN" });
});

test("a timed-out writer retains its singleflight until exit and cannot start a competing retry", async () => {
  const options = { dbPath: "startup-timeout-test" };
  const settings = { timeoutMs: 5, createWorker: testWorkerAt(inline(`
    import { parentPort } from 'node:worker_threads';
    setTimeout(() => parentPort.postMessage({ok:true,result:{counts:{tasks:0},queued:[]}}), 150);
  `)) };
  const first = recoverStartupExecutionOffMainThread(options, settings);
  await assert.rejects(first, { code: "STARTUP_RECOVERY_OUTCOME_UNKNOWN" });
  assert.equal(recoverStartupExecutionOffMainThread(options, settings), first);
});

for (const phase of ["database-receipt", "provider-acknowledgement"]) {
  test(`lost ${phase} survives restart and late Provider facts settle the original message without replay`, async t => {
    const seed = await fixture(t, { dispatched: false, seedTurn: false });
    seed.upsertSession({ ...seed.getSession("session:test"), status: "complete" });
    const route = seed.createLogicalSessionRoute({ logicalSessionId: "logical:test", legacySessionId: "session:test",
      bindingId: "binding:test", providerId: "provider:test", providerThreadId: "thread:test",
      providerSessionId: "thread:test", boundCwd: seed.dataRoot });
    const paths = { dbPath: seed.dbPath, configPath: seed.configPath, dataRoot: seed.dataRoot };
    const port = new AsyncCorptieStore({ ...paths, readConcurrency: 1, writeTimeoutMs: 250,
      ...(phase === "database-receipt" ? {
        createWorker: testWorkerAt(new URL("./fixtures/messageDomainDelayedAcknowledgementWorker.mjs", import.meta.url)),
        config: { messageDomainTestFault: { method: "recordMessageDispatchReceipt", delayMs: 800 } }
      } : {}) });
    t.after(() => port.close());
    await port.initialize();
    const binding = { ...route.activeBinding, sessionId: "session:test", logicalSessionId: "logical:test", isCurrentRoute: true };
    const reference = { ...binding, metadata: { session: seed.getSession("session:test") } };
    let sends = 0;
    const operation = createSessionMessageOperation({ store: port, requireSessionReference: async () => reference,
      sessionBindingReadinessProbe: { verify: async () => ({ ready: true }), invalidateBinding() {} },
      sessionApplicationService: { sendMessage: async () => {
        sends++;
        if (phase === "provider-acknowledgement") throw Object.assign(new Error("Provider accepted but transport closed"), {
          code: "PROVIDER_TRANSPORT_CLOSED", dispatchState: "unknown" });
        return { turnId: "turn:late", delivery: "accepted" };
      } }, now: () => new Date().toISOString(), emitEvent() {}, providerTurnResponseWatchdog: { watch() {} } });
    if (phase === "database-receipt") {
      // The acknowledgement was lost but the receipt was not: the dispatch is
      // decided as committed and the command completes exactly once.
      await operation.sendUnifiedSessionMessage("session:test", "once", { deliveryId: "delivery:test" },
        { fromAgentWorkQueue: true, agentTask: seed.getAgentTask("message:test") });
    } else {
      await assert.rejects(operation.sendUnifiedSessionMessage("session:test", "once", { deliveryId: "delivery:test" },
        { fromAgentWorkQueue: true, agentTask: seed.getAgentTask("message:test") }), { code: "PROVIDER_TRANSPORT_CLOSED" });
    }
    await port.close({ writeGraceMs: 2000 });
    const recovered = await recoverStartupExecutionOffMainThread(paths);
    assert.deepEqual(recovered.queued, []);
    assert.equal(seed.getAgentTask("message:test").status, "running");
    assert.equal(seed.getAgentTask("message:test").executionEvidence.restartRecovery.state, "awaiting_provider_receipt");
    assert.equal(seed.getMessageDelivery("delivery:test").status,
      phase === "database-receipt" ? "processing" : "failed");
    const waiting = seed.getSessionItem("session:test", "message:test");
    assert.equal(waiting.executionBlock.code, "PROVIDER_RECEIPT_PENDING_AFTER_RESTART");
    assert.equal(waiting.userMessageStatus, phase === "database-receipt" ? "processing" : "unknown");
    const projector = new ProviderEventProjector({ store: seed });
    const event = type => ({ ...binding, turnId: "turn:late", type, providerEventId: `late:${type}`,
      receivedAt: new Date().toISOString(), occurredAt: new Date().toISOString(), payload: {} });
    seed.runInTransaction(() => projector.project({ binding, event: event("turn.started") }));
    assert.equal(seed.getMessageDelivery("delivery:test").providerTurnId, "turn:late");
    assert.equal(seed.getMessageDelivery("delivery:test").status, "processing");
    assert.equal(seed.getAgentTask("message:test").targetTurnId, "turn:late");
    assert.equal(seed.getSessionItem("session:test", "message:test").executionBlock, null);
    seed.runInTransaction(() => projector.project({ binding, event: event("turn.completed") }));
    assert.equal(seed.getMessageDelivery("delivery:test").status, "completed");
    assert.equal(seed.getSessionTurn("session:test", "binding:test", "turn:late").execution_status, "completed");
    await recoverStartupExecutionOffMainThread(paths);
    assert.equal(seed.getAgentTask("message:test").status, "completed");
    assert.equal(seed.getAgentTask("message:test").executionEvidence.restartRecovery.state, "resolved");
    assert.equal(sends, 1);
  });
}

test("restart restores only original never-dispatched queue IDs and keeps image references", async t => {
  const store = await fixture(t, { dispatched: false, seedTurn: false });
  const before = store.getMessageDelivery("delivery:test");
  store.updateAgentTask("message:test", { source: { type: "desktop", deliveryId: before.deliveryId,
    messageId: before.messageId, messageContent: { text: "one", images: [{ managedPath: "images/owned.png" }] } } });
  const registered = [];
  await reconcileStartupQueue(store, (...ids) => registered.push(ids));
  assert.deepEqual(registered, [["session:test", "message:test"]]);
  assert.equal(store.getAgentTask("message:test").status, "queued");
  assert.equal(store.getAgentTask("message:test").startedAt, null);
  assert.deepEqual(store.getAgentTask("message:test").source.messageContent.images, [{ managedPath: "images/owned.png" }]);
  assert.deepEqual(store.getMessageDelivery("delivery:test"), before);
});

test('restart restores direct user IDs but holds uncertain runtime intents and retires unstarted automation', async t => {
  const store = await fixture(t, { dispatched: false, seedTurn: false });
  store.updateAgentTask('message:test', { status: 'completed' });
  store.updateMessageDelivery('delivery:test', { status: 'completed' });
  const binding = { bindingId: 'binding:test', providerId: 'provider:test', providerSessionId: 'thread:test', routingVersion: 1 };
  const add = (id, type = 'desktop') => store.createUserMessageDelivery({ deliveryId: `delivery:${id}`, messageId: id,
    sessionId: 'session:test', agentId: 'agent:test', binding, text: id, source: { type } });
  add('desktop'); add('remote', 'remote-client'); add('automation', 'scheduled_session_task');
  add('withdrawn'); store.updateAgentTask('withdrawn', { status: 'cancelled' }); store.updateMessageDelivery('delivery:withdrawn', { status: 'cancelled' });
  add('intent'); store.updateAgentTask('intent', { source: { type: 'desktop', runtimeDispatchAttempted: true } });
  for (let boot = 0; boot < 2; boot++) {
    const registered = [];
    await reconcileStartupQueue(store, (_session, id) => registered.push(id));
    assert.deepEqual(registered.sort(), ['desktop', 'remote']);
    assert.equal(store.getAgentTask('intent').executionEvidence.restartRecovery.state, 'awaiting_provider_receipt');
    assert.equal(store.getMessageDelivery('delivery:intent').status, 'failed');
    assert.equal(store.getAgentTask('automation').status, 'failed');
    assert.equal(store.getAgentTask('withdrawn').status, 'cancelled');
  }
});

test("child delivery recovery runs after an unrelated Git recovery failure", async () => {
  const idle = async () => [];
  let calls = 0;
  const tracked = [];
  scheduleBackendStartupMaintenance({
    taskDeletionService:{recoverInterruptedDeletions:idle}, trackStartupMaintenance:work=>tracked.push(work),
    runProviderStartupMaintenance:idle, reconcileEntityWorkerSessionsAtStartup:idle, reconcileProjectChatsAtStartup:idle,
    scheduledSessionTaskService:{start(){}},runtimeActivity:{startQueueTimer(){}},tickAgentWorkQueue:idle,
    artifactService:{runStartupMaintenance:idle},worktreeIntegrationJobService:{recover:async()=>{throw new Error("archived task");}},
    childTaskDeliveryService:{recover:async()=>{calls++;}},feishuGateway:{initialize:idle,status:()=>({})},
    skillRegistryService:{repairLegacyRegistrations:async()=>({repaired:[],skipped:[]})},
    legacySessionHistoryRepairService:{run:async()=>({})}
  });
  await new Promise(resolve=>setImmediate(resolve));
  await Promise.all(tracked);
  assert.equal(calls,1);
});

test("background Store repairs yield, run one at a time and isolate a failed pass", async () => {
  const order = [];
  const repair = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const done = runStartupMaintenanceSeries({
    repair: async () => {
      order.push("repair");
      entered.resolve();
      await repair.promise;
      throw new Error("fixture repair failure");
    },
    history: () => order.push("history")
  });
  assert.deepEqual(order, []);
  await entered.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(order, ["repair"]);
  repair.resolve();
  await done;
  assert.deepEqual(order, ["repair", "history"]);
});

test("recovery follow-ups run serially on backend readiness without a client", async () => {
  const order = [];
  const queue = createRuntimeFollowups();
  const entered = Promise.withResolvers();
  const first = Promise.withResolvers();
  const budget = queue.run(async () => {
    order.push("budget");
    entered.resolve();
    await first.promise;
  });
  const checklist = queue.run(() => order.push("checklist"));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(order, [], "events from recovery must wait for its commit");
  queue.start();
  queue.start();
  await entered.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(order, ["budget"]);
  first.resolve();
  await Promise.all([budget, checklist]);
  await assert.rejects(queue.run(() => { throw new Error("fixture"); }), /fixture/);
  await queue.run(() => order.push("late"));
  assert.deepEqual(order, ["budget", "checklist", "late"]);
});

test("a pending Provider history read does not hold up the next runtime event", async () => {
  const runtime = createRuntimeFollowups(), history = createRuntimeFollowups();
  const slow = Promise.withResolvers(), entered = Promise.withResolvers();
  history.run(() => { entered.resolve(); return slow.promise; });
  history.start();
  runtime.start();
  await entered.promise;
  let handled = false;
  await runtime.run(() => { handled = true; });
  await runtime.idle();
  assert.equal(handled, true);
  slow.resolve();
  await history.idle();
});
