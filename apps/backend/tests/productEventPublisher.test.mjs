import assert from "node:assert/strict";
import test from "node:test";
import { createProductEventPublisher } from "../src/application/productEventPublisher.mjs";

function fixture() {
  const calls = [], pending = new Map(), seen = new Set();
  const f = { calls, pending };
  const store = {
    get db() { assert.fail("publisher must never access a database connection"); },
    async command(method, args) {
      calls.push([method, ...args]);
      if (method === "markProductEventsPublished") {
        if (f.ackFailure) throw f.ackFailure;
        for (const id of args[0]) pending.delete(id);
        return { published: args[0].length };
      }
      if (method === "markProductEventPublished") {
        if (f.ackFailure) throw f.ackFailure;
        pending.delete(args[0]);
        return { published: true };
      }
      assert.equal(method, "recordProductEvent");
      if (f.recordFailure) throw f.recordFailure;
      if (f.beforeCommit) await f.beforeCommit;
      const input = args[0];
      if (seen.has(input.eventId)) return { duplicate: true };
      seen.add(input.eventId);
      const sessionId = input.options.detachedSession ? null : "session:1";
      const record = { ...input, duplicate: false, sessionId, requestedSessionId: input.options.sessionId,
        sessionEvent: sessionId ? { eventId: input.eventId, type: input.type, sessionId } : null,
        outboxId: `product-event:${input.eventId}` };
      pending.set(record.outboxId, record);
      if (f.afterCommitFailure) throw f.afterCommitFailure;
      return record;
    },
    async query(method, [limit]) {
      assert.equal(method, "readPendingProductEventOutbox");
      calls.push([method]);
      return [...pending.values()].slice(0, limit);
    }
  };
  const sseClients = new Set([{ write: frame => calls.push(["sse", frame]) }]);
  f.options = {
    store, sseClients, now: () => "2026-09-27T00:00:00Z",
    eventLog: { append: event => { calls.push(["replay", event]); return { id: 1, ...event }; } },
    getClientDeviceGateway: () => null,
    scheduleStateSyncPublish: () => calls.push(["sync"]), requestWorkerSessionSummary: id => calls.push(["summary", id]),
    notifySessionEventListeners: event => calls.push(["listener", event]),
    publishDshSessionEvent: event => calls.push(["dsh", event]),
    handleScheduledWorkEvent: () => calls.push(["scheduled"]),
    reconcileCompletedCollaborationProject: () => calls.push(["collaboration"]),
    reconcileConflictResolutionSession: id => calls.push(["conflict", id]),
    logger: { warn: message => calls.push(["warning", message]), error: message => calls.push(["error", message]) }
  };
  f.sseClients = sseClients;
  return f;
}

test("product events wait for a committed command before SSE and acknowledge only after publication", async () => {
  const f = fixture();
  let commit;
  f.beforeCommit = new Promise(resolve => { commit = resolve; });
  const publisher = createProductEventPublisher(f.options);
  const result = publisher.emitEvent("SessionCommandCompleted", { item: { id: "one" } }, { sessionId: "logical:1", eventId: "event:1" });
  assert.deepEqual(f.calls.map(([kind]) => kind), ["recordProductEvent"]);
  commit();
  const event = await result;
  assert.equal(event.eventId, "event:1");
  assert.deepEqual(f.calls.map(([kind]) => kind), ["recordProductEvent", "replay", "sse", "sync", "listener", "dsh", "markProductEventPublished"]);
  assert.equal(await publisher.emitEvent("SessionCommandCompleted", {}, { eventId: "event:1" }), null);
  assert.equal(f.calls.filter(([kind]) => kind === "sse").length, 1);
});

test("persistence failure cannot publish replay, SSE or state notifications", async () => {
  const f = fixture();
  f.recordFailure = new Error("storage unavailable");
  await assert.rejects(createProductEventPublisher(f.options).emitEvent("WorkerSessionChanged", {}), /storage unavailable/);
  assert.equal(f.calls.some(([kind]) => ["replay", "sse", "sync", "listener"].includes(kind)), false);
});

