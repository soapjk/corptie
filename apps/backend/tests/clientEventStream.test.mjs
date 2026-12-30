import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { ClientEventStream, parseRealtimeResumeQuery } from "../src/application/clientEventStream.mjs";

class Response extends EventEmitter {
  frames = []; destroyed = false; writableLength = 0; writable = true;
  writeHead(status, headers) { this.status = status; this.headers = headers; }
  write(frame) { this.frames.push(frame); return this.writable; }
  destroy() { if (!this.destroyed) { this.destroyed = true; this.emit("close"); } }
}
const identity = { deviceId: "one" };
const data = frame => JSON.parse(frame.split("data: ")[1]);

test("automation recovery is opt-in, cursor ordered and finishes before live batches", async () => {
  const reads = [];
  const hub = new ClientEventStream({ automationNotifications: async (_identity, cursor) => {
    reads.push(cursor);
    return { schemaVersion: 1, cursor: cursor === "initial" ? "page2" : "head", reset: false,
      hasMore: cursor === "initial", events: [] };
  } });
  const old = new Response(), current = new Response();
  try {
    hub.attachV2(old, () => identity);
    hub.attachV2(current, () => ({ deviceId: "two" }), { automationNotifications: true, automationCursor: "initial" });
    await [...hub.clients].find(client => client.deviceId === "two").tail;
    assert.deepEqual(reads, ["initial", "page2"]);
    assert.equal(old.frames.some(f => f.includes("event: automation-notifications")), false);
    assert.equal(current.frames.filter(f => f.includes("event: automation-notifications")).every(f => data(f).recovery), true);
    hub.publishControl();
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(data(current.frames.filter(f => f.includes("event: automation-notifications")).at(-1)).recovery, false);
    assert.throws(() => parseRealtimeResumeQuery(new URLSearchParams({ automationNotifications: "yes" })), { code: "INVALID_QUERY" });
    assert.throws(() => parseRealtimeResumeQuery(new URLSearchParams({ automationCursor: "x".repeat(513) })), { code: "INVALID_QUERY" });
  } finally { hub.close(); }
});

test("quick-message invalidations are identifier-only and opt-in, including on-demand streams", async () => {
  const hub = new ClientEventStream();
  const oldClient = new Response(), newClient = new Response();
  try {
    hub.attachV2(oldClient, () => identity);
    hub.attachV2(newClient, () => ({ deviceId: "two" }), {
      backgroundTimelineLimit: 0, quickMessageNotifications: true
    });
    await new Promise(resolve => setImmediate(resolve));
    const change = { schemaVersion: 1, sessionId: "s", workerSessionId: "t" };
    hub.publishQuickMessages(change);
    assert.equal(oldClient.frames.filter(f => f.includes("event: quick-messages-changed")).length, 0);
    const frames = newClient.frames.filter(f => f.includes("event: quick-messages-changed"));
    assert.equal(frames.length, 1);
    assert.deepEqual(data(frames[0]), change);
    assert.equal(parseRealtimeResumeQuery(new URLSearchParams({ quickMessageNotifications: "true" })).quickMessageNotifications, true);
    assert.throws(() => parseRealtimeResumeQuery(new URLSearchParams({ quickMessageNotifications: "1" })), { code: "INVALID_QUERY" });
  } finally { hub.close(); }
});

test("realtime resume queries bound untrusted cursor count, IDs and revisions", () => {
  assert.deepEqual(parseRealtimeResumeQuery(new URLSearchParams()), { timelineRevisions: {}, backgroundTimelineLimit: null, timelineCoalescing: false });
  assert.deepEqual(parseRealtimeResumeQuery(new URLSearchParams({ timelineRevisions: '{"one":4}', backgroundTimelineLimit: "2" })),
    { timelineRevisions: { one: 4 }, backgroundTimelineLimit: 2, timelineCoalescing: false });
  assert.equal(parseRealtimeResumeQuery(new URLSearchParams({ timelineCoalescing: "true" })).timelineCoalescing, true);
  assert.throws(() => parseRealtimeResumeQuery(new URLSearchParams({ timelineCoalescing: "1" })), { code: "INVALID_QUERY" });
  for (const value of ["[]", "null", '{"one":-1}', '{"one":"4"}', "{", JSON.stringify(Object.fromEntries(Array.from({length:49}, (_, i) => [String(i), 1])))]) {
    assert.throws(() => parseRealtimeResumeQuery(new URLSearchParams({ timelineRevisions: value })), { code: "INVALID_QUERY" });
  }
  for (const value of ["-1", "49", "1.5", "NaN"]) {
    assert.throws(() => parseRealtimeResumeQuery(new URLSearchParams({ backgroundTimelineLimit: value })), { code: "INVALID_QUERY" });
  }
});

