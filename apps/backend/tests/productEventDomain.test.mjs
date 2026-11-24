import assert from "node:assert/strict";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AsyncCorptieStore } from "../src/store/asyncCorptieStore.mjs";
import { createProductEventDomain } from "../src/store/productEventDomain.mjs";
import { createProductEventPublisher } from "../src/application/productEventPublisher.mjs";

function mutate(paths, action) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./fixtures/productEventFixtureWorker.mjs", import.meta.url), { workerData: { paths, action } });
    worker.once("message", message => message.error ? reject(new Error(message.error)) : resolve(message.value));
    worker.once("error", reject);
    worker.once("exit", code => { if (code !== 0) reject(new Error(`Fixture exited: ${code}`)); });
  });
}
async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "corptie-product-domain-"));
  const paths = { dbPath: join(directory, "state.sqlite"), configPath: join(directory, "config.json"), dataRoot: directory };
  const stores = [];
  t.after(async () => { await Promise.all(stores.map(store => store.close())); await rm(directory, { recursive: true, force: true }); });
  const seeded = await mutate(paths, "seed");
  const open = async options => {
    const store = new AsyncCorptieStore({ ...paths, readConcurrency: 1, ...options });
    stores.push(store); await store.initialize(); return store;
  };
  return { ...seeded, paths, store: await open(options), open };
}
const event = (type, payload, eventId = type) => ({ type, payload, eventId,
  options: { sessionId: "logical:one" }, createdAt: "2026-11-21T00:00:00Z" });

test("product event executor rejects the HTTP thread before opening or reading SQLite", () => {
  assert.throws(() => createProductEventDomain(new Proxy({}, { get() { assert.fail("main Store access"); } })), /database Worker/);
});

test("real product command atomically records canonical metadata, visible notices and synchronous message eligibility", { timeout: 30000 }, async t => {
  const { store, task, paths } = await fixture(t);
  const record = input => store.command("recordProductEvent", [input]);
  const projected = await record(event("AgentWorkFailed", { task }));
  assert.equal(projected.sessionId, "session:one");
  const message = await store.getSessionItem("session:one", "message:one");
  const metadata = JSON.parse(message.rawMetadataJSON);
  assert.equal(metadata.withdrawalAvailable, true, "Worker must call pure eligibility handlers, not inspect a Promise");
  assert.equal(metadata.deletionAvailable, true);
  for (const type of ["SessionCoordinationCompleted", "SessionCoordinationMilestone"]) {
    const rawMetadataJSON = JSON.stringify({ coordinationEvent: { kind: "summary", batchId: "batch:one" } });
    await record(event(type, { item: { id: type, type: "agentMessage", text: "summary", rawMetadataJSON } }));
    assert.equal((await store.getSessionItem("session:one", type)).rawMetadataJSON, rawMetadataJSON);
  }
  for (const type of ["SessionCommandCompleted", "SessionToolPreparationWarning", "ChildTaskDiscardConfirmationRequested", "ChildTaskDiscardConfirmationResolved"]) {
    await record(event(type, { item: { id: type, type: "system", text: "notice", status: "completed" } }));
    assert.equal((await store.getSessionItem("session:one", type)).text, "notice");
  }
  await record(event("SessionRecoveryCommitted", { attempt: { attemptId: "recovery" } }));
  assert.match((await store.getSessionItem("session:one", "recovery-notice:recovery")).text, /历史上下文/);
  const before = await store.query("readPendingProductEventOutbox", [200]);
  assert.equal(before.length, 8);
  assert.equal((await record(event("AgentWorkFailed", { task }))).duplicate, true);
  assert.equal((await store.query("readPendingProductEventOutbox", [2])).length, 2);
  assert.ok(before.every(row => row.outboxId.startsWith("product-event:")));
  const detached = await record({ ...event("SessionDeleted", { sessionId: "gone" }), options: { detachedSession: true } });
  assert.equal(detached.sessionId, null);
  assert.equal(detached.sessionEvent, null);
  await store.command("markProductEventPublished", [detached.outboxId, "now"]);
  await store.command("markProductEventPublished", [detached.outboxId, "now"]);
  await assert.rejects(store.command("markProductEventPublished", ["provider:other", "now"]), { code: "PRODUCT_EVENT_INPUT_INVALID" });
  await mutate(paths, "rejectOutbox");
  await assert.rejects(record(event("SessionCommandCompleted", { item: { id: "rolled-back", type: "system", text: "must disappear" } }, "rollback")), /injected outbox failure/);
  assert.equal(await store.getSessionItem("session:one", "rolled-back"), null);
  assert.equal((await store.query("readPendingProductEventOutbox", [200])).some(row => row.eventId === "rollback"), false);
});

test("commit before Worker crash remains recoverable after a new publisher starts", { timeout: 30000 }, async t => {
  const { store, open } = await fixture(t, { createWorker: workerData =>
    new Worker(new URL("./fixtures/productEventCrashWorker.mjs", import.meta.url), { workerData }) });
  const input = event("SessionCommandCompleted", { item: { id: "recoverable", type: "agentMessage", text: "durable" } }, "stable:crash");
  await assert.rejects(store.command("recordProductEvent", [input]), { code: "STORE_WRITE_COMMITTED_RESULT_UNAVAILABLE", committed: true });
  await store.close();
  const recovered = await open();
  const frames = [], notifications = [], followups = [];
  const publisher = createProductEventPublisher({ store: recovered, now: () => "2026-11-21T00:00:01Z",
    eventLog: { append: value => ({ id: frames.length + 1, ...value }) },
    sseClients: new Set([{ write: frame => frames.push(frame) }]),
    notifySessionEventListeners: value => notifications.push(value),
    onCommittedEvent: (type, payload, options) => followups.push({ type, payload, options }) });
  assert.deepEqual(await publisher.replayPending({ limit: 20 }), { published: 1, hasMore: false });
  assert.equal(frames.length, 1);
  assert.match(frames[0], /stable:crash/);
  assert.equal(notifications[0].sessionId, "session:one");
  assert.equal(notifications[0].eventId, "stable:crash");
  assert.equal(followups[0].options.sessionId, "logical:one");
  assert.equal((await recovered.getSessionItem("session:one", "recoverable")).text, "durable");
  assert.deepEqual(await publisher.replayPending(), { published: 0, hasMore: false });
  assert.equal((await recovered.command("recordProductEvent", [input])).duplicate, true);
});