test("legacy transaction rollback drops publication and commit captures the original payload", async () => {
  const f = fixture(), callbacks = [];
  f.options.afterCommit = callback => callbacks.push(callback);
  const publisher = createProductEventPublisher(f.options);
  assert.equal(publisher.emitEvent("WorkerSessionChanged", { changed: "rollback" }), null);
  callbacks.length = 0;
  assert.deepEqual(f.calls, []);
  const payload = { changed: "committed" };
  assert.equal(publisher.emitEvent("WorkerSessionChanged", payload), null);
  payload.changed = "later mutation";
  callbacks.shift()();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.calls.find(([kind]) => kind === "replay")[1].payload.changed, "committed");
});

test("subscriber asynchronous rejection cannot suppress other subscribers or deferred work", async () => {
  const f = fixture();
  f.sseClients.add({ write: () => { throw new Error("disconnected"); } });
  f.options.handleScheduledWorkEvent = async () => { throw new Error("scheduled failure"); };

  await createProductEventPublisher(f.options).emitEvent("AgentWorkCompleted", { task: { kind: "collaboration", operationId: "operation:1" } });
  assert.equal(f.calls.filter(([kind]) => kind === "warning").length, 1);
  assert.equal(f.calls.filter(([kind]) => kind === "error").length, 1);
  assert.equal(f.calls.filter(([kind]) => kind === "listener").length, 1);
  assert.deepEqual(f.calls.find(([kind]) => kind === "conflict"), ["conflict", "session:1"]);
});

test("commit followed by a lost reply is recovered from durable outbox without repeating record", async () => {
  const f = fixture();
  f.afterCommitFailure = Object.assign(new Error("reply lost"), { code: "STORE_WRITE_COMMITTED_RESULT_UNAVAILABLE", committed: true });
  const publisher = createProductEventPublisher(f.options);
  await assert.rejects(publisher.emitEvent("WorkerSessionChanged", { value: 1 }, { eventId: "stable:one" }), { code: "STORE_WRITE_COMMITTED_RESULT_UNAVAILABLE", committed: true });
  assert.equal(f.calls.some(([kind]) => kind === "sse"), false);
  assert.deepEqual(await publisher.replayPending(), { published: 1, hasMore: false });
  assert.equal(f.calls.filter(([kind]) => kind === "recordProductEvent").length, 1);
  assert.equal(f.calls.filter(([kind]) => kind === "sse").length, 1);
  assert.equal(f.calls.find(([kind]) => kind === "replay")[1].eventId, "stable:one");
});

test("an unknown ACK is reconciled without duplicating in-process SSE or listeners", async () => {
  const f = fixture();
  f.ackFailure = Object.assign(new Error("ack lost"), { code: "STORE_WRITE_COMMITTED_RESULT_UNAVAILABLE", committed: true });
  const publisher = createProductEventPublisher(f.options);
  await assert.rejects(publisher.emitEvent("WorkerSessionChanged", {}, { eventId: "ack:one" }), { code: "STORE_WRITE_COMMITTED_RESULT_UNAVAILABLE", committed: true });
  f.ackFailure = null;
  await Promise.all([publisher.replayPending(), publisher.replayPending()]);
  assert.equal(f.calls.filter(([kind]) => kind === "sse").length, 1);
  assert.equal(f.calls.filter(([kind]) => kind === "listener").length, 1);
  assert.equal(f.pending.size, 0);
});

test("detached deletion publishes without a Session listener and ignored publication failures are observed", async () => {
  const f = fixture();
  const publisher = createProductEventPublisher(f.options);
  await publisher.emitEvent("SessionDeleted", { sessionId: "gone" }, { detachedSession: true });
  assert.equal(f.calls.filter(([kind]) => kind === "listener").length, 0);
  f.recordFailure = new Error("ignored rejection");
  publisher.emitEvent("WorkerSessionChanged", {});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.calls.filter(([kind]) => kind === "error").length, 1);
});