test("reconnect resumes cached timelines and prioritizes selection with bounded new windows", async () => {
  const reads = [];
  const hub = new ClientEventStream({
    stateSnapshot: async () => ({ revision: 1, sessions: ["new", "selected", "cached", "other"].map(id => ({id})) }),
    timeline: async (_identity, id, after) => {
      reads.push([id, after]);
      return { kind: after ? "delta" : "snapshot", sessionId: id, revision: after + 1, hasMore: false };
    }
  });
  try {
    hub.attachV2(new Response(), () => identity, { sessionId: "selected", timelineRevision: 7,
      timelineRevisions: { cached: 9, removed: 12 }, backgroundTimelineLimit: 1 });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(reads, [["selected", 7], ["cached", 9], ["new", 0]]);
  } finally { hub.close(); }
});

test("on-demand legacy streams keep their declared selection", async () => {
  const reads = [];
  const hub = new ClientEventStream({
    stateSnapshot: async () => ({ revision: 1, sessions: ["selected", "other"].map(id => ({ id })) }),
    timeline: async (_identity, id, after, options) => {
      reads.push([id, after, options.coalesce]);
      return { kind: after ? "delta" : "snapshot", sessionId: id, revision: after + 1 };
    }
  });
  const response = new Response();
  try {
    hub.attachV2(response, () => identity, { sessionId: "selected", backgroundTimelineLimit: 0, timelineCoalescing: true });
    await new Promise(resolve => setImmediate(resolve));
    hub.publishTimeline("other");
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(reads, [["selected", 0, true]]);
    hub.publishTimeline("absent-from-inventory");
    assert.deepEqual(response.frames.filter(frame => frame.includes("event: timeline-changed")).map(data), ["other"]);
    hub.publishTimeline("selected");
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(reads.at(-1), ["selected", 1, true]);
    assert.equal(hub.clients.size, 1);
    assert.equal(response.destroyed, false);
  } finally { hub.close(); }
});

test("receipt publication bypasses an in-flight history read", async () => {
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  const hub = new ClientEventStream({ timeline: async () => { await blocked; return null; } });
  const response = new Response();
  try {
    hub.attachV2(response, () => identity, { sessionId: "selected" });
    await new Promise(resolve => setImmediate(resolve));
    hub.publishReceipt(identity.deviceId, { requestId: "message", status: "accepted" });
    assert.equal(data(response.frames.at(-1)).requestId, "message");
    assert.match(response.frames.at(-1), /event: command-receipt/);
  } finally { release(); hub.close(); }
});

test("a selected Session disappearing does not close the global stream", async () => {
  const hub = new ClientEventStream({
    stateSnapshot: async () => ({ revision: 1, sessions: [{ id: "other" }] }),
    timeline: async (_identity, id) => {
      if (id === "deleted") throw Object.assign(new Error("unavailable"), { code: "SESSION_NOT_AVAILABLE", status: 404 });
      return { kind: "snapshot", sessionId: id, revision: 1 };
    }
  });
  const response = new Response();
  try {
    hub.attachV2(response, () => identity, { sessionId: "deleted", backgroundTimelineLimit: 1 });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(response.destroyed, false);
    assert.equal(data(response.frames.at(-1)).sessionId, "other");
  } finally { hub.close(); }
});

test("first connect and reconnect always reset; bursts are coalesced with bounded IDs", () => {
  const hub = new ClientEventStream(), response = new Response();
  try {
    hub.attach(response, () => identity);
    assert.match(response.frames[0], /event: reset/);
    for (let i = 0; i < 10000; i++) hub.invalidate({ inventory: true, sessionId: `session:${i}` });
    assert.equal(response.frames.length, 1);
    assert.ok(hub.sessions.size <= 128);
    hub.flush();
    assert.equal(response.frames.length, 2);
    assert.equal(data(response.frames[1]).allSessions, true);
    response.destroy();
    const next = new Response(); hub.attach(next, () => identity);
    assert.match(next.frames[0], /event: reset/);
  } finally { hub.close(); }
  assert.equal(hub.clients.size, 0);
});

