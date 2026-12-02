import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { ensureStoreWriteReceiptTable, pruneStoreWriteReceipts } from "../src/store/storeWriteReceipts.mjs";
import { EventEmitter } from "node:events";
import { NamedDatabaseQueue } from "../src/store/namedDatabaseWorkerPort.mjs";

// The writer never answers a mutation, which is exactly the failure that used to
// produce an "unknown outcome". The port must stop the writer and settle the
// request from the durable receipt instead.
function keepAlive(ms = 2000) { const timer = setTimeout(() => {}, ms); return () => clearTimeout(timer); }

function deadWriterQueue(onRead) {
  const queue = new NamedDatabaseQueue({ kind: "write", size: 1, capacity: 4, metadata: {},
    createWorker() {
      const worker = new EventEmitter();
      worker.terminate = async () => 0;
      worker.postMessage = message => queueMicrotask(() => {
        if (message.method === "readStoreWriteReceipt") {
          const payload = new TextEncoder().encode(JSON.stringify({ value: onRead(message.args[0]) }));
          worker.emit("message", { type: "result", requestId: message.requestId, payload });
        }
        // A mutation is swallowed: the writer "dies" before it can answer.
      });
      setImmediate(() => worker.emit("message", { type: "ready" }));
      return worker;
    }
  });
  return queue;
}

test("a write whose writer dies is settled from its durable receipt", async () => {
  const queue = deadWriterQueue(requestId => ({ requestId, method: "renameSession",
    resultJson: JSON.stringify({ value: { renamed: true } }), committedAt: "2026-11-24T07:00:00.000Z" }));
  const release = keepAlive();
  try {
    const value = await queue.request("renameSession", [], { timeoutMs: 5 });
    assert.deepEqual(value, { renamed: true });
  } finally { release(); await queue.close(); }
});

test("a write without a receipt is rejected as not committed and stays retryable", async () => {
  const queue = deadWriterQueue(() => null);
  const release = keepAlive();
  try {
    await assert.rejects(queue.request("renameSession", [], { timeoutMs: 5 }), error => {
      assert.equal(error.code, "STORE_WRITE_NOT_COMMITTED");
      assert.equal(error.retryable, true);
      return true;
    });
  } finally { release(); await queue.close(); }
});

test("a committed receipt without a result never becomes an unknown outcome", async () => {
  const queue = deadWriterQueue(requestId => ({ requestId, method: "renameSession",
    resultJson: null, committedAt: "2026-11-24T07:00:00.000Z" }));
  const release = keepAlive();
  try {
    await assert.rejects(queue.request("renameSession", [], { timeoutMs: 5 }), error => {
      assert.equal(error.code, "STORE_WRITE_COMMITTED_RESULT_UNAVAILABLE");
      assert.equal(error.committed, true);
      assert.equal(error.retryable, false);
      return true;
    });
  } finally { release(); await queue.close(); }
});

// Domains whose writes are idempotent by request identity cannot journal a
// receipt, but they can still be decided: the identical request is re-executed
// on a replacement Worker and its answer is final.
test("an idempotent domain settles a lost write by replaying it once", async () => {
  let attempts = 0;
  const queue = new NamedDatabaseQueue({ kind: "write", size: 1, capacity: 4, metadata: {}, replayLostWrite: true,
    createWorker() {
      const worker = new EventEmitter();
      worker.terminate = async () => 0;
      worker.postMessage = message => queueMicrotask(() => {
        attempts++;
        // The first attempt commits and then loses its response; the replay is
        // answered, which is why the domain may declare itself replayable.
        if (attempts > 1) {
          const payload = new TextEncoder().encode(JSON.stringify({ value: { checkpointed: true, attempts } }));
          worker.emit("message", { type: "result", requestId: message.requestId, payload });
        }
      });
      setImmediate(() => worker.emit("message", { type: "ready" }));
      return worker;
    } });
  const release = keepAlive();
  try {
    assert.deepEqual(await queue.request("checkpoint", [], { timeoutMs: 5 }), { checkpointed: true, attempts: 2 });
    assert.equal(attempts, 2, "the replay happens exactly once");
  } finally { release(); await queue.close(); }
});

test("a replay that also loses its response stops instead of looping", async () => {
  let attempts = 0;
  const queue = new NamedDatabaseQueue({ kind: "write", size: 1, capacity: 4, metadata: {}, replayLostWrite: true,
    replayTimeoutMs: 5,
    createWorker() {
      const worker = new EventEmitter();
      worker.terminate = async () => 0;
      worker.postMessage = message => queueMicrotask(() => {
        attempts++;
        if (message.method === "readStoreWriteReceipt") {
          const payload = new TextEncoder().encode(JSON.stringify({ value: null }));
          worker.emit("message", { type: "result", requestId: message.requestId, payload });
        }
      });
      setImmediate(() => worker.emit("message", { type: "ready" }));
      return worker;
    } });
  const release = keepAlive();
  try {
    await assert.rejects(queue.request("checkpoint", [], { timeoutMs: 5 }), error => {
      // The second attempt says nothing about the first, so the only honest
      // answer is a storage fault the caller may retry (the domain is idempotent).
      assert.equal(error.code, "STORE_UNAVAILABLE");
      assert.equal(error.retryable, true);
      assert.equal(error.causeCode, "STORE_WRITE_NOT_COMMITTED");
      return true;
    });
    // One original attempt, one bounded replay, and the replay's receipt read —
    // never a third mutation.
    assert.equal(attempts, 3);
  } finally { release(); await queue.close(); }
});

test("receipt cleanup releases the transaction between batches and preserves live receipts", async t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  ensureStoreWriteReceiptTable(db);
  const insert = db.prepare("INSERT INTO store_write_receipts VALUES(?, 'write', NULL, ?)");
  const now = new Date().toISOString();
  for (let n = 0; n < 100; n++) insert.run(String(n), "2000-01-01");
  const prune = pruneStoreWriteReceipts(db);
  const remaining = db.prepare("SELECT count(*) AS count FROM store_write_receipts").get().count;
  assert.ok(remaining > 0 && remaining < 100);
  assert.equal(db.isTransaction, false);
  insert.run("live", now);
  await prune;
  assert.deepEqual(db.prepare("SELECT request_id FROM store_write_receipts").all().map(row => row.request_id), ["live"]);
});
