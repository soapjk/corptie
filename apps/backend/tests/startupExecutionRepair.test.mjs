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
  add("current");add("mobile","remote-client");add("auto","scheduled_session_task");
  add("withdrawn");store.updateAgentTask("withdrawn",{status:"cancelled"});store.updateMessageDelivery("d:withdrawn",{status:"cancelled"});
  add("attempted");store.updateMessageDelivery("d:attempted",{attemptCount:1,lastAttemptAt:new Date().toISOString()});
  add("unknown");store.updateMessageDelivery("d:unknown",{status:"delivery_unknown",providerTurnId:"turn:unknown"});
  add("running");store.updateAgentTask("running",{status:"running"});
  for (let boot=0;boot<2;boot++) {
    const { queued } = await recoverStartupExecutionOffMainThread({ dbPath, configPath, dataRoot: directory });
    const registrations = queued.map(([id, session]) => { assert.equal(session, sessionId); return id; });
    assert.deepEqual(registrations.sort(),["current","mobile"]);
    for (const id of registrations) {
      assert.equal(store.getAgentTask(id).status,"queued");
      assert.equal(store.getAgentTask(id).source.dispatchBlock,undefined);
      assert.equal(store.getMessageDelivery(`d:${id}`).status,"queued");
      assert.notEqual(store.getSessionItem(sessionId,id).status,"failed");
    }
  }
  assert.equal(store.getAgentTask("auto").status, "failed");
  for (const id of ["attempted", "unknown", "running"]) {
    assert.equal(store.getAgentTask(id).executionEvidence.restartRecovery.state, "outcome_unknown");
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

test("upgrade settles abandoned host-only turns and leaves active Provider turns alone", async () => {
  const store = new CorptieStore({dbPath:":memory:",configPath:"/unused-upgrade-config",manageProcessEnvironment:false});
  try {
    await store.initialize({resolveDataPath:false});
    const sessionId="session:upgrade", bindingId="binding:upgrade", turnId="workchat-readonly:previous";
    store.upsertSession({id:sessionId,title:"Upgrade",provider:"test",status:"running"});
    for (const id of [turnId,"native:active"]) store.upsertSessionTurn({sessionId,bindingId,turnId:id,
      routingVersion:1,executionStatus:"running",startedAt:new Date().toISOString()});
    store.setRuntimeState(`workchat-readonly:${bindingId}:${turnId}`,{claimId:"old",sessionId,phase:"running"});
    assert.equal(store.reconcileInterruptedSessionExecutionAtStartup().turns,1);
    assert.equal(store.getSessionTurn(sessionId,bindingId,turnId).execution_status,"failed");
    assert.equal(store.getSessionTurn(sessionId,bindingId,"native:active").execution_status,"running");
    assert.equal(store.reconcileInterruptedSessionExecutionAtStartup().turns,0);
  } finally {await store.close();}
});