test("approved clients receive the full stream while expired authentication and slow clients fail closed", () => {
  const hub = new ClientEventStream();
  try {
    const readonly = new Response(); hub.attach(readonly, () => identity);
    hub.invalidate({ inventory: true, sessionId: "secret-session" }); hub.flush();
    assert.deepEqual(data(readonly.frames.at(-1)).sessions, ["secret-session"]);
    const slow = new Response(); hub.attach(slow, () => identity); slow.writable = false;
    hub.invalidate({ inventory: true }); hub.flush();
    assert.equal(slow.destroyed, true);
    let expired = false;
    const authenticated = new Response(); hub.attach(authenticated, () => { if (expired) throw Error(); return { ...identity, deviceId: "two" }; });
    expired = true; hub.flush(); assert.equal(authenticated.destroyed, true);
  } finally { hub.close(); }
});

test("one device can open many event streams with no work when idle", () => {
  const hub = new ClientEventStream();
  hub.invalidate({ inventory: true }); assert.equal(hub.timer, undefined);
  try {
    for (let i = 0; i < 24; i++) hub.attach(new Response(), () => identity);
    assert.equal(hub.clients.size, 24);
  } finally { hub.close(); }
});

test("control and timeline invalidations are delivered consistently to every approved client", () => {
  const hub = new ClientEventStream();
  try {
    const control = new Response();
    hub.attach(control, () => ({ deviceId: "control" }));
    const basic = new Response();
    hub.attach(basic, () => identity);
    assert.equal(data(control.frames[0]).control, true);
    assert.equal(data(control.frames[0]).inventory, true);
    hub.invalidate({ control: true, sessionId: "private-session", inventory: true }); hub.flush();
    assert.equal(data(control.frames.at(-1)).control, true);
    assert.deepEqual(data(control.frames.at(-1)).sessions, ["private-session"]);
    assert.equal(data(basic.frames.at(-1)).control, true);
  } finally { hub.close(); }
});

test("sessionIds batch parameter records all session aliases for device notification", () => {
  const hub = new ClientEventStream();
  try {
    const response = new Response();
    hub.attach(response, () => identity);
    hub.invalidate({ sessionIds: ["codex:123", "logical:456", "123"] });
    hub.flush();
    assert.equal(response.frames.length, 2);
    const payload = data(response.frames[1]);
    assert.deepEqual(payload.sessions.sort(), ["123", "codex:123", "logical:456"].sort());
  } finally { hub.close(); }
});

test("v2 pushes authoritative payloads and receipts without legacy invalidations", async () => {
  let stateRevision = 7, timelineRevision = 3;
  const hub = new ClientEventStream({
    stateSnapshot: async (_identity, after) => ({ schemaVersion: 2, revision: stateRevision, after, projects: [], workerSessions: [], sessions: [] }),
    controlSnapshot: async () => ({ schemaVersion: 2, automations: [], repositories: [], agents: [], skills: [] }),
    timeline: async (_identity, sessionId, after) => ({ schemaVersion: 2, kind: after === 0 ? "snapshot" : "delta",
      sessionId, revision: timelineRevision, baseRevision: after, currentRevision: timelineRevision,
      snapshotRequired: false, hasMore: false, changes: [] })
  });
  const response = new Response();
  try {
    hub.attachV2(response, () => identity,
      { sessionId: "session:one", stateRevision: 6, timelineRevision: 2 });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(response.frames.map(frame => frame.match(/event: ([^\n]+)/)?.[1]),
      ["stream-ready", "state-snapshot", "timeline-delta", "control-snapshot"]);
    assert.equal(data(response.frames[1]).after, 0);
    assert.deepEqual(data(response.frames[1]).workerSessions, []);
    assert.equal(Object.hasOwn(data(response.frames[1]), "tasks"), false);

    hub.invalidate({ inventory: true, control: true, sessionId: "session:one" });
    hub.flush();
    assert.equal(response.frames.length, 4);

    stateRevision = 8; timelineRevision = 4;
    hub.publishState();
    hub.publishControl();
    hub.publishTimeline(["session:one"]);
    hub.publishReceipt("one", { schemaVersion: 1, requestId: "request:one", status: "completed" });
    await new Promise(resolve => setTimeout(resolve, 40));
    await new Promise(resolve => setImmediate(resolve));
    const events = response.frames.map(frame => frame.match(/event: ([^\n]+)/)?.[1]);
    assert.ok(events.includes("timeline-delta"));
    assert.ok(events.includes("state-snapshot"));
    assert.ok(events.includes("control-snapshot"));
    assert.ok(events.includes("command-receipt"));
    assert.equal(data(response.frames.filter(frame => frame.includes("event: timeline-delta")).at(-1)).baseRevision, 3);
  } finally { hub.close(); }
});

