import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { AsyncCorptieStore } from "../src/store/asyncCorptieStore.mjs";
import { RESTART_INTERRUPTION } from "../src/store/startupExecutionRepair.mjs";
import { recoverStartupExecutionOffMainThread } from "../src/store/startupExecutionRecoveryRunner.mjs";
import { AsyncCoordinationProgressService } from "../src/application/asyncCoordinationServices.mjs";
import { createSessionChannelDeliveryOperation } from "../src/application/sessionChannelDeliveryOperation.mjs";
import { handleSessionTimelineHttpRequest } from "../src/application/sessionTimelineHttpApi.mjs";
import { createCoordinationProgressRecords } from "../src/store/repositories/business/coordinationProgress.mjs";
import { turnOperation } from "../src/store/sessionSyncRead.mjs";

const timestamp = "2026-12-14T08:28:23.000Z";
async function fixture(t, setup) {
  const dataRoot = await mkdtemp(join(tmpdir(), "corptie-shadow-"));
  const paths = { dataRoot, dbPath: join(dataRoot, "db.sqlite"), configPath: join(dataRoot, "config.json") };
  const seed = new CorptieStore({ ...paths, manageProcessEnvironment: false });
  t.after(() => rm(dataRoot, { recursive: true, force: true }));
  await seed.initialize({ resolveDataPath: false });
  try {
    seed.createAgent({ id: "agent", name: "Agent" });
    seed.createProject({id:"work:shadow", name:"Recovery"});
    for (const id of ["main", "shadow"]) {
      const logicalSessionId = "logical:" + id;
      seed.createOwnedSession({ logicalSessionId, projectId: "work:shadow", sessionKind: "worker",
        title: id, agentId: "agent", providerId: "test" });
      seed.upsertSession({ ...seed.getSession(logicalSessionId), status: "complete" });
      seed.createLogicalSessionRoute({ logicalSessionId, legacySessionId: logicalSessionId, sessionKind: "worker",
        projectId: "work:shadow", bindingId: "b:" + id, providerThreadId: id, providerId: "test",
        providerSessionId: id, boundCwd: dataRoot });
    }
    seed.db.run(`INSERT INTO coordination_shadow_sessions
      (main_session_id,parent_worker_session_id,shadow_session_id,state,scope_json,created_at,updated_at)
      VALUES ('logical:main','logical:main','logical:shadow','ready','{}',?,?)`, [timestamp, timestamp]);
    setup(seed);
  } finally { await seed.close(); }
  const db = new DatabaseSync(paths.dbPath, { readOnly: true });
  t.after(() => db.close());
  return { paths, db, async worker() {
    const store = new AsyncCorptieStore({ ...paths, readConcurrency: 1 });
    await store.initialize();
    t.after(() => store.close());
    return store;
  } };
}

function channelTask(seed, id, waiting = false) {
  const operationId = "delivery:" + id, messageId = "message:" + id;
  seed.db.run(`INSERT OR IGNORE INTO session_collaboration_channels
    (channel_id,session_a_id,session_b_id,status,requested_by_session_id,created_at,updated_at)
    VALUES ('channel','logical:main','logical:shadow','active','logical:main',?,?)`, [timestamp, timestamp]);
  seed.db.run(`INSERT INTO session_collaboration_messages
    (message_id,channel_id,sender_session_id,recipient_session_id,body,idempotency_key,created_at)
    VALUES (?,'channel','logical:main','logical:shadow','text',?,?)`, [messageId, id, timestamp]);
  seed.db.run(`INSERT INTO session_collaboration_deliveries
    (delivery_id,message_id,recipient_session_id,status,created_at,updated_at)
    VALUES (?,?,'logical:shadow','queued',?,?)`, [id, messageId, timestamp, timestamp]);
  seed.enqueueAgentTask({ operationId, channelDeliveryId: id, sessionId: "logical:shadow", agentId: "agent", kind: "collaboration",
    priority: 50, text: "text", source: { type: "session_channel", deliveryId: id, messageId, runtimeDispatchAttempted: true,
      ...(waiting && { dispatchBlock: { code: "PROVIDER_RECEIPT_PENDING" } }) } });
  seed.db.run(`UPDATE agent_operations SET status='running',started_at=?,execution_evidence_json=? WHERE operation_id=?`,
    [timestamp, JSON.stringify(waiting ? { restartRecovery: {
      state: "awaiting_provider_receipt", reason: "DISPATCH_ACKNOWLEDGMENT_UNAVAILABLE" } } : {}), operationId]);
  return seed.getAgentTask(operationId);
}

