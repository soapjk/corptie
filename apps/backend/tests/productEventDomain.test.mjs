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

test("live Automation events write one creation receipt and update one stable card per run", async t => {
  const { store } = await fixture(t);
  const record = input => store.command("recordProductEvent", [input]);
  const task = { automationId: "automation", name: "Original plan", timezone: "Asia/Shanghai",
    message: { text: "Original instruction" }, expiresAt: "2026-12-12T22:05:00Z" };
  const created = event("ScheduledSessionTaskCreated", { task }, "created");
  await record(created);
  assert.ok((await record(created)).duplicate);
  const creation = await store.getSessionItem("session:one", "automation-event:created");
  assert.equal(creation.automationReceipt.plan.message, task.message.text);
  const run = { runId: "first", status: "queued", createdAt: "2026-12-12T22:00:00Z" };
  await record(event("ScheduledSessionRunQueued", { task, run }, "queued"));
  const queued = await store.getSessionItem("session:one", "automation-run:first");
  assert.equal(queued.automationReceipt.execution.status, "queued");
  await record(event("ScheduledSessionRunCompleted", {
    task: { ...task, name: "Edited", expiresAt: null, message: { text: "Next instruction" } },
    run: { ...run, status: "completed", completedAt: "2026-12-12T22:01:00Z" }
  }, "done"));
  const done = await store.getSessionItem("session:one", "automation-run:first");
  assert.equal(done.createdAt, queued.createdAt);
  assert.equal(done.automationReceipt.revision, "done");
  assert.deepEqual(done.automationReceipt.plan, queued.automationReceipt.plan);
  assert.equal(done.automationReceipt.execution.status, "completed");
  assert.equal(done.automationReceipt.execution.completedAt, "2026-12-12T22:01:00Z");
  assert.equal(await store.getSessionItem("session:one", "automation-event:done"), null);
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

const crashAfterCommit = { createWorker: workerData =>
  new Worker(new URL("./fixtures/productEventCrashWorker.mjs", import.meta.url), { workerData }) };

test("Automation recovery preserves the original card when the Worker exits before acknowledging the write", async t => {
  const { store, open } = await fixture(t, crashAfterCommit);
  const task = { automationId: "a", message: { text: "Only run once" }, expiresAt: "2026-12-12T22:05:00Z" };
  const input = event("ScheduledSessionTaskCreated", { task }, "stable:receipt");
  const result = await store.command("recordProductEvent", [input]);
  assert.equal(result.eventId, input.eventId);
  assert.equal(result.duplicate, false);
  await store.close();
  const recovered = await open();
  const item = await recovered.getSessionItem("session:one", "automation-event:stable:receipt");
  assert.equal(item.automationReceipt.plan.message, task.message.text);
  assert.equal(item.automationReceipt.plan.expiresAt, task.expiresAt);
  assert.equal((await recovered.command("recordProductEvent", [input])).duplicate, true);
  const pending = await recovered.query("readPendingProductEventOutbox", [20]);
  assert.deepEqual(pending.map(record => record.eventId), [input.eventId]);
});

test("commit before Worker crash remains recoverable after a new publisher starts", { timeout: 30000 }, async t => {
  const { store, paths, open } = await fixture(t, crashAfterCommit);
  await mutate(paths, "omitProductEventResult");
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

test("replay reads and acknowledges a bounded page, retaining detached events and stable session identities", { timeout: 30000 }, async t => {
  const { store } = await fixture(t);
  const ids = Array.from({ length: 105 }, (_, i) => "bulk:" + i);
  for (const [i, id] of ids.entries()) {
    const input = event("BulkEvent", { number: i }, id);
    if (i === 0) input.options = { detachedSession: true };
    await store.command("recordProductEvent", [input]);
  }
  const invalid = { code: "PRODUCT_EVENT_INPUT_INVALID" };
  await assert.rejects(store.command("markProductEventsPublished", [["product-event:bulk:1", "provider:other"]]), invalid);
  await assert.rejects(store.command("markProductEventsPublished", [Array(201).fill("product-event:bulk:1")]), invalid);
  const calls = [], events = [], sessions = [];
  const publisher = createProductEventPublisher({
    store: {
      query(method, args) { calls.push([method]); return store.query(method, args); },
      command(method, args) { calls.push([method, args[0].length]); return store.command(method, args); }
    },
    sseClients: new Set(), now: () => "now",
    eventLog: { append(value) { events.push(value.eventId); return value; } },
    notifySessionEventListeners: value => sessions.push([value.eventId, value.sessionId, value.payload.number])
  });
  const start = performance.now();
  await publisher.replayBacklog();
  const elapsed = performance.now() - start;
  assert.deepEqual(calls, [
    ["readPendingProductEventPage"], ["markProductEventsPublished", 100],
    ["readPendingProductEventPage"], ["markProductEventsPublished", 5]
  ]);
  assert.deepEqual(events, ids);
  assert.deepEqual(sessions, ids.slice(1).map((id, i) => [id, "session:one", i + 1]));
  assert.deepEqual(await store.query("readPendingProductEventOutbox", [200]), []);
  assert.equal((await store.command("markProductEventsPublished", [["product-event:bulk:4"]])).published, 0);
  t.diagnostic("105 product events in " + elapsed.toFixed(1) + " ms. 2 page reads and 2 write commands");
});