test("v2 pushes changed background timelines and advances revisions per session", async () => {
  const revisions = new Map([["session:selected", 2], ["session:background", 5]]);
  const hub = new ClientEventStream({
    timeline: async (_identity, sessionId, after) => ({
      schemaVersion: 2,
      kind: after === 0 ? "snapshot" : "delta",
      sessionId,
      revision: revisions.get(sessionId),
      baseRevision: after,
      currentRevision: revisions.get(sessionId),
      snapshotRequired: false,
      hasMore: false,
      changes: []
    })
  });
  const response = new Response();
  try {
    hub.attachV2(response, () => identity,
      { sessionId: "session:selected", timelineRevision: 1 });
    await new Promise(resolve => setImmediate(resolve));

    hub.publishTimeline("session:background");
    await new Promise(resolve => setImmediate(resolve));
    const first = response.frames.find(frame => frame.includes("event: timeline-snapshot")
      && data(frame).sessionId === "session:background");
    assert.ok(first, "first background update is an authoritative snapshot");

    revisions.set("session:background", 6);
    hub.publishTimeline("session:background");
    await new Promise(resolve => setImmediate(resolve));
    const backgroundDeltas = response.frames.filter(frame => frame.includes("event: timeline-delta")
      && data(frame).sessionId === "session:background");
    assert.equal(backgroundDeltas.length, 1);
    assert.equal(data(backgroundDeltas[0]).baseRevision, 5);
  } finally { hub.close(); }
});

test("v2 connect and reconnect proactively warm the active resident Timeline set", async () => {
  const timelineReads = [];
  const sessions = ["session:selected", "session:recent-a", "session:recent-b"];
  const hub = new ClientEventStream({
    stateSnapshot: async () => ({ schemaVersion: 2, revision: 4, projects: [], workerSessions: [],
      sessions: sessions.map(id => ({ id })) }),
    timeline: async (_identity, sessionId, after) => {
      timelineReads.push({ sessionId, after });
      return { schemaVersion: 2, kind: "snapshot", sessionId, revision: 9,
        messages: { schemaVersion: 1, sessionId, items: [], hasEarlier: false, nextBefore: null, revision: 9 },
        capabilities: { schemaVersion: 1, sessionId, readMessages: true,
          send: { available: false }, stop: { available: false } }, usage: null, composer: null };
    }
  });
  try {
    for (let connection = 0; connection < 2; connection += 1) {
      const response = new Response();
      hub.attachV2(response, () => identity, { sessionId: "session:selected", timelineRevision: 9 });
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(response.frames.filter(frame => frame.includes("event: timeline-snapshot"))
        .map(frame => data(frame).sessionId), sessions);
      response.destroy();
    }
    assert.deepEqual(timelineReads.map(read => read.sessionId), [...sessions, ...sessions]);
    assert.ok(timelineReads.every(read => read.after === (read.sessionId === "session:selected" ? 9 : 0)),
      "reconnect supplies the selected cursor and snapshots uncached background Sessions");
  } finally { hub.close(); }
});

test("v2 bounds background bootstrap residency while preserving newest inventory order", async () => {
  const timelineReads = [];
  const sessions = Array.from({ length: 8 }, (_, index) => `session:${index}`);
  const hub = new ClientEventStream({
    backgroundTimelineLimit: 3,
    backgroundTimelineBatchSize: 3,
    stateSnapshot: async () => ({ schemaVersion: 2, revision: 1, projects: [], workerSessions: [],
      sessions: sessions.map(id => ({ id })) }),
    timeline: async (_identity, sessionId, _after, options) => {
      timelineReads.push({ sessionId, includeDetail: options.includeDetail });
      return { schemaVersion: 2, kind: "snapshot", sessionId, revision: 1,
        messages: { schemaVersion: 1, sessionId, items: [], hasEarlier: false, nextBefore: null, revision: 1 },
        capabilities: { schemaVersion: 1, sessionId, readMessages: true,
          send: { available: false }, stop: { available: false } }, usage: null, composer: null };
    }
  });
  try {
    hub.attachV2(new Response(), () => identity);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(timelineReads, sessions.slice(0, 3).map(sessionId => ({
      sessionId, includeDetail: false
    })));
  } finally { hub.close(); }
});