test("Channel resume fails before admission, releases the lane and never sends", async t => {
  let task;
  const f = await fixture(t, seed => { task = channelTask(seed, "resume"); });
  const store = await f.worker();
  let sends = 0;
  const { dispatchSessionChannelDelivery } = createSessionChannelDeliveryOperation({
    store: { query: async () => "stopped", command: () => assert.fail("must not admit") },
    resumeSession: async () => { throw Object.assign(new Error("Internal error"), { code: -32603 }); },
    sendMessage: async () => { sends++; }
  });
  const error = await dispatchSessionChannelDelivery("resume", { providerSessionId: "logical:shadow" }).catch(e => e);
  assert.equal(error.dispatchState, "not_sent");
  assert.equal(error.code, "CHANNEL_PREPARATION_FAILED");
  const result = await store.settleRuntimeQueueDispatch(task, { state: "failed", code: error.code, message: error.message });
  assert.equal(result.status, "failed");
  assert.equal(result.source.runtimeDispatchAttempted, undefined);
  assert.equal(sends, 0);
  const delivery = f.db.prepare("SELECT * FROM session_collaboration_deliveries").get();
  assert.equal(delivery.status, "failed");
  assert.equal(delivery.next_attempt_at, null);
  assert.equal(f.db.prepare("SELECT count(*) n FROM message_deliveries").get().n, 0);
});

test("a lost admission acknowledgment is never classified as a resume failure", async () => {
  const loss = Object.assign(new Error("ack lost"), { outcome: "unknown" });
  const operation = createSessionChannelDeliveryOperation({
    store: { query: async () => "idle", command: async () => { throw loss; } }
  });
  await assert.rejects(operation.dispatchSessionChannelDelivery("id", { providerSessionId: "logical:shadow" }),
    error => error === loss && !error.dispatchState);
});

for (const id of ["old", "batch", "attempt"]) {
  test("startup checks original Channel evidence twice without replay: " + id, async t => {
    const f = await fixture(t, seed => {
      channelTask(seed, id, true);
      if (id === "old") seed.db.run(`UPDATE session_collaboration_deliveries SET status='failed',attempt_count=2147483647,
        last_error=? WHERE delivery_id='old'`, [RESTART_INTERRUPTION]);
      if (id === "attempt") seed.db.run("UPDATE session_collaboration_deliveries SET attempt_count=1");
      if (id === "batch") seed.db.run(`INSERT INTO session_collaboration_batches
        (batch_id,operation_id,channel_id,recipient_session_id,status,created_at,updated_at)
        VALUES ('one','delivery:batch','channel','logical:shadow','dispatching',?,?)`, [timestamp, timestamp]);
    });
    for (let i = 0; i < 2; i++) {
      const { queued } = await recoverStartupExecutionOffMainThread(f.paths);
      assert.deepEqual(queued, []);
      const row = f.db.prepare("SELECT * FROM agent_operations WHERE operation_id=?").get("delivery:" + id);
      assert.equal(row.status, id === "old" ? "failed" : "running");
      assert.equal(JSON.parse(row.execution_evidence_json).restartRecovery.state,
        id === "old" ? "not_sent" : "awaiting_provider_receipt");
    }
  });
}

