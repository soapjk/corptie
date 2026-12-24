import assert from "node:assert/strict";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AsyncCorptieStore } from "../src/store/asyncCorptieStore.mjs";
import { createSessionAbilityDomain } from "../src/store/sessionAbilityDomain.mjs";
import { AsyncSessionAbilityPreferences } from "../src/application/asyncSessionAbilityPreferences.mjs";

const enable = { expectedResourceVersion: 0, requestId: "enable", kind: "skill", id: "skill:one", disabled: false };

function fixtureAction(paths, action) {
  const worker = new Worker(new URL("./fixtures/sessionAbilitySeedWorker.mjs", import.meta.url), { workerData: { paths, action } });
  let locked;
  const lockAcquired = new Promise(resolve => { locked = resolve; });
  const done = new Promise((resolve, reject) => {
    worker.on("message", message => {
      if (message.type === "locked") locked();
      if (message.type === "complete") resolve();
      if (message.type === "failure") reject(new Error(message.stack ?? message.message));
    });
    worker.on("error", reject);
    worker.on("exit", code => { if (code !== 0) reject(new Error(`Fixture exited: ${code}`)); });
  });
  return { done, lockAcquired: action === "deleteWithLock" ? Promise.race([lockAcquired, done.then(() => {
    throw new Error("Fixture exited before acquiring its lock");
  })]) : Promise.resolve() };
}

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), "corptie-ability-domain-"));
  const paths = { dbPath: join(root, "state.sqlite"), configPath: join(root, "config.json"), dataRoot: root };
  let store;
  t.after(async () => { await store?.close(); await rm(root, { recursive: true, force: true }); });
  await fixtureAction(paths, "seed").done;
  store = new AsyncCorptieStore({ ...paths, readConcurrency: 1, ...options });
  await store.initialize();
  return { paths, store, service: new AsyncSessionAbilityPreferences({ store }) };
}

test("ability domain rejects a main-thread executor before touching the Store", () => {
  const store = new Proxy({}, { get() { assert.fail("Main thread touched SQLite"); } });
  assert.throws(() => createSessionAbilityDomain(store), /database Worker/);
});

test("real central Store handles ability defaults, scoped CAS, receipts and atomic mentions", { timeout: 30000 }, async t => {
  const { service, store } = await fixture(t);
  assert.equal(store.db, undefined);
  assert.deepEqual((await service.inspect("session:one")).enabledMcpServerIds, ["mcp:builtin"]);
  assert.equal(await service.isDisabled("logical:one", "skill", "skill:one"), true);
  await assert.rejects(service.assertEnabled("logical:one", "skill", "skill:one"), { code: "SESSION_CAPABILITY_DISABLED" });
  const results = await Promise.allSettled([
    service.update("session:one", enable),
    service.update("logical:one", { ...enable, requestId: "other" })
  ]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(results.find(result => result.status === "rejected").reason.code, "RESOURCE_VERSION_CONFLICT");
  const receipt = results.find(result => result.status === "fulfilled").value;
  assert.equal(receipt.preferences.logicalSessionId, "logical:one");
  const replay = await service.update("logical:one", { ...enable, requestId: receipt.requestId });
  assert.equal(replay.idempotentReplay, true);
  await assert.rejects(service.update("logical:one", { ...enable, requestId: receipt.requestId, disabled: true }), { code: "IDEMPOTENCY_CONFLICT" });
  assert.equal(await service.isDisabled("logical:two", "skill", "skill:one"), true);
  await service.assertTargetEnabled("logical:one", { skillIds: ["skill:missing", "skill:one"] });
  await assert.rejects(service.assertTargetEnabled("logical:one", { serverId: "mcp:one", skillIds: ["skill:one"] }), { code: "SESSION_CAPABILITY_DISABLED" });
  await assert.rejects(service.assertRequestEnabled("logical:one", "standalone_one__lookup"), { code: "SESSION_CAPABILITY_DISABLED" });
  await assert.rejects(service.activateMentions("logical:two", [
    { targetType: "skill", targetId: "skill:one" }, { targetType: "mcp", targetId: "missing" }
  ]), { code: "CAPABILITY_NOT_AVAILABLE" });
  assert.equal((await service.inspect("logical:two")).resourceVersion, 0);
  await service.activateMentions("logical:two", [{ targetType: "skill", targetId: "skill:one" }, { targetType: "mcp", targetId: "mcp:one" }]);
  await service.assertTargetEnabled("logical:two", { serverId: "mcp:one", skillIds: ["skill:one"] });
  assert.equal((await service.inspect("logical:two")).resourceVersion, 2);
  await assert.rejects(service.update("missing", enable), { code: "SESSION_NOT_FOUND" });
});

test("receipt failure rolls back preference rows and a queued command revalidates Session existence", { timeout: 30000 }, async t => {
  const { paths, service } = await fixture(t);
  await fixtureAction(paths, "rejectReceipt").done;
  await assert.rejects(service.update("logical:one", { ...enable, requestId: "reject" }), /injected receipt failure/);
  assert.equal((await service.inspect("logical:one")).resourceVersion, 0);
  assert.equal(await service.isDisabled("logical:one", "skill", "skill:one"), true);
  const removal = fixtureAction(paths, "deleteWithLock");
  await removal.lockAcquired;
  let heartbeat = false;
  const timer = setTimeout(() => { heartbeat = true; }, 20);
  try {
    await assert.rejects(service.update("logical:one", enable), { code: "SESSION_NOT_FOUND" });
    assert.equal(heartbeat, true, "a queued database command must not block the HTTP event loop");
    await removal.done;
  } finally { clearTimeout(timer); }
});

const delayedAbilityReceipt = {
  writeTimeoutMs: 50,
  createWorker: workerData => new Worker(new URL("./fixtures/sessionAbilityFaultWorker.mjs", import.meta.url), {
    workerData: { ...workerData, abilityReceiptDelayMs: 250 }
  })
};

test("lost committed ability response is recovered from the durable result without another activation", { timeout: 30000 }, async t => {
  const { service } = await fixture(t, delayedAbilityReceipt);
  const receipt = await service.update("logical:one", enable);
  assert.equal(receipt.preferences.resourceVersion, 1);
  assert.equal(receipt.idempotentReplay, false);
  assert.equal((await service.inspect("logical:one")).resourceVersion, 1);
});

test("lost committed ability response without a stored result requires explicit receipt reconciliation", { timeout: 30000 }, async t => {
  const { paths, service } = await fixture(t, delayedAbilityReceipt);
  await fixtureAction(paths, "omitAbilityResult").done;
  await assert.rejects(service.update("logical:one", enable), { code: "STORE_WRITE_COMMITTED_RESULT_UNAVAILABLE", committed: true });
  assert.equal((await service.inspect("logical:one")).resourceVersion, 1);
  const receipt = await service.update("logical:one", enable);
  assert.equal(receipt.idempotentReplay, true);
  assert.equal(receipt.preferences.resourceVersion, 1);
});
