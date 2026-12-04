import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createProviderDispatchTimeout } from "../src/application/providerDispatchDeadline.mjs";
import { messageDomainHandlers } from "../src/store/messageDomainCommands.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";

test("dispatch timeout expires without claiming that an in-flight send was rejected", async () => {
  const withDeadline = createProviderDispatchTimeout({ timeoutMs: 20 });
  await assert.rejects(
    withDeadline(() => new Promise(() => {})),
    error => error.code === "PROVIDER_DISPATCH_TIMEOUT" && error.dispatchState === undefined
  );
});

test("dispatch timeout does not fire for a fast operation", async () => {
  const withDeadline = createProviderDispatchTimeout({ timeoutMs: 5_000 });
  assert.equal(await withDeadline(() => Promise.resolve("ok")), "ok");
});

test("settleDispatchTimeout marks all state sources as failed", async () => {
  const directory = await mkdtemp(join(tmpdir(), "corptie-dispatch-deadline-"));
  const store = new CorptieStore({ dbPath: join(directory, "db.sqlite"), configPath: join(directory, "config.json") });
  await store.initialize();
  try {
    store.createAgent({ id: "agent:one", name: "Agent", role: "independentContributor" });
    store.upsertSession({ id: "session:one", title: "Deadline", agent: "Agent", agentId: "agent:one", provider: "provider:test", status: "running" });
    const binding = { bindingId: "binding:one", providerId: "provider:test", providerSessionId: "thread:one", routingVersion: 4 };
    const created = store.createUserMessageDelivery({
      deliveryId: "delivery:one", messageId: "message:one", sessionId: "session:one",
      binding, agentId: "agent:one", text: "stuck", createdAt: new Date().toISOString()
    });
    assert.equal(created.delivery.status, "queued");

    messageDomainHandlers.settleDispatchTimeout(store, {
      sessionId: "session:one", deliveryId: "delivery:one", messageId: "message:one",
      bindingId: binding.bindingId, routingVersion: binding.routingVersion,
      taskId: created.task.taskId, timestamp: new Date().toISOString(), message: "timed out"
    });

    assert.equal(store.getMessageDelivery("delivery:one").status, "failed");
    assert.match(store.getMessageDelivery("delivery:one").lastError, /PROVIDER_DISPATCH_TIMEOUT/);
    const item = store.getSessionItem("session:one", "message:one");
    assert.equal(item.status, "failed");
    assert.equal(item.turnStatus, "failed");
    const turn = store.getSessionTurn("session:one", binding.bindingId, "delivery:delivery:one");
    assert.equal(turn.execution_status, "failed");
    assert.match(turn.failure_json, /PROVIDER_DISPATCH_TIMEOUT/);
    const task = store.getAgentTask(created.task.taskId);
    assert.equal(task.status, "failed");
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("late preparation cannot send and an expired budget cannot start another attempt", async () => {
  const deadline = createProviderDispatchTimeout({ timeoutMs: 20 });
  let guard;
  let attempts = 0;
  await assert.rejects(deadline(assertCurrent => {
    attempts++;
    guard = assertCurrent;
    return new Promise(() => {});
  }), { code: "PROVIDER_DISPATCH_TIMEOUT" });
  assert.throws(guard, { code: "PROVIDER_DISPATCH_TIMEOUT" });
  await assert.rejects(deadline(() => attempts++, performance.now() - 21), { code: "PROVIDER_DISPATCH_TIMEOUT" });
  assert.equal(attempts, 1);
});