test("conflict supervision retries a failed check and does not repeat it after a lost ACK", async () => {
  const f = fixture();
  let attempts = 0;
  f.options.reconcileConflictResolutionSession = async () => {
    if (++attempts === 1) throw new Error("check interrupted");
  };
  const publisher = createProductEventPublisher(f.options);
  await assert.rejects(publisher.emitEvent("AgentWorkCompleted", {}), /check interrupted/);
  assert.equal(f.pending.size, 1);
  f.ackFailure = new Error("ack lost");
  await assert.rejects(publisher.replayPending(), /ack lost/);
  f.ackFailure = null;
  await publisher.replayPending();
  assert.equal(attempts, 2);
  assert.equal(f.pending.size, 0);
  assert.equal(f.calls.filter(([kind]) => kind === "sse").length, 1);
});

test("backlog isolates failed and busy events, waits for follow-ups and skips unused SSE encoding", async () => {
  const f = fixture();
  f.sseClients.clear();
  const gateway = [], checks = [], encoded = [];
  const release = Promise.withResolvers(), followups = Promise.withResolvers();
  f.options.getClientDeviceGateway = () => ({ events: {
    invalidate() {}, publishControl: kind => gateway.push(kind)
  } });
  f.options.waitForFollowups = () => { followups.resolve(); return release.promise; };
  f.options.eventLog.append = event => ({ ...event, toJSON() { encoded.push(event.eventId); return event; } });
  f.options.reconcileDispatch = async (_, payload) => {
    checks.push(payload.task.id);
    if (payload.task.id === 1) throw new Error("dispatch still pending");
  };
  const rows = [1, 2, 3].map(id => ({
    eventId: String(id), cursor: id, outboxId: "product-event:" + id,
    type: "AgentWorkStarted", payload: { task: { id, source: { coordinationDispatchId: "d:" + id } } }
  }));
  rows.push({ cursor: 4, outboxId: "product-event:4", errorCode: "PRODUCT_EVENT_PAYLOAD_INVALID" });
  for (const row of rows) f.pending.set(row.outboxId, row);
  f.options.store.query = async (method, [key]) => {
    if (method === "readPendingProductEvent") return f.pending.get(key);
    assert.equal(method, "readPendingProductEventPage");
    assert.equal(key, 0);
    return rows;
  };
  f.options.retryDelayMs = 60000;
  const publisher = createProductEventPublisher(f.options);
  const backlog = publisher.replayBacklog();
  assert.equal(publisher.replayBacklog(), backlog);
  await followups.promise;
  await publisher.publishPendingIds(["product-event:2"]);
  assert.equal(f.pending.size, 4);
  release.resolve();
  await backlog;
  assert.deepEqual(checks, [1, 2, 3]);
  assert.deepEqual(encoded, []);
  assert.deepEqual(gateway, ["agents", "agents", "agents"]);
  assert.deepEqual([...f.pending.keys()], ["product-event:1", "product-event:4"]);
  assert.deepEqual(f.calls.filter(([name]) => name === "markProductEventsPublished"),
    [["markProductEventsPublished", ["product-event:2", "product-event:3"]]]);
});

test("lost batch acknowledgement does not broadcast or reconcile an event twice", async () => {
  const f = fixture();
  let checks = 0;
  f.options.reconcileDispatch = async () => { checks++; };
  const row = { cursor: 1, outboxId: "product-event:one", eventId: "one",
    type: "AgentWorkStarted", payload: { task: { source: { coordinationDispatchId: "d" } } } };
  f.pending.set(row.outboxId, row);
  f.options.store.query = async () => [...f.pending.values()];
  f.ackFailure = new Error("lost ACK");
  const publisher = createProductEventPublisher(f.options);
  await assert.rejects(publisher.replayBacklog(), /lost ACK/);
  assert.equal(f.pending.size, 1);
  f.ackFailure = null;
  await publisher.replayBacklog();
  assert.equal(checks, 1);
  assert.equal(f.pending.size, 0);
  assert.equal(f.calls.filter(([kind]) => kind === "sse").length, 1);
});
