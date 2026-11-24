import {testWorkerAt} from "./helpers/testWorkerAt.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout as pause } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { RunIsolationStore } from "../src/runIsolation/runIsolationStore.mjs";
import { fixture, prepareInput, session } from "./runIsolationTestHelpers.mjs";

const faultWorker = new URL("./fixtures/runIsolationFaultWorker.mjs", import.meta.url);

test("Run main facade has no SQLite, SQL or transaction callback entry", async t => {
  await assert.rejects(import("../src/runIsolation/runIsolationSqlStore.mjs"), { code: "DATABASE_WORKER_REQUIRED" });
  const { service } = await fixture(t);
  for (const name of ["db", "transaction", "prepare", "exec", "query", "command"]) assert.equal(service.store[name], undefined);
  await assert.rejects(service.store.saveExecutionEvidence("run:invalid", 1, { callback: () => null }), { code: "STORE_ARGUMENTS_INVALID" });
  const worker = new Worker(new URL("../src/runIsolation/runIsolationStoreWorker.mjs", import.meta.url), {
    workerData: { role: "run-isolation-store", kind: "write", dbPath: service.store.path }
  });
  t.after(() => worker.terminate());
  assert.equal((await once(worker, "message"))[0].type, "ready");
  const response = once(worker, "message");
  worker.postMessage({ type: "execute", requestId: "forbidden", method: "transaction", args: [] });
  assert.equal((await response)[0].error.code, "RUN_STORE_OPERATION_FORBIDDEN");
});

test("a SQLite writer lock leaves main event handling responsive", async t => {
  const { service } = await fixture(t);
  const { context } = await service.prepareRun(prepareInput({ idempotencyKey: "worker-lock" }), session);
  const lock = new Worker(faultWorker, { workerData: { dbPath: service.store.path, mode: "lock" } });
  t.after(() => lock.terminate());
  assert.equal((await once(lock, "message"))[0].type, "locked");
  let settled = false;
  const update = service.store.heartbeat(context.runId, context.fencingToken, new Date().toISOString());
  update.then(() => { settled = true; }, () => { settled = true; });
  await pause(40);
  assert.equal(settled, false, "The main timer must run while SQLite is waiting for the lock");
  lock.postMessage("release");
  const result = await update;
  assert.ok(result.resourceVersion > context.resourceVersion);
});

test("concurrent Run CAS commands commit exactly one transition", async t => {
  const { service } = await fixture(t);
  const { context } = await service.prepareRun(prepareInput({ idempotencyKey: "worker-cas" }), session);
  const run = await service.store.getRun(context.runId);
  const transition = { expectedVersion: run.resourceVersion, fencingToken: run.fencingToken,
    fromStates: ["ready"], state: "recoverable", patch: { outcome: "unknown" } };
  const results = await Promise.allSettled([
    service.store.updateRun(run.runId, transition), service.store.updateRun(run.runId, transition)
  ]);
  assert.equal(results.filter(value => value.status === "fulfilled").length, 1);
  assert.equal(results.find(value => value.status === "rejected").reason.code, "RUN_STALE_VERSION");
  assert.equal((await service.store.getRun(run.runId)).resourceVersion, run.resourceVersion + 1);
});

test("worker death after commit is settled from the durable receipt and the mutation is not replayed", async t => {
  const { service } = await fixture(t);
  const { context } = await service.prepareRun(prepareInput({ idempotencyKey: "worker-crash" }), session);
  const before = await service.store.eventRefs(context.runId);
  await service.store.close();
  const store = new RunIsolationStore(service.store.path, { createWorker: testWorkerAt(faultWorker) });
  t.after(() => store.close());
  await store.initialize();
  // The writer died, but its receipt committed with the mutation, so the caller
  // receives the original result instead of an undecided outcome.
  const eventId = await store.appendEvent(context.runId, "CrashAfterCommit");
  assert.match(eventId, /^run_event:/);
  // This read starts a replacement Worker after the exited writer is retired.
  const after = await store.eventRefs(context.runId);
  assert.equal(after.length, before.length + 1);
  assert.ok(after.includes(eventId));
  await store.close();
  await service.store.initialize();
  assert.deepEqual(await service.store.eventRefs(context.runId), after);
});

test("queue overload is not submitted and a timed out commit is reconciled once", async t => {
  const { service } = await fixture(t);
  const { context } = await service.prepareRun(prepareInput({ idempotencyKey: "worker-overload" }), session);
  const before = await service.store.eventRefs(context.runId);
  await service.store.close();
  const store = new RunIsolationStore(service.store.path, {
    createWorker: testWorkerAt(faultWorker), queueCapacity: 1, writeTimeoutMs: 25, queueTimeoutMs: 2000
  });
  t.after(() => store.close());
  await store.initialize();
  const write = assert.rejects(store.appendEvent(context.runId, "DelayAfterCommit"), { code: "STORE_WRITE_COMMITTED_RESULT_UNAVAILABLE", committed: true });
  const queuedRead = store.eventRefs(context.runId);
  await assert.rejects(store.listRuns(), { code: "STORE_QUEUE_FULL", outcome: "not_submitted" });
  await write;
  const after = await queuedRead;
  assert.equal(after.length, before.length + 1);
  await store.close();
  await assert.rejects(store.getRun(context.runId), { code: "STORE_CLOSED", outcome: "not_submitted" });
  await store.initialize();
  assert.deepEqual(await store.eventRefs(context.runId), after);
});
