import {testWorkerAt} from "./helpers/testWorkerAt.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { NamedDatabaseQueue } from "../src/store/namedDatabaseWorkerPort.mjs";

const faultWorker = new URL("./fixtures/domainStoreFaultWorker.mjs", import.meta.url);

function answeringWorker(executed) {
  const worker = new EventEmitter();
  worker.terminate = async () => { worker.terminated = true; return 0; };
  worker.postMessage = message => {
    executed.push(message.args[0]);
    queueMicrotask(() => worker.emit("message", { type: "result", requestId: message.requestId,
      committed: true, payload: new TextEncoder().encode(JSON.stringify({ value: message.args[0] })) }));
  };
  setImmediate(() => { if (!worker.terminated) worker.emit("message", { type: "ready" }); });
  return worker;
}

test("a synchronous Worker construction failure cannot leave a rejected write queued for later execution", async () => {
  const executed = [];
  let attempts = 0;
  const queue = new NamedDatabaseQueue({ kind: "write", size: 1, capacity: 2, metadata: {},
    createWorker() {
      if (++attempts === 1) throw new Error("injected Worker constructor failure");
      return answeringWorker(executed);
    }
  });
  try {
    await assert.rejects(queue.request("create", ["rejected-write"]), {
      code: "STORE_WORKER_STARTUP_FAILED", outcome: "not_submitted"
    });
    assert.equal(queue.queue.length, 0);
    assert.equal(await queue.request("create", ["later-write"]), "later-write");
    assert.deepEqual(executed, ["later-write"]);
  } finally { await queue.close(); }
});

test("partial initialization returns a rejection and reaps Workers created before a constructor fails", async () => {
  const workers = [], executed = [];
  let attempts = 0;
  const queue = new NamedDatabaseQueue({ kind: "read", size: 2, capacity: 2, metadata: {},
    createWorker() {
      if (++attempts === 2) throw new Error("injected second Worker constructor failure");
      const worker = answeringWorker(executed); workers.push(worker); return worker;
    }
  });
  try {
    let initialization;
    assert.doesNotThrow(() => { initialization = queue.initialize(); });
    await assert.rejects(initialization, { code: "STORE_WORKER_STARTUP_FAILED", outcome: "not_submitted" });
    assert.equal(workers.length, 1);
    assert.equal(workers[0].terminated, true);
    assert.deepEqual(queue.slots, [null, null]);
    await queue.initialize();
    assert.equal(await queue.request("get", ["after-retry"]), "after-retry");
    assert.deepEqual(executed, ["after-retry"]);
  } finally {
    await queue.close();
    assert.ok(workers.every(worker => worker.terminated));
  }
});

test("synchronous Worker construction failures consume the bounded restart budget", async () => {
  let attempts = 0;
  const queue = new NamedDatabaseQueue({ kind: "write", size: 1, capacity: 1, metadata: {}, maxWorkerRestarts: 1,
    createWorker() { attempts++; throw new Error("injected permanent constructor failure"); }
  });
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(queue.initialize(), { code: "STORE_WORKER_STARTUP_FAILED", outcome: "not_submitted" });
    }
    await assert.rejects(queue.request("create", ["never-submit"]), {
      code: "STORE_WORKER_UNAVAILABLE", outcome: "not_submitted"
    });
    assert.equal(attempts, 2);
    assert.equal(queue.queue.length, 0);
  } finally { await queue.close(); }
});

test("a mixed serial database queue treats read interruption as a read failure and replaces its Worker", async () => {
  const queue = new NamedDatabaseQueue({ kind: "write", size: 1, capacity: 2, createWorker: testWorkerAt(faultWorker),
    metadata: {}, readTimeoutMs: 50, operationKind: method => method === "getSession" ? "read" : "write" });
  try {
    await queue.initialize();
    await assert.rejects(queue.request("getSession", [{ delayMs: 2000 }]), { code: "STORE_READ_TIMEOUT" });
    assert.equal((await queue.request("createSession", [{ id: "after-reader" }])).id, "after-reader");
  } finally { await queue.close(); }
});

test("idle Workers unref only after completion and pending work/termination stays referenced", async () => {
  let worker;
  class WorkerDouble extends EventEmitter {
    refs = 0;
    unrefs = 0;
    request = null;
    ref() { this.refs++; }
    unref() { this.unrefs++; }
    postMessage(message) { this.request = message; }
    terminate() { this.terminated = true; return Promise.resolve(0); }
    finish(value) { this.emit("message", { type: "result", requestId: this.request.requestId,
      payload: new TextEncoder().encode(JSON.stringify({ value })) }); }
  }
  const queue = new NamedDatabaseQueue({ kind: "read", size: 1, capacity: 1, metadata: {}, unrefWhenIdle: true,
    createWorker() { worker = new WorkerDouble(); setImmediate(() => worker.emit("message", { type: "ready" })); return worker; } });
  try {
    await queue.initialize();
    assert.equal(worker.unrefs, 1);
    const result = queue.request("get", ["x"], { requestId: "read:stable" });
    assert.equal(worker.request.requestId, "read:stable");
    assert.equal(worker.refs, 1);
    assert.equal(worker.unrefs, 1, "pending work remains referenced");
    worker.finish({ id: "x" });
    assert.deepEqual(await result, { id: "x" });
    assert.equal(worker.unrefs, 2);
    await assert.rejects(queue.request("get", [], { requestId: "invalid request identity" }), { code: "STORE_REQUEST_ID_INVALID", outcome: "not_submitted" });
  } finally {
    await queue.close();
    assert.equal(worker.terminated, true);
    assert.equal(worker.refs, 2, "termination is referenced until reaped");
  }
});

test("database errors preserve bounded data-only domain details and unknown writes forbid automatic retry", async () => {
  const queue = new NamedDatabaseQueue({ kind: "write", size: 1, capacity: 1, metadata: {},
    createWorker() {
      const worker = new EventEmitter();
      worker.terminate = async () => 0;
      worker.postMessage = message => queueMicrotask(() => worker.emit("message", {
        type: "result", requestId: message.requestId,
        error: { code: "ARTIFACT_MISSING", message: "Expected local artifacts are missing.", outcome: "unknown", retryable: true,
          details: { missingPaths: ["artifacts/example.bin"], expectedCount: 2 } }
      }));
      setImmediate(() => worker.emit("message", { type: "ready" }));
      return worker;
    }
  });
  try {
    await assert.rejects(queue.request("verify", []), error => {
      assert.equal(error.code, "ARTIFACT_MISSING");
      assert.deepEqual(error.details, { missingPaths: ["artifacts/example.bin"], expectedCount: 2 });
      assert.equal(error.retryable, false);
      assert.equal(error.outcome, "unknown");
      return true;
    });
  } finally { await queue.close(); }
});
