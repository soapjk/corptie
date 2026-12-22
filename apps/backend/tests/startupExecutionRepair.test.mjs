import assert from "node:assert/strict";
import test from "node:test";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { recoverStartupExecutionOffMainThread } from "../src/store/startupExecutionRecoveryRunner.mjs";

test("restart retains the original undelivered chat and never replays cancelled, attempted, ambiguous or autonomous work", async t => {
  const directory = await mkdtemp(join(tmpdir(), "corptie-chat-restart-"));
  const dbPath = join(directory, "fixture.sqlite");
  const configPath = join(directory, "config.json");
  const store = new CorptieStore({ dbPath, configPath, dataRoot: directory, manageProcessEnvironment:false });
  await store.initialize({resolveDataPath:false});
  t.after(async () => { await store.close(); await rm(directory, { recursive: true, force: true }); });
  store.createAgent({id:"agent:test",name:"Test"});
  const sessionId="session:worker";
  store.upsertSession({id:sessionId,title:"Worker",agentId:"agent:test",provider:"test",status:"complete"});
  const add=(id,type="desktop")=>store.createUserMessageDelivery({deliveryId:`d:${id}`,messageId:id,sessionId,
    agentId:"agent:test",binding:{bindingId:"b",providerId:"test",providerSessionId:"p",routingVersion:1},
    text:"继续",source:{type,dispatchBlock:{kind:"waiting",code:"WORKTREE_CONFLICT_OR_RECOVERY"}}});
  const current = add("current");
  assert.equal(current.task.operationId, "current");
  assert.equal(current.task.source.deliveryId, "d:current");
  assert.equal(Object.hasOwn(current.task, "taskId"), false);
  add("mobile","remote-client");add("auto","scheduled_session_task");
  add("withdrawn");store.updateAgentTask("withdrawn",{status:"cancelled"});store.updateMessageDelivery("d:withdrawn",{status:"cancelled"});
  add("attempted");store.updateMessageDelivery("d:attempted",{attemptCount:1,lastAttemptAt:new Date().toISOString()});
  add("unknown");store.updateMessageDelivery("d:unknown",{status:"failed",providerTurnId:"turn:unknown"});
  add("running");store.updateAgentTask("running",{status:"running"});
  for (let boot=0;boot<2;boot++) {
    const { queued } = await recoverStartupExecutionOffMainThread({ dbPath, configPath, dataRoot: directory });
    const registrations = queued.map(([id, session]) => { assert.equal(session, sessionId); return id; });
    assert.deepEqual(registrations.sort(),["current","mobile"]);
    for (const id of registrations) {
      assert.equal(store.getAgentTask(id).status,"queued");
      assert.equal(store.getMessageDelivery(`d:${id}`).status,"queued");
      assert.notEqual(store.getSessionItem(sessionId,id).status,"failed");
    }
  }
  assert.equal(store.getAgentTask("auto").status, "failed");
  for (const id of ["attempted", "unknown", "running"]) {
    assert.equal(store.getAgentTask(id).executionEvidence.restartRecovery.state, "awaiting_provider_receipt");
  }
  assert.equal(store.getAgentTask("withdrawn").status,"cancelled");
});

test("startup repair rolls back partial failure and a successful retry is idempotent", async () => {
  const store = new CorptieStore({
    dbPath: ":memory:", configPath: "/unused-startup-repair-config", manageProcessEnvironment: false
  });
  try {
    await store.initialize({ resolveDataPath: false });
    store.createAgent({ id: "agent:test", name: "Test", role: "independentContributor" });
    store.upsertSession({ id: "session:test", title: "Test", agent: "Test",
      agentId: "agent:test", provider: "provider:test", status: "running" });
    const binding = { bindingId: "binding:test", providerId: "provider:test",
      providerSessionId: "thread:test", routingVersion: 1 };
    store.createUserMessageDelivery({ deliveryId: "delivery:test", messageId: "message:test",
      sessionId: "session:test", agentId: "agent:test", binding, text: "preserve until commit" });
    store.claimAgentTask("message:test");
    store.updateMessageDelivery("delivery:test", { status: "dispatching", attemptCount: 1, lastAttemptAt: new Date().toISOString() });
    store.upsertSessionTurn({ sessionId: "session:test", bindingId: binding.bindingId,
      routingVersion: 1, turnId: "turn:test", executionStatus: "running" });
    const tables = ["agent_operations", "message_deliveries", "session_items", "session_turns", "sessions"];
    const snapshot = () => tables.map(table => store.selectAll(`SELECT * FROM ${table}`));
    const before = snapshot();
    const revision = store.stateRevision();
    let notifications = 0;
    store.setStateDirtyListener(() => { notifications += 1; });
    const original = store.db.run;
    const failure = new Error("injected turn repair failure");
    store.db.run = function (sql, ...args) {
      if (/UPDATE message_deliveries/.test(sql)) throw failure;
      return original.call(this, sql, ...args);
    };
    try {
      assert.throws(() => store.reconcileInterruptedSessionExecutionAtStartup(), error => error === failure);
    } finally {
      store.db.run = original;
    }
    assert.deepEqual(snapshot(), before);
    assert.equal(store.stateRevision(), revision);
    assert.equal(notifications, 0);
    assert.deepEqual(store.reconcileInterruptedSessionExecutionAtStartup(), {
      tasks: 1, deliveries: 1, collaborationDeliveries: 0, sessionCollaborationDeliveries: 0, turns: 0
    });
    assert.equal(notifications, 1);
    const repaired = snapshot();
    const repairedRevision = store.stateRevision();
    assert.deepEqual(store.reconcileInterruptedSessionExecutionAtStartup(), {
      tasks: 0, deliveries: 0, collaborationDeliveries: 0, sessionCollaborationDeliveries: 0, turns: 0
    });
    assert.deepEqual(snapshot(), repaired);
    assert.equal(store.stateRevision(), repairedRevision);
    assert.equal(notifications, 1);
  } finally {
    await store.close();
  }
});


