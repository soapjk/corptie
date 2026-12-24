import test from "node:test";
import assert from "node:assert/strict";
import { BackendRuntimeActivity } from "../src/application/backendRuntimeActivity.mjs";

test("runtime timers are idempotent and stop releases both handles", () => {
  const activity = new BackendRuntimeActivity({
    emitEvent() {}, tickAgentWorkQueue: async () => {}, updateMockProgress() {}
  });
  try {
    activity.startQueueTimer();
    activity.startMockTimer();
    const queue = activity.queueTimer;
    const mock = activity.mockTimer;
    activity.startQueueTimer();
    activity.startMockTimer();
    assert.equal(activity.queueTimer, queue);
    assert.equal(activity.mockTimer, mock);
  } finally {
    activity.stopTimers();
  }
  assert.equal(activity.queueTimer, null);
  assert.equal(activity.mockTimer, null);
});

test("maintenance wait contains rejection and releases settled task ownership", async () => {
  const activity = new BackendRuntimeActivity({});
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const failed = Promise.reject(new Error("failure"));
  assert.equal(activity.trackMaintenance(pending), pending);
  activity.trackMaintenance(failed);
  const waiting = activity.waitForMaintenance();
  finish("done");
  const results = await waiting;
  assert.deepEqual(results.map(result => result.status), ["fulfilled", "rejected"]);
  assert.equal(activity.maintenance.size, 0);
});

test("stall reports bound active operations and exclude request data", async () => {
  const { stalledWorkers } = await import("../src/application/backendRuntimeActivity.mjs");
  const worker = { method: "read", threadId: 2, elapsedMs: 5000, queueDepth: 3, phase: "executing",
    requestId: "private", args: ["private"], sqlFingerprint: "private" };
  assert.deepEqual(stalledWorkers([{ ...worker, elapsedMs: 4999 }]), []);
  const result = stalledWorkers(Array(24).fill(worker));
  assert.equal(result.length, 16);
  assert.equal(result[0].queueDepth, 3);
  assert.ok(!JSON.stringify(result).includes("private"));
});

test("first discovery is single flight and stop waits for it and nested maintenance", async () => {
  const gate = Promise.withResolvers();
  const calls = [];
  const activity = new BackendRuntimeActivity({ tickAgentWorkQueue: async options => {
    calls.push(options);
    await gate.promise;
  } });
  activity.startQueueTimer();
  activity.startQueueTimer();
  await Promise.resolve();
  assert.deepEqual(calls, [{ forceDiscovery: true }]);
  let stopped = false;
  const wait = activity.stopTimers().then(() => { stopped = true; });
  await Promise.resolve();
  assert.equal(stopped, false);
  gate.resolve();
  await wait;
  const nested = Promise.withResolvers();
  activity.trackMaintenance(Promise.resolve().then(() => { activity.trackMaintenance(nested.promise); }));
  const idle = activity.waitForMaintenance();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(activity.maintenance.size, 1);
  nested.resolve();
  assert.equal((await idle).length, 2);
});
