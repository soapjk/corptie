import assert from "node:assert/strict";
import test from "node:test";
import { createProviderEventPublisher } from "../src/application/providerEventPublisher.mjs";

function fixture() {
  const calls = [];
  const frames = [];
  const publisher = createProviderEventPublisher({
    store: {
      acknowledgeProviderOutbox: (id) => calls.push(["published", id]),
      readPendingProviderOutboxPage: async () => []
    },
    eventLog: { append: (event) => { calls.push(["event", event]); return { id: calls.length, ...event }; } },
    sseClients: new Set([{ write: (frame) => frames.push(frame) }]),
    now: () => "2026-01-01T00:00:00Z",
    resolveProviderEventBinding: () => ({ sessionId: "session" }),
    scheduleTimelineChangePublish: (value) => calls.push(["timeline", value]),
    scheduleStateSyncPublish: () => calls.push(["state"]),
    scheduleAgentWorkDrain: (id) => calls.push(["drain", id]),
    onCommittedMessageDelivery: (value) => calls.push(["delivery", value]),
    publishDeviceTimeline: (id) => calls.push(["device", id])
  });
  const row = (topic, payload = {}, event_type = "") => ({
    topic, outbox_id: topic, payload_json: JSON.stringify(payload), event_type
  });
  return { publisher, calls, frames, row };
}

test("each outbox topic publishes its effects before acknowledging its row", async () => {
  const f = fixture();
  await f.publisher.publishProviderEventOutbox([
    f.row("timeline", { sessionId: "session" }),
    f.row("state"),
    f.row("provider-commands", { sessionId: "session" }, "MessageDeliveryQueued")
  ]);
  assert.deepEqual(f.calls.map(([name]) => name), [
    "timeline", "published", "state", "published", "delivery", "drain", "published"
  ]);
});

test("a malformed outbox row remains unpublished without blocking subsequent rows", async () => {
  const f = fixture();
  await f.publisher.publishProviderEventOutbox([
    { topic: "state", outbox_id: "bad", payload_json: "invalid json" },
    f.row("state")
  ]);
  assert.deepEqual(f.calls, [["state"], ["published", "state"]]);
});

test("provider startup never acknowledges product events or unowned topics", async () => {
  const f = fixture();
  await f.publisher.publishProviderEventOutbox([f.row("product-events"), f.row("future-topic"), f.row("state")]);
  assert.deepEqual(f.calls, [["state"], ["published", "state"]]);
});

test("usage wake publishes persisted context and notifies durable session listeners", async () => {
  const f = fixture();
  const received = [];
  const stop = f.publisher.addSessionEventListener((event) => received.push(event));
  const sessionEvent = { sessionId: "session", type: "usage" };
  await f.publisher.publishProviderEventOutbox([f.row("provider-events", {
    event: { type: "usage.updated", providerId: "test-provider", bindingId: "binding" },
    sessionEvent, sessionId: "session", usage: { providerId: "test-provider", model: "model-a", context: { tokens: 12 } }
  })]);
  assert.deepEqual(f.calls.filter(([name]) => name === "event").map(([, event]) => event.type), [
    "ProviderEventCommitted", "SessionUsageUpdated"
  ]);
  assert.equal(f.frames.length, 2);
  const usage = f.calls.filter(([name]) => name === "event").map(([, event]) => event).find(event => event.type === "SessionUsageUpdated");
  assert.deepEqual(usage.payload, { sessionId: "session", providerId: "test-provider", model: "model-a", context: { tokens: 12 } });
  assert.deepEqual(received, [sessionEvent]);
  assert.deepEqual(f.calls.at(-1), ["published", "provider-events"]);
  stop();
  await f.publisher.notifySessionEventListeners(sessionEvent);
  assert.equal(received.length, 1);
});

test("one failing listener does not prevent subsequent listeners", async () => {
  const f = fixture();
  const received = [];
  f.publisher.addSessionEventListener(() => { throw new Error("listener failed"); });
  f.publisher.addSessionEventListener((event) => received.push(event));
  const event = { sessionId: "session", type: "completed" };
  await assert.rejects(f.publisher.notifySessionEventListeners(event), AggregateError);
  assert.deepEqual(received, [event]);
});

test("a lost ACK retries persistence without repeating the delivered effects", async () => {
  let attempts = 0, broadcasts = 0;
  const publisher = createProviderEventPublisher({
    store: { acknowledgeProviderOutbox: async () => { if (++attempts === 1) throw new Error("lost ACK"); } },
    now: () => "now", scheduleStateSyncPublish: async () => { broadcasts++; }
  });
  const row = { outbox_id: "state:one", topic: "state", payload_json: "{}" };
  assert.equal((await publisher.publishProviderEventOutbox([row])).deferred, 1);
  assert.equal((await publisher.publishProviderEventOutbox([row])).acknowledged, 1);
  assert.equal(attempts, 2);
  assert.equal(broadcasts, 1);
  await publisher.close();
});

test("an unavailable async listener keeps the durable row pending while other listeners receive it", async () => {
  const f = fixture();
  let failed = true, delivered = 0;
  f.publisher.addSessionEventListener(async () => { if (failed) throw new Error("temporarily unavailable"); });
  f.publisher.addSessionEventListener(async () => { delivered++; });
  const row = f.row("provider-events", { sessionEvent: { type: "turn.completed" } });
  assert.equal((await f.publisher.publishProviderEventOutbox([row])).deferred, 1);
  assert.equal(f.calls.filter(([name]) => name === "published").length, 0);
  assert.equal(delivered, 1);
  failed = false;
  assert.equal((await f.publisher.publishProviderEventOutbox([row])).acknowledged, 1);
  await f.publisher.close();
});