test("restart preserves never-attempted queued messages and their dispatch-block explanation", async () => {
  const store = new CorptieStore({ dbPath: ":memory:", configPath: "/unused-budget-repair", manageProcessEnvironment: false });
  try {
    await store.initialize({ resolveDataPath: false });
    store.createAgent({ id: "agent:test", name: "Test" });
    store.upsertSession({ id: "session:test", title: "Test", agentId: "agent:test", provider: "test", status: "complete" });
    store.createUserMessageDelivery({ deliveryId: "d", messageId: "m", sessionId: "session:test", agentId: "agent:test",
      binding: { bindingId: "b", providerId: "test", providerSessionId: "p", routingVersion: 1 }, text: "继续" });
    store.updateAgentTask("m", { lastError: "VERIFICATION_BUDGET_EXHAUSTED", source: { type: "desktop",
      dispatchBlock: { code: "VERIFICATION_BUDGET_EXHAUSTED", kind: "waiting", message: "预算用尽" } } });
    const before = store.getAgentTask("m");
    store.reconcileInterruptedSessionExecutionAtStartup("2026-11-15T00:00:00Z");
    assert.deepEqual(store.getAgentTask("m"), before);
    assert.equal(store.getMessageDelivery("d").status, "queued");
    assert.equal(store.getSessionItem("session:test", "m").status, "queued");
    assert.equal(store.getAgentTask("m").source.dispatchBlock.kind, "waiting");
  } finally { await store.close(); }
});

test("startup releases a legacy database admission timeout only without Provider attempt evidence", async () => {
  const store = new CorptieStore({ dbPath: ":memory:", configPath: "/unused-timeout-config", manageProcessEnvironment: false });
  try {
    await store.initialize({ resolveDataPath: false });
    store.createAgent({ id: "agent:test", name: "Test" });
    const timeout = "The operation expired before submission to SQLite.";
    for (const attempts of [0, 1]) {
      const sessionId = "session:" + attempts, id = "message:" + attempts;
      store.upsertSession({ id: sessionId, title: "Session", provider: "test", status: "complete" });
      store.createUserMessageDelivery({ messageId: id, deliveryId: "d:" + id, sessionId, agentId: "agent:test",
        binding: { bindingId: "b", providerId: "test", providerSessionId: "p", routingVersion: 1 }, text: "hello", source: { type: "desktop" } });
      const task = store.claimAgentTask(id);
      store.updateAgentTask(id, { source: { ...task.source, runtimeDispatchAttempted: true,
        dispatchBlock: { code: "DISPATCH_OUTCOME_UNKNOWN" } }, lastError: timeout });
      store.db.run("UPDATE agent_operations SET execution_evidence_json=? WHERE operation_id=?",
        [JSON.stringify({ restartRecovery: { state: "outcome_unknown", reason: "DISPATCH_ACKNOWLEDGMENT_UNAVAILABLE" } }), id]);
      store.updateMessageDelivery("d:" + id, { status: "failed", attemptCount: attempts, lastError: timeout });
    }
    store.reconcileInterruptedSessionExecutionAtStartup();
    assert.equal(store.getAgentTask("message:0").status, "failed");
    assert.equal(store.getMessageDelivery("d:message:0").status, "failed");
    assert.equal(store.getSessionItem("session:0", "message:0").status, "failed");
    assert.equal(store.getAgentTask("message:1").executionEvidence.restartRecovery.state, "outcome_unknown");
  } finally { await store.close(); }
});

test("restarting settles a host mailbox coordination turn without another dispatch", async t => {
  const store = new CorptieStore({ dbPath: ":memory:", configPath: "/unused-host-turn", manageProcessEnvironment: false });
  await store.initialize({ resolveDataPath: false });
  t.after(() => store.close());
  const sessionId = "session:shadow", mailboxMessageId = "mailbox:checklist-run:14";
  const turnId = "coordination:" + mailboxMessageId;
  store.createAgent({ id: "agent:test", name: "Test" });
  store.upsertSession({ id: sessionId, title: "Shadow", agentId: "agent:test", provider: "test",
    status: "running", external: { activeTurnId: turnId } });
  const binding = { bindingId: "b", providerId: "test", providerSessionId: "p", routingVersion: 1 };
  store.createUserMessageDelivery({ deliveryId: mailboxMessageId, messageId: "m", sessionId, agentId: "agent:test",
    binding, text: "continue", source: { type: "mailbox_event", mailboxMessageId, deliveryId: mailboxMessageId } });
  store.updateAgentTask("m", { status: "running", targetTurnId: turnId });
  store.updateMessageDelivery(mailboxMessageId, { status: "processing", attemptCount: 1, providerTurnId: turnId });
  store.upsertSessionTurn({ sessionId, ...binding, turnId, executionStatus: "running" });
  for (let boot = 0; boot < 2; boot++) {
    const queued = [];
    store.reconcileInterruptedSessionExecutionAtStartup(undefined, [], null, { onQueued: id => queued.push(id) });
    assert.deepEqual(queued, []);
    assert.equal(store.getAgentTask("m").status, "failed");
    assert.equal(store.getSessionTurn(sessionId, "b", turnId).execution_status, "failed");
    assert.equal(store.getMessageDelivery(mailboxMessageId).attemptCount, 1);
    assert.ok(!store.getSession(sessionId).external.activeTurnId);
  }
});
