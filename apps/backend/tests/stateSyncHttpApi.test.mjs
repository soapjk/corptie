import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { handleStateSyncHttpRequest } from "../src/application/stateSyncHttpApi.mjs";
import { createStateSyncPublisher } from "../src/application/stateSyncPublisher.mjs";

function fixture() {
  const timers = [];
  const cleared = [];
  const dependencies = {
    store: {
      readClientStateDiagnostics: async () => ({revision:10,oldestRevision:4,consistencyIssues:[]}),
      readClientDatabaseQueryMetrics: (input) => input
    },
    eventLog: { replayAfter: () => ({ gap: false, entries: [{ id: 4, type: "updated" }], oldestId: 4, latestId: 4 }) },
    sseClients: new Set(), stateSyncClients: new Map(),
    stateSyncService: {
      snapshot: () => ({ revision: 10 }),
      changesAfter: () => ({ baseRevision: 8, revision: 10, snapshotRequired: false }),
      diagnostics: () => ({ ready: true })
    },
    sessionStateDiagnostics: { get: (id) => ({ id }), list: () => [{ id: "all" }] },
    writeStateSyncFrame: (response, name, data) => response.frames.push({ name, data }),
    sendJson: (response, status, body) => { response.status = status; response.body = body; },
    scheduleHeartbeat: (callback, delay) => {
      const timer = { callback, delay, unreferenced: false, unref() { this.unreferenced = true; } };
      timers.push(timer);
      return timer;
    },
    cancelHeartbeat: (timer) => cleared.push(timer)
  };
  async function dispatch(path, method = "GET") {
    const request = Object.assign(new EventEmitter(), { method });
    const response = {
      chunks: [], frames: [],
      writeHead(status, headers) { this.status = status; this.headers = headers; },
      write(data) { this.chunks.push(data); },
      flushHeaders() { this.flushed = true; }
    };
    const handled = handleStateSyncHttpRequest({ ...dependencies, request, response, url: new URL(path, "http://localhost") });
    await new Promise(resolve => setImmediate(resolve));
    return { handled, request, response };
  }
  return { dependencies, timers, cleared, dispatch };
}

test("event replay gaps send a repair instruction without a partial tail", async () => {
  const f = fixture();
  f.dependencies.eventLog.replayAfter = () => ({ gap: true, oldestId: 4, latestId: 8, entries: [{ id: 8, type: "must-not-replay" }] });
  const { response, request } = (await f.dispatch("/events?cursor=1"));
  assert.equal(response.status, 200);
  assert.equal(response.chunks.length, 1);
  assert.match(response.chunks[0], /event: EventReplayRequired/);
  assert.match(response.chunks[0], /"latestCursor":8/);
  assert.ok(!response.chunks[0].includes("must-not-replay"));
  assert.equal(f.dependencies.sseClients.has(response), true);
  request.emit("close");
  assert.equal(f.dependencies.sseClients.size, 0);
  assert.deepEqual(f.cleared, f.timers);
});

test("event replay and heartbeats preserve framing and release resources on close", async () => {
  const f = fixture();
  const { request, response } = (await f.dispatch("/events?cursor=3"));
  assert.equal(response.chunks[0], 'id: 4\nevent: updated\ndata: {"id":4,"type":"updated"}\n\n');
  assert.equal(f.timers[0].delay, 15000);
  assert.equal(f.timers[0].unreferenced, true);
  f.timers[0].callback();
  assert.equal(response.chunks.at(-1), ": keepalive\n\n");
  request.emit("close");
  assert.equal(f.dependencies.sseClients.size, 0);
  assert.deepEqual(f.cleared, f.timers);
});

test("state event delivery tracks the revision actually sent and closes cleanly", async () => {
  for (const snapshotRequired of [false, true]) {
    const f = fixture();
    f.dependencies.stateSyncService.changesAfter = () => ({ baseRevision: 8, revision: 9, snapshotRequired });
    const { request, response } = (await f.dispatch("/state/events?after=8"));
    assert.equal(response.flushed, true);
    assert.equal(response.frames[0].name, snapshotRequired ? "state-snapshot" : "state-change-set");
    assert.equal(f.dependencies.stateSyncClients.get(response), snapshotRequired ? 10 : 9);
    request.emit("close");
    assert.equal(f.dependencies.stateSyncClients.size, 0);
    assert.deepEqual(f.cleared, f.timers);
  }
});

