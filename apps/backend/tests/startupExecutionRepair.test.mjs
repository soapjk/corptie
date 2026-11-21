import assert from "node:assert/strict";
import test from "node:test";
import { CorptieStore } from "../src/store/corptieStore.mjs";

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