test("repeated mailbox checks do not advance the dependency version or append duplicate events", async t => {
  let task;
  const f = await fixture(t, seed => {
    task = seed.enqueueAgentTask({ operationId: "queued", sessionId: "logical:shadow", agentId: "agent", kind: "user",
      priority: 50, text: "work", source: { type: "mailbox_event", mailboxMessageId: "mailbox:queued" } });
  });
  const store = await f.worker();
  const facts = () => f.db.prepare(`SELECT archive_dependency_version,
    (SELECT count(*) FROM session_events WHERE type='SessionMailboxChanged') AS events FROM sessions WHERE id='logical:shadow'`).get();
  const reason = { kind: "waiting", code: "SESSION_BUSY", message: "busy" };
  const first = await store.recordRuntimeQueueBlock(task, reason);
  const after = facts();
  assert.equal(after.events, 1);
  await store.recordRuntimeQueueBlock(first, { ...reason });
  assert.deepEqual(facts(), after);
  await store.recordRuntimeQueueBlock(first, { ...reason, message: "different" });
  assert.equal(facts().events, 2);
});

test("recent history uses the per-session time index, retains failures, and leaves chat untouched", async t => {
  const f = await fixture(t, seed => {
    function turn(i, code) {
      const time = new Date(Date.parse(timestamp) + i * 1000).toISOString();
      seed.db.run(`INSERT INTO session_turns(session_id,binding_id,routing_version,turn_id,execution_status,started_at,ended_at,failure_json,updated_at)
        VALUES ('logical:shadow','b:shadow',1,?,?,?,?,?,?)`, ["coordination:" + i, code ? "failed" : "completed", time, time,
        code ? JSON.stringify({ code, message: "diagnostic " + i }) : null, time]);
    }
    for (let i = 0; i < 21; i++) turn(i);
    turn(21, "CHECKLIST_CONTINUATION_RETIRED");
    assert.equal(seed.getSession("logical:shadow").executionTurn.status, "cancelled");
    const retired = turnOperation(seed.getSessionTurn("logical:shadow", "b:shadow", "coordination:21"));
    assert.equal(retired.outcome, "stopped");
    assert.equal(retired.error, undefined);
    turn(22, "COORDINATION_MODEL_TIMEOUT");
    assert.equal(seed.getSession("logical:shadow").executionStatus, "failed");
    assert.equal(turnOperation(seed.getSessionTurn("logical:shadow", "b:shadow", "coordination:22")).outcome, "failed");
    turn(23);
    assert.equal(seed.getSession("logical:shadow").executionStatus, "completed");
  });
  const store = await f.worker();
  const progress = new AsyncCoordinationProgressService({ store });
  const { turns, shadowRole } = await progress.history("logical:shadow");
  assert.equal(shadowRole, "summary");
  assert.equal(turns.length, 20);
  assert.equal(turns[0].turnId, "coordination:23");
  assert.equal(turns[1].reason, "diagnostic 22");
  assert.equal(turns[2].failureCode, "CHECKLIST_CONTINUATION_RETIRED");
  assert.deepEqual(await progress.history("logical:main"), { turns: [] });
  const response = await new Promise(resolve => handleSessionTimelineHttpRequest({
    request: { method: "GET" }, url: new URL("http://localhost/sessions/logical%3Ashadow/coordination-history"), store,
    sendJson: (_, status, body) => resolve({ status, body }), unifiedErrorStatus: () => 500
  }));
  assert.deepEqual(response, { status: 200, body: { turns, shadowRole } });
  assert.equal(f.db.prepare("SELECT count(*) n FROM session_items").get().n, 0);
  const explain = createCoordinationProgressRecords({
    selectAll: (sql, params) => f.db.prepare("EXPLAIN QUERY PLAN " + sql).all(...params)
  }).recentTurns({ sessionId: "logical:shadow" }).map(row => row.detail).join("\n");
  assert.match(explain, /idx_session_latest_settled_time/);
  assert.doesNotMatch(explain, /SCAN session_turns|TEMP B-TREE/);
});
