import { serializeStoreDomainError, deserializeStoreDomainError } from "../src/store/storeDomainErrorWire.mjs";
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

for (const size of [1,2]) test("history yields to unrelated writes and preserves same-session order with "+size+" writer(s)",async t=>{
  const executed=[];
  const queue=new NamedDatabaseQueue({kind:"write",size,capacity:8,metadata:{},
    schedulingClass:method=>method==="drainSessionErasurePage"?"maintenance":"normal",
    createWorker:()=>answeringWorker(executed)});
  t.after(()=>queue.close());
  await Promise.all([queue.request("drainSessionErasurePage",["target",32]),
    queue.request("advanceSessionErasure",["target","complete"]),queue.request("setRuntimeState",["unrelated",1])]);
  assert.deepEqual(executed,["unrelated","target","target"]);
});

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

for (const failure of ["constructor", "startup"]) test(`a ${failure} failure preserves work waiting on the other writer`, async t => {
  const executed = [], writer = answeringWorker(executed);
  let attempts = 0, peer;
  const queue = new NamedDatabaseQueue({ kind: "write", size: 2, capacity: 4, createWorker() {
    if (++attempts === 1) return writer;
    if (failure === "constructor") throw new Error("cannot create worker");
    peer = Object.assign(new EventEmitter(), { terminate: async () => {} });
    return peer;
  } });
  t.after(() => queue.close());
  const first = queue.request("setRuntimeState", ["same", 1]);
  writer.emit("message", { type: "ready" });
  const second = queue.request("setRuntimeState", ["same", 2]);
  assert.equal(attempts, 2);
  peer?.emit("error", new Error("startup failed"));
  assert.deepEqual(executed, ["same"]);
  assert.deepEqual(await Promise.all([first, second]), ["same", "same"]);
  assert.deepEqual(executed, ["same", "same"]);
});

