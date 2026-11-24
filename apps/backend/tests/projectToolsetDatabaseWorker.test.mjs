import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, access } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Worker } from "node:worker_threads";
import { once } from "node:events";
import { SqliteProjectToolsetStore } from "../src/runtime/projectToolsetOperationStore.mjs";

function operation(id = "operation:one") {
  return { id, requestHash: "a".repeat(64), input: { repositoryId: "repository:one", worktreeId: "worktree:one", idempotencyKey: id },
    state: "detect", resourceVersion: 1, cancelRequested: false };
}

async function scratch(t) {
  const directory = await mkdtemp(join(tmpdir(), "corptie-toolset-worker-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return join(directory, "nested", "control.sqlite");
}

test("Toolset construction opens no database and the SQLite executor refuses the main thread", async t => {
  const databasePath = await scratch(t);
  const store = new SqliteProjectToolsetStore({ databasePath });
  try {
    assert.equal(store.database, undefined);
    assert.equal(store.migrate, undefined);
    await assert.rejects(access(databasePath), { code: "ENOENT" });
    assert.throws(() => new SqliteProjectToolsetStore({ databasePath, database: {} }), /main thread/);
    await assert.rejects(import("../src/runtime/projectToolsetOperationWorker.mjs"), /dedicated database Worker/);
    assert.equal(await store.get("missing"), null);
    await access(databasePath);
  } finally { await store.close(); }
});

test("SQLite lock leaves the event loop and reads responsive; timed-out writes reconcile by durable receipt without replay", async t => {
  const databasePath = await scratch(t);
  let store = new SqliteProjectToolsetStore({ databasePath });
  let lock;
  let beats = 0;
  const heartbeat = setInterval(() => beats++, 10);
  try {
    await store.initialize();
    lock = new Worker(new URL("./fixtures/toolsetDatabaseLockWorker.mjs", import.meta.url), { workerData: { databasePath } });
    await once(lock, "message");
    let uncommitted;
    // The writer was stopped while a foreign lock blocked it, so the durable
    // receipt is the only truth: no receipt means SQLite rolled back, which is
    // exactly what makes the explicit same-identity retry below safe.
    await assert.rejects(store.create(operation(), { requestId: "create:stable", timeoutMs: 60 }), error => {
      uncommitted = error;
      return error.code === "STORE_WRITE_NOT_COMMITTED" && error.retryable === true && error.requestId === "create:stable";
    });
    assert.ok(beats >= 3, "SQLite lock waiting must happen off the parent event loop");
    assert.equal(await store.get(operation().id), null, "the independent reader can inspect the WAL while the writer waits");
    assert.equal(await store.getCommandReceipt(uncommitted.requestId), null);
    await assert.rejects(store.create(operation("operation:never-submitted"), { queueTimeoutMs: 20 }), { code: "STORE_QUEUE_TIMEOUT", outcome: "not_submitted" });
    const released = once(lock, "message");
    lock.postMessage({ release: true });
    await released;
    // This explicit same-identity retry is queued after the original command.
    // It returns its atomic receipt; it cannot execute CREATE a second time.
    const created = await store.create(operation(), { requestId: uncommitted.requestId, timeoutMs: 2000 });
    assert.equal(created.id, operation().id);
    assert.equal((await store.getCommandReceipt(uncommitted.requestId)).outcome, "committed");
    assert.deepEqual((await store.listRecoverable()).map(value => value.id), [operation().id]);
    await assert.rejects(store.create(operation("operation:different"), { requestId: uncommitted.requestId }), { code: "TOOLSET_CAS_CONFLICT" });
    await store.close();
    store = new SqliteProjectToolsetStore({ databasePath });
    const receipt = await store.getCommandReceipt(uncommitted.requestId);
    assert.equal(receipt.result.id, operation().id);
    assert.equal((await store.create(operation(), { requestId: uncommitted.requestId })).id, operation().id);
  } finally {
    clearInterval(heartbeat);
    await lock?.terminate();
    await store.close();
  }
});

test("CAS request identities retain the exact committed result across later versions and reject changed payloads", async t => {
  const databasePath = await scratch(t);
  const store = new SqliteProjectToolsetStore({ databasePath });
  try {
    await store.create(operation());
    const patch = { state: "plan", resourceVersion: 2 };
    const planned = await store.compareAndSwap(operation().id, 1, patch, { requestId: "cas:plan" });
    await store.compareAndSwap(operation().id, 2, { state: "generate", resourceVersion: 3 });
    assert.deepEqual(await store.compareAndSwap(operation().id, 1, patch, { requestId: "cas:plan" }), planned);
    assert.equal((await store.get(operation().id)).resourceVersion, 3);
    await assert.rejects(store.compareAndSwap(operation().id, 1, { state: "failed", resourceVersion: 2 }, { requestId: "cas:plan" }), { code: "TOOLSET_CAS_CONFLICT" });
    assert.equal((await store.getCommandReceipt("cas:plan")).result.resourceVersion, 2);
  } finally { await store.close(); }
});