test("background histories are paced batches; live traffic and control do not wait for all history", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const reads = [];
  const response = new Response();
  const hub = new ClientEventStream({
    backgroundTimelineLimit: 5,
    backgroundTimelineBatchDelayMs: 1000,
    stateSnapshot: async () => ({ revision: 1, sessions: ["selected", "a", "b", "c", "d", "e"].map(id => ({ id })) }),
    controlSnapshot: async () => ({ revision: 1 }),
    timeline: async (_identity, id, after) => {
      reads.push([id, after]);
      return { kind: after ? "delta" : "snapshot", sessionId: id, revision: after + 1 };
    }
  });
  try {
    hub.attachV2(response, () => identity, { sessionId: "selected" });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(reads, [["selected", 0], ["a", 0], ["b", 0]]);
    assert.ok(response.frames.findIndex(frame => frame.includes("event: control-snapshot"))
      < response.frames.findIndex(frame => frame.includes('"sessionId":"a"')));
    hub.publishReceipt(identity.deviceId, { requestId: "message", status: "accepted" });
    assert.match(response.frames.at(-1), /event: command-receipt/);
    hub.publishTimeline("selected");
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(reads.at(-1), ["selected", 1]);
    t.mock.timers.tick(999);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads.length, 4);
    t.mock.timers.tick(1);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(reads.slice(-2), [["c", 0], ["d", 0]]);
    response.destroy();
    t.mock.timers.tick(10000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads.some(([id]) => id === "e"), false, "disconnect cancels remaining history");
  } finally { hub.close(); }
});

test("large history batches wait according to serialized bytes and resume cached cursors", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const reads = [];
  const hub = new ClientEventStream({
    backgroundTimelineBatchSize: 1,
    backgroundTimelineBatchDelayMs: 10,
    backgroundTimelineBytesPerSecond: 1000,
    stateSnapshot: async () => ({ revision: 1, sessions: [{ id: "a" }, { id: "b" }] }),
    timeline: async (_identity, id, after) => {
      reads.push([id, after]);
      return { kind: "delta", sessionId: id, revision: after + 1, content: "x".repeat(5000) };
    }
  });
  try {
    hub.attachV2(new Response(), () => identity, { timelineRevisions: { a: 7, b: 9 }, backgroundTimelineLimit: 0 });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(reads, [["a", 7]]);
    t.mock.timers.tick(1000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads.length, 1);
    t.mock.timers.tick(10000);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(reads, [["a", 7], ["b", 9]]);
  } finally { hub.close(); }
});

test("v2 coalesces per-client timeline bursts and performs one follow-up for an in-flight change", async () => {
  let releaseFirst;
  const firstRead = new Promise(resolve => { releaseFirst = resolve; });
  let reads = 0;
  const hub = new ClientEventStream({
    timeline: async (_identity, sessionId, after) => {
      reads += 1;
      if (reads === 1) await firstRead;
      return { schemaVersion: 2, kind: after === 0 ? "snapshot" : "delta", sessionId,
        revision: reads, baseRevision: after, currentRevision: reads,
        snapshotRequired: false, hasMore: false, changes: [] };
    }
  });
  try {
    hub.attachV2(new Response(), () => identity);
    for (let index = 0; index < 100; index += 1) hub.publishTimeline("session:burst");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads, 1, "queued burst becomes one durable read");
    for (let index = 0; index < 100; index += 1) hub.publishTimeline("session:burst");
    releaseFirst();
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads, 2, "changes during the read become exactly one follow-up");
  } finally { hub.close(); }
});

test("v2 isolates concurrent clients so one slow connection cannot block another", async () => {
  const hub = new ClientEventStream({
    timeline: async (_identity, sessionId) => ({ schemaVersion: 2, kind: "snapshot",
      sessionId, revision: 1,
      messages: { schemaVersion: 1, sessionId, items: [], hasEarlier: false, nextBefore: null, revision: 1 },
      capabilities: { schemaVersion: 1, sessionId, readMessages: true,
        send: { available: false }, stop: { available: false } }, usage: null, composer: null })
  });
  const slow = new Response(), healthy = new Response();
  try {
    hub.attachV2(slow, () => ({ ...identity, deviceId: "slow" }));
    hub.attachV2(healthy, () => ({ ...identity, deviceId: "healthy" }));
    await new Promise(resolve => setImmediate(resolve));
    slow.writableLength = 2 * 1024 * 1024 + 1;

    hub.publishTimeline("session:shared");
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(slow.destroyed, true);
    assert.ok(healthy.frames.some(frame => frame.includes("event: timeline-snapshot")
      && data(frame).sessionId === "session:shared"));
    assert.equal(healthy.destroyed, false);
  } finally { hub.close(); }
});