test("slow opens recover one at a time on demand with bounded backoff and no idle probes", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const workers = [], executed = [];
  const queue = new NamedDatabaseQueue({ kind: "write", size: 2, capacity: 3, maxWorkerRestarts: 0,
    startupTimeoutMs: 100, createWorker() {
      const worker = workers.length < 2
        ? Object.assign(new EventEmitter(), { terminate: async () => {} }) : answeringWorker(executed);
      workers.push(worker);
      return worker;
    } });
  t.after(() => queue.close());
  for (let index = 0; index < 2; index++) {
    const pending = queue.request("create", [index]);
    assert.equal(workers.length, index + 1);
    t.mock.timers.tick(100);
    await assert.rejects(pending, {code: "STORE_WORKER_STARTUP_TIMEOUT", outcome: "not_submitted"});
    await Promise.allSettled([...queue.retiring]);
  }
  await assert.rejects(queue.request("create", ["cooldown"]), {code: "STORE_WORKER_UNAVAILABLE"});
  t.mock.timers.tick(1500);
  assert.equal(workers.length, 2);
  assert.equal(await queue.request("create", ["saved"]), "saved");
  assert.equal(workers.length, 3);
  assert.deepEqual(executed, ["saved"]);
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

test("an exhausted restart budget reopens after the cooldown window", async () => {
  // A transient Worker death (external-disk I/O error, startup timeout under
  // load) must not disable the queue for the rest of the process lifetime: the
  // old budget had no expiry, so the only recovery was restarting the backend.
  let attempts = 0;
  const queue = new NamedDatabaseQueue({ kind: "write", size: 1, capacity: 1, metadata: {},
    maxWorkerRestarts: 1, restartCooldownMs: 40,
    createWorker() { attempts++; throw new Error("injected permanent constructor failure"); }
  });
  try {
    await assert.rejects(queue.request("create", ["first"]), { code: "STORE_WORKER_STARTUP_FAILED" });
    await assert.rejects(queue.request("create", ["second"]), { code: "STORE_WORKER_STARTUP_FAILED" });
    await assert.rejects(queue.request("create", ["blocked"]), {
      code: "STORE_WORKER_UNAVAILABLE", outcome: "not_submitted"
    });
    assert.equal(attempts, 2);
    await new Promise(resolve => setTimeout(resolve, 60));
    // The window elapsed, so the next request may try once more instead of being
    // refused without ever reaching the database.
    await assert.rejects(queue.request("create", ["after-cooldown"]), { code: "STORE_WORKER_STARTUP_FAILED" });
    assert.equal(attempts, 3);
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

test("slow write queue wait and slow execution emit timing signals with method identity", async () => {
  const signals = [];
  // A worker that becomes ready but never answers until told, so we can make
  // the first write sit in the queue and the second write execute slowly.
  let worker;
  const queue = new NamedDatabaseQueue({ kind: "write", size: 1, capacity: 4, metadata: {},
    slowOperationMs: 20,
    onSlowOperation: signal => signals.push(signal),
    createWorker() {
      worker = new EventEmitter();
      worker.terminate = async () => 0;
      worker.postMessage = message => { worker.pending = message; };
      setImmediate(() => worker.emit("message", { type: "ready" }));
      return worker;
    }
  });
  try {
    await queue.initialize();
    const first = queue.request("firstWrite", []);
    const second = queue.request("secondWrite", []);
    // Let first enter execution, then hold it past the slow threshold while
    // second waits in the queue past the same threshold.
    await new Promise(resolve => setTimeout(resolve, 45));
    worker.emit("message", { type: "result", requestId: worker.pending.requestId,
      payload: new TextEncoder().encode(JSON.stringify({ value: "done" })) });
    await first;
    // Finish the second request.
    await new Promise(resolve => setTimeout(resolve, 10));
    worker.emit("message", { type: "result", requestId: worker.pending.requestId,
      payload: new TextEncoder().encode(JSON.stringify({ value: "done2" })) });
    await second;
    const waitSignals = signals.filter(s => s.outcome === "slow_queue_wait");
    const execSignals = signals.filter(s => s.outcome === "slow_execution");
    assert.ok(waitSignals.some(s => s.method === "secondWrite" && s.queueWaitMs >= 20));
    assert.ok(execSignals.some(s => s.method === "firstWrite" && s.executionMs >= 20));
    assert.ok(signals.every(s => s.kind === "write" && typeof s.requestId === "string"));
  } finally { await queue.close(); }
});

test("queue timeout emits a timing signal instead of failing silently", async () => {
  const signals = [];
  let worker;
  const queue = new NamedDatabaseQueue({ kind: "write", size: 1, capacity: 4, metadata: {},
    slowOperationMs: 5000, queueTimeoutMs: 20,
    onSlowOperation: signal => signals.push(signal),
    createWorker() {
      worker = new EventEmitter();
      worker.terminate = async () => 0;
      // Hold the only slot long enough for the second write to time out in the
      // queue, then answer so every request settles before the test ends.
      worker.postMessage = message => {
        setTimeout(() => worker.emit("message", { type: "result", requestId: message.requestId,
          payload: new TextEncoder().encode(JSON.stringify({ value: "done" })) }), 60);
      };
      setImmediate(() => worker.emit("message", { type: "ready" }));
      return worker;
    }
  });
  try {
    await queue.initialize();
    const blocker = queue.request("blockingWrite", []);
    await assert.rejects(queue.request("starvedWrite", []), { code: "STORE_QUEUE_TIMEOUT" });
    const timeoutSignals = signals.filter(s => s.outcome === "queue_timeout");
    assert.ok(timeoutSignals.some(s => s.method === "starvedWrite" && s.queueWaitMs >= 20));
    const [holder] = timeoutSignals[0].databaseWorkers.filter(worker => worker.method === "blockingWrite");
    assert.equal(holder.pool, "write");
    assert.equal(holder.phase, "executing");
    assert.ok(holder.requestId);
    assert.equal(await blocker, "done");
  } finally { await queue.close(); }
});


test("database Worker errors retain the originating SQLite diagnostics", () => {
  const original = Object.assign(new Error("database is locked"), {
    databasePath: "/data/store.sqlite", errcode: 5, errstr: "database is locked", code: "ERR_SQLITE_ERROR"
  });
  const restored = deserializeStoreDomainError(structuredClone(serializeStoreDomainError(original)));
  assert.equal(restored.stack, original.stack);
  assert.equal(restored.databasePath, original.databasePath);
  assert.equal(restored.errcode, 5);
  assert.equal(restored.errstr, original.errstr);
});

for (const readClass of ["maintenance", "bulkRead"]) test(`${readClass} leaves a reader for interactive requests`, async () => {
  const workers = [], submitted = [];
  const queue = new NamedDatabaseQueue({
    kind: "read", size: 2, capacity: 4, metadata: {},
    schedulingClass: method => method === "extract" ? readClass : "interactive",
    createWorker() {
      const worker = new EventEmitter();
      worker.terminate = async () => {};
      worker.postMessage = message => submitted.push({ worker, message });
      workers.push(worker);
      setImmediate(() => worker.emit("message", { type: "ready" }));
      return worker;
    }
  });
  const finish = index => {
    const { worker, message } = submitted[index];
    worker.emit("message", { type: "result", requestId: message.requestId,
      payload: new TextEncoder().encode(JSON.stringify({ value: message.method })) });
  };
  try {
    await queue.initialize();
    const a = queue.request("extract", []), b = queue.request("extract", []);
    const interactive = queue.request("session", []);
    assert.deepEqual(submitted.map(x => x.message.method), ["extract", "session"]);
    finish(1);
    assert.equal(await interactive, "session");
    finish(0);
    finish(2);
    await Promise.all([a,b]);
  } finally { await queue.close(); }
});

test("a queue deadline identifies a concurrent SQL statement in another pool without logging its input", async () => {
  const { DatabaseWorkerPool } = await import("../src/store/databaseWorkerPool.mjs");
  const { databaseActivity } = await import("../src/store/databaseWorkerActivity.mjs");
  const { Worker } = await import("node:worker_threads");
  const dbPath = "shared-activity-test";
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const observability = new URL("../src/store/queryObservability.mjs", import.meta.url).href;
  const background = new DatabaseWorkerPool({ dbPath, size: 1, createWorker(workerData) {
    return new Worker(`
      const { parentPort, workerData } = require("node:worker_threads");
      import(workerData.module).then(({ SqliteQueryObservability }) => {
        const observer = new SqliteQueryObservability({ slowQueryMilliseconds: Infinity });
        parentPort.on("message", message => {
          observer.measure("SELECT 'sensitive-text'", "test", "selectOne", () => {
            Atomics.store(workerData.gate, 0, 1);
            Atomics.notify(workerData.gate, 0);
            Atomics.wait(workerData.gate, 0, 1, 5000);
          });
          parentPort.postMessage({ type: "result", requestId: message.requestId,
            payload: new TextEncoder().encode('{"value":[]}') });
        });
        parentPort.postMessage({type:"ready"});
      });`, { eval: true, workerData: { ...workerData, gate, module: observability } });
  } });
  const signals = [];
  const queue = new NamedDatabaseQueue({ kind: "read", size: 1, capacity: 2, metadata: { dbPath },
    onSlowOperation: signal => signals.push(signal), createWorker: () => {
      const worker = new EventEmitter();
      worker.terminate = async () => 0;
      worker.postMessage = () => {};
      setImmediate(() => worker.emit("message", { type: "ready" }));
      return worker;
    } });
  try {
    const reading = background.readTimelineWindow({ sessionId: "private-input" });
    await Atomics.waitAsync(gate, 0, 0, 5000).value;
    assert.equal(Atomics.load(gate, 0), 1);
    await queue.initialize();
    await assert.rejects(queue.request("readSessionSync", [], { timeoutMs: 20 }), { code: "STORE_READ_TIMEOUT" });
    const workers = signals.find(s => s.outcome === "execution_expired").databaseWorkers;
    const timeline = workers.find(w => w.method === "timelineWindow");
    assert.match(timeline.sqlFingerprint, /^[a-f0-9]{16}$/);
    assert.ok(timeline.threadId > 0 && timeline.requestId);
    assert.ok(workers.some(w => w.method === "readSessionSync"));
    assert.doesNotMatch(JSON.stringify(workers), /sensitive-text|private-input/);
    Atomics.store(gate, 0, 2);
    Atomics.notify(gate, 0);
    await reading;
  } finally {
    Atomics.store(gate, 0, 2);
    Atomics.notify(gate, 0);
    await Promise.all([background.close(), queue.close()]);
  }
  assert.deepEqual(databaseActivity(dbPath), []);
});