test("a failed catch-up keeps the live stream connected and reports synchronization pending", async () => {
  const f = fixture();
  f.dependencies.stateSyncService.changesAfter = () => ({ snapshotRequired: true });
  f.dependencies.stateSyncService.snapshot = () => { throw new Error("not ready"); };
  const { request, response } = await f.dispatch("/state/events");
  assert.equal(response.status, 200);
  assert.match(response.chunks.join(""), /event: state-sync-pending/);
  assert.equal(f.dependencies.stateSyncClients.size, 0);
  request.emit("close");
});

test("snapshot reads return their own result without starting the event stream", async () => {
  const f = fixture();
  let streams = 0;
  f.dependencies.onStreamReady = () => { streams++; };
  f.dependencies.stateSyncService.snapshot = () => { throw new Error("not ready"); };
  const failed = await f.dispatch("/state/snapshot");
  assert.equal(failed.response.status, 503);
  assert.equal(failed.response.body.code, "STATE_SNAPSHOT_FAILED");
  f.dependencies.stateSyncService.snapshot = async () => ({ revision: 11 });
  const ok = await f.dispatch("/state/snapshot");
  assert.equal(ok.response.status, 200);
  assert.deepEqual(ok.response.body, { revision: 11 });
  assert.equal(streams, 0);
  assert.equal(f.timers.length, 0);
});

test("diagnostics remain opt-in and snapshot-required changes retain HTTP 410", async () => {
  const f = fixture();
  assert.equal((await f.dispatch("/state/snapshot")).response.body.revision, 10);
  assert.equal((await f.dispatch("/state/diagnostics")).response.body.terminalTimelines, undefined);
  const selected = (await f.dispatch("/state/diagnostics?sessionId=session")).response.body;
  assert.equal(selected.replayDepth, 7);
  assert.equal(selected.healthy, true);
  assert.deepEqual(selected.terminalTimelines, [{ id: "session" }]);
  assert.deepEqual((await f.dispatch("/state/diagnostics?includeTimelines=1")).response.body.terminalTimelines, [{ id: "all" }]);
  f.dependencies.stateSyncService.changesAfter = () => ({ snapshotRequired: true });
  assert.equal((await f.dispatch("/state/changes")).response.status, 410);
  assert.deepEqual((await f.dispatch("/diagnostics/sqlite-queries?limit=20")).response.body, { limit: "20" });
  assert.equal((await f.dispatch("/state/events", "POST")).handled, false);
  assert.equal((await f.dispatch("/other")).handled, false);
});

for (const blockedPhase of ["changes", "snapshot"]) {
  test(`two streams receive and replay terminal frames while ${blockedPhase} is blocked`, async () => {
    const f = fixture();
    const gate = Promise.withResolvers();
    const changes = { baseRevision: 8, revision: 9, snapshotRequired: blockedPhase === "snapshot" };
    f.dependencies.stateSyncService.changesAfter = () => blockedPhase === "changes" ? gate.promise : changes;
    f.dependencies.stateSyncService.snapshot = () => gate.promise;
    const publisher = createStateSyncPublisher({ invalidateDevices() {} });
    f.dependencies.attachLiveState = publisher.attachLiveState;
    const a = await f.dispatch("/state/events?after=8");
    const b = await f.dispatch("/state/events?after=8");
    const route = { sessionId: "session", bindingId: "binding", routingVersion: 2 };
    publisher.publishLiveTerminal(route, { ...route, type: "turn.completed", turnId: "turn" });
    for (const { response } of [a, b]) {
      assert.equal(response.frames.length, 0);
      assert.match(response.chunks.join(""), /event: session-terminal\ndata: .*"status":"completed"/);
    }
    a.request.emit("close");
    const reconnected = await f.dispatch("/state/events?after=8");
    assert.match(reconnected.response.chunks.join(""), /event: session-terminal/);
    gate.resolve(blockedPhase === "changes" ? changes : { revision: 9 });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reconnected.response.frames[0].data.revision, 9);
    b.request.emit("close");
    reconnected.request.emit("close");
  });
}