test("v2 waits for socket drain instead of treating normal backpressure as failure", async () => {
  let reads = 0;
  const hub = new ClientEventStream({
    timeline: async (_identity, sessionId) => {
      reads += 1;
      return { schemaVersion: 2, kind: "snapshot", sessionId, revision: 1,
        messages: { schemaVersion: 1, sessionId, items: [], hasEarlier: false, nextBefore: null, revision: 1 },
        capabilities: { schemaVersion: 1, sessionId, readMessages: true,
          send: { available: false }, stop: { available: false } }, usage: null, composer: null };
    }
  });
  const response = new Response();
  try {
    hub.attachV2(response, () => identity);
    await new Promise(resolve => setImmediate(resolve));
    response.writable = false;
    response.writableNeedDrain = true;
    hub.publishTimeline(["session:first", "session:second"]);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads, 1);
    assert.equal(response.destroyed, false);

    response.writable = true;
    response.writableNeedDrain = false;
    response.emit("drain");
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads, 2);
    assert.equal(response.destroyed, false);
  } finally { hub.close(); }
});


test("verification pause notices use opt-in operation events with bounded recovery, never timeline messages",async()=>{
  const notice={id:'verification:one',sessionId:'logical:one',instructionId:'instruction:one',title:'Paused',body:'Limit reached',occurredAt:'2026-11-15T00:00:00Z'};
  const hub=new ClientEventStream({operationNotices:()=>[notice]});
  const old=new Response(),current=new Response();
  try{
    hub.attachV2(old,()=>identity);
    hub.attachV2(current,()=>({deviceId:'two'}),{operationNotifications:true});
    await Promise.all([...hub.clients].map(c=>c.tail));
    assert.equal(old.frames.some(f=>f.includes('event: operation-notice')),false);
    assert.deepEqual(data(current.frames.find(f=>f.includes('event: operation-notice'))),notice);
    assert.equal(current.frames.some(f=>f.includes('event: timeline')),false);
    hub.publishOperationNotice({...notice,id:'verification:two'});
    assert.equal(current.frames.filter(f=>f.includes('event: operation-notice')).length,2);
  }finally{hub.close();}
});


test("user decisions recover as opt-in notifications and never execute an approval", async () => {
  const notice = { id: "child-discard:one", sessionId: "session:main", title: "Confirm deletion", body: "Not merged", occurredAt: "2026-11-15T00:00:00Z" };
  const hub = new ClientEventStream({ userDecisionNotices: () => [notice] });
  const old = new Response(), current = new Response();
  try {
    hub.attachV2(old, () => identity);
    hub.attachV2(current, () => ({ deviceId: "two" }), { operationNotifications: true });
    await Promise.all([...hub.clients].map(c => c.tail));
    assert.equal(old.frames.some(f => f.includes("event: user-decision-notice")), false);
    assert.deepEqual(data(current.frames.find(f => f.includes("event: user-decision-notice"))), notice);
    hub.publishUserDecisionNotice({ ...notice, id: "child-discard:two" });
    assert.equal(current.frames.filter(f => f.includes("event: user-decision-notice")).length, 2);
  } finally { hub.close(); }
});

