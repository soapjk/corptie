import assert from "node:assert/strict";
import test from "node:test";
import { createStateSyncPublisher } from "../src/application/stateSyncPublisher.mjs";
import { mapClaudeTurnSettled, mapCodexProviderNotification, mapOpenClackyProviderChange } from "../src/application/providerEventEnvelope.mjs";


function fixture() {
  const timers = [];
  const calls = [];
  let service = {
    changesAfter: (revision) => {
      calls.push(["changes", revision]);
      return { baseRevision: revision, revision: 4, upserts: { sessions: [{ id: "one", status: "idle" }] } };
    },
    snapshot: () => ({ revision: 4, sessions: [] })
  };
  const publisher = createStateSyncPublisher({
    readService: () => service,
    readRevision: () => 4,
    invalidateDevices: () => calls.push(["invalidate"]),
    recordSessionDiagnostic: (...args) => calls.push(["diagnostic", ...args]),
    scheduleTimeout: (callback, delay) => {
      const timer = { callback, delay, unref() {} };
      timers.push(timer);
      return timer;
    },
    cancelTimeout: (timer) => calls.push(["cancel", timer]),
    warn: (message) => calls.push(["warn", message])
  });
  function connect(revision) {
    const frames = [];
    const response = { write: (frame) => frames.push(frame) };
    publisher.stateSyncClients.set(response, revision);
    return { frames, response };
  }
  return { publisher, timers, calls, connect, setService: (value) => { service = value; } };
}

test("scheduling coalesces bursts while still invalidating device state on every mutation", async () => {
  const f = fixture();
  f.connect(1);
  f.publisher.scheduleStateSyncPublish();
  f.publisher.scheduleStateSyncPublish();
  assert.equal(f.timers.length, 1);
  assert.equal(f.timers[0].delay, 20);
  assert.equal(f.calls.filter(([name]) => name === "invalidate").length, 2);
  (await f.timers[0].callback());
  f.publisher.scheduleStateSyncPublish();
  assert.equal(f.timers.length, 2);
});

test("equal client revisions share one payload read; current clients receive no duplicate", async () => {
  const f = fixture();
  const first = f.connect(1);
  const second = f.connect(1);
  const current = f.connect(4);
  (await f.publisher.publishStateChangesIfNeeded());
  assert.deepEqual(f.calls.filter(([name]) => name === "changes"), [["changes", 1]]);
  assert.deepEqual(first.frames, second.frames);
  assert.match(first.frames[0], /id: 4\nevent: state-change-set\n/);
  assert.deepEqual(current.frames, []);
  assert.equal(f.publisher.stateSyncClients.get(first.response), 4);
});

test("missing replay history publishes a snapshot and advances only to its revision", async () => {
  const f = fixture();
  const client = f.connect(1);
  f.setService({
    changesAfter: () => ({ snapshotRequired: true }),
    snapshot: () => ({ revision: 3, sessions: [] })
  });
  (await f.publisher.publishStateChangesIfNeeded());
  assert.match(client.frames[0], /event: state-snapshot/);
  assert.equal(f.publisher.stateSyncClients.get(client.response), 3);
});

test("failed stable reads preserve the client cursor and schedule a retry", async () => {
  const f = fixture();
  const client = f.connect(1);
  f.setService({ changesAfter: () => { throw new Error("unstable snapshot"); } });
  (await f.publisher.publishStateChangesIfNeeded());
  assert.equal(f.publisher.stateSyncClients.get(client.response), 1);
  assert.deepEqual(client.frames, []);
  assert.equal(f.timers.length, 1);
  assert.equal(f.calls[0][0], "warn");
});

test("cancellation releases the timer without discarding connected clients", () => {
  const f = fixture();
  f.connect(1);
  f.publisher.scheduleStateSyncPublish();
  f.publisher.cancelPendingPublish();
  f.publisher.cancelPendingPublish();
  assert.equal(f.calls.filter(([name]) => name === "cancel").length, 1);
  assert.equal(f.publisher.stateSyncClients.size, 1);
  f.publisher.scheduleStateSyncPublish();
  assert.equal(f.timers.length, 2);
});

test("no client means no timer; an unavailable service produces no frames", async () => {
  const f = fixture();
  f.publisher.scheduleStateSyncPublish();
  assert.equal(f.timers.length, 0);
  const client = f.connect(1);
  f.setService(null);
  (await f.publisher.publishStateChangesIfNeeded());
  assert.deepEqual(client.frames, []);
});

test('late reads do not resurrect disconnected streams or regress a replaced cursor',async()=>{
 const f=fixture(),first=f.connect(1),second=f.connect(1);let resolve;
 f.setService({changesAfter:()=>new Promise(done=>resolve=done)});
 const publishing=f.publisher.publishStateChangesIfNeeded();await Promise.resolve();
 f.publisher.stateSyncClients.delete(first.response);f.publisher.stateSyncClients.set(second.response,8);
 resolve({baseRevision:1,revision:4,upserts:{sessions:[]}});await publishing;
 assert.deepEqual(first.frames,[]);assert.equal(f.publisher.stateSyncClients.has(first.response),false);
 assert.deepEqual(second.frames,[]);assert.equal(f.publisher.stateSyncClients.get(second.response),8);
});

test("terminal events reach both live subscribers while a durable read is blocked", async () => {
  const blocked = Promise.withResolvers();
  const publisher = createStateSyncPublisher({
    readService: () => ({ changesAfter: () => blocked.promise }),
    readRevision: () => 2, invalidateDevices() {}, recordSessionDiagnostic() {}
  });
  const receivers = [[], []];
  for (const frames of receivers) {
    const response = { write: frame => frames.push(frame) };
    publisher.attachLiveState(response);
    publisher.stateSyncClients.set(response, 1);
  }
  const publishing = publisher.publishStateChangesIfNeeded();
  await Promise.resolve();
  const reference = { sessionId: "session", bindingId: "binding", routingVersion: 3 };
  publisher.publishLiveTerminal(reference, { ...reference, type: "turn.completed", turnId: "turn" });
  for (const frames of receivers) {
    assert.equal(frames.length, 1);
    assert.match(frames[0], /^event: session-terminal\n/);
    assert.match(frames[0], /"turnId":"turn"/);
  }
  blocked.resolve({ revision: 2, baseRevision: 1, upserts: {} });
  await publishing;
});

test("shared terminal publication accepts all three Provider envelopes and rejects a stale binding", () => {
  const mappings = {
    "codex-app-server": binding => mapCodexProviderNotification({ binding, message: {
      method: "turn/completed", params: { threadId: binding.providerSessionId, turn: { id: "A", status: "completed" } }
    } }),
    "claude-sdk": binding => mapClaudeTurnSettled({ binding, event: { turnId: "A", status: "completed" } }),
    openclacky: binding => mapOpenClackyProviderChange({ binding, change: { event: { type: "task_finished", turn_id: "A" } } })
  };
  for (const [providerId, map] of Object.entries(mappings)) {
    const frames = [];
    const publisher = createStateSyncPublisher({});
    publisher.attachLiveState({ write: frame => frames.push(frame) });
    const binding = { providerId, providerSessionId: "native", sessionId: "session", bindingId: "binding", routingVersion: 2 };
    publisher.publishLiveTerminal(binding, map({ ...binding, routingVersion: 1 }));
    assert.deepEqual(frames, []);
    publisher.publishLiveTerminal(binding, map(binding));
    assert.equal(frames.length, 1, providerId);
    assert.match(frames[0], /"status":"completed"/);
  }
});