test("inventory refresh coalesces during drain and preserves same-revision changes per subscriber", async () => {
  let value = { revision: 1, sessions: [{ verificationPause: null }] };
  const reads = new Map();
  const hub = new ClientEventStream({ stateSnapshot: async ({ deviceId }) => {
    reads.set(deviceId, (reads.get(deviceId) ?? 0) + 1);
    return structuredClone(value);
  } });
  const slow = new Response(), fast = new Response();
  const publish = async () => {
    hub.publishState();
    await new Promise(resolve => setTimeout(resolve, 35));
  };
  const states = response => response.frames.filter(f => f.includes("event: state-snapshot")).map(data);
  try {
    hub.attachV2(slow, () => identity, { stateRevision: 1 });
    hub.attachV2(fast, () => ({ deviceId: "two" }));
    await Promise.all([...hub.clients].map(c => c.tail));
    for (let i = 0; i < 100; i++) hub.publishState();
    await publish();
    assert.deepEqual(states(slow), [value]);
    slow.writable = false;
    slow.writableNeedDrain = true;
    value = { ...value, sessions: [{ verificationPause: "paused" }] };
    await publish();
    assert.deepEqual(states(slow).at(-1), value);
    const atDrain = reads.get("one");
    for (const revision of [2, 3, 4]) {
      value = { ...value, revision };
      await publish();
    }
    assert.equal(reads.get("one"), atDrain);
    assert.deepEqual(states(fast).map(s => s.revision), [1, 1, 2, 3, 4]);
    slow.writable = true;
    slow.writableNeedDrain = false;
    slow.emit("drain");
    await Promise.all([...hub.clients].map(c => c.tail));
    assert.equal(reads.get("one"), atDrain + 1);
    assert.deepEqual(states(slow).map(s => s.revision), [1, 1, 4]);
  } finally { hub.close(); }
});

test("complete mobile inventory keeps the revision until all fragments have been sent", async () => {
  const options = parseRealtimeResumeQuery(new URLSearchParams("inventoryMode=complete&backgroundTimelineLimit=0"));
  assert.throws(() => parseRealtimeResumeQuery(new URLSearchParams("inventoryMode=paged")), { code: "INVALID_QUERY" });
  const response = new Response();
  const reads = [];
  const rows = { projects: [], workerSessions: [], sessions: [] };
  const title = "讨论🗨".repeat(900000);
  const hub = new ClientEventStream({ inventoryChanges: async after => {
    reads.push(after);
    return { reset: after === null, baseRevision: after, revision: after === null ? 10 : 11,
      upserts: after === null ? { ...rows, workerSessions: [{ id: "w" }], sessions: [{ id: "old", title }] } : rows,
      deletes: after === null ? rows : { ...rows, sessions: ["old"] } };
  } });
  try {
    hub.attachV2(response, () => identity, options);
    const [client] = hub.clients;
    await client.tail;
    const parts = response.frames.filter(frame => frame.includes("event: inventory-part")).map(data);
    assert.ok(parts.length > 8);
    let offset = 0;
    const bytes = parts.map(part => {
      const chunk = Buffer.from(part.bytes, "base64");
      assert.equal(part.offset, offset);
      offset += chunk.length;
      return chunk;
    });
    assert.equal(offset, parts[0].total);
    const result = JSON.parse(Buffer.concat(bytes));
    assert.equal(result.upserts.sessions[0].title, title);
    assert.deepEqual(result.upserts.workerSessions, [{ id: "w" }]);
    assert.equal(Object.hasOwn(result.upserts, "tasks"), false);
    assert.equal(client.stateRevision, 10);
    hub.publishState();
    await new Promise(resolve => setTimeout(resolve, 50));
    await client.tail;
    assert.deepEqual(reads, [null, 10]);
    assert.deepEqual(data(response.frames.at(-1)).deletes, { projects: [], workerSessions: [], sessions: ["old"] });
  } finally { hub.close(); }
});

test("trusted inventory publishes the full control surface on bootstrap and updates", async () => {
  const response = new Response();
  const calls = [];
  const hub = new ClientEventStream({
    inventoryChanges: async () => ({ reset: true, revision: 1,
      upserts: { projects: [], workerSessions: [], sessions: [] }, deletes: { projects: [], workerSessions: [], sessions: [] } }),
    controlPage: async kind => {
      calls.push(kind);
      return { kind, schemaVersion: 1, items: [], nextCursor: null };
    }
  });
  try {
    hub.attachV2(response, () => identity, {
      ...parseRealtimeResumeQuery(new URLSearchParams("inventoryMode=complete&backgroundTimelineLimit=0"))
    });
    const [client] = hub.clients;
    await client.tail;
    const bootstrap = ["agents", "skills", "repositories", "automations"];
    assert.deepEqual(calls, bootstrap);
    assert.equal(response.frames.filter(frame => frame.includes("event: control-page")).length, 4);
    hub.publishControl("agents");
    hub.publishControl("skills");
    await new Promise(resolve => setTimeout(resolve, 50));
    await client.tail;
    assert.deepEqual(calls, [...bootstrap, "agents", "skills"]);
  } finally { hub.close(); }
});
