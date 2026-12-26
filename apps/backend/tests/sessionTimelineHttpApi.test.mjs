import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as nextImmediate } from "node:timers/promises";
import { handleSessionTimelineHttpRequest } from "../src/application/sessionTimelineHttpApi.mjs";

function fixture() {
  const calls = [];
  let published = 0;
  const record = (name, value) => (...args) => { calls.push([name, ...args]); return value; };
  const dependencies = {
    store: {
      readClientMemorySourceSession: record("memory-source", "stored"),
      readClientTimelineRevisions: async () => {calls.push(["revisions"]); return [{sessionId:"stored", timelineRevision:7}];},
      getSession: record("session", {id:"stored"}),
      readClientTimelineEvents: async (id, options) => {
        calls.push(["events", id, options]);
        return {events: options.hasAfter ? [{sequence:6}] : [{sequence:5},{sequence:6}], lastEventSequence:6};
      },
      markSessionMessagesRead: record("read", { throughSequence: 6 })
    },
    sessionApplicationService: { referenceFor: async (id) => {
      calls.push(["reference", id]);
      return { sessionId: "stored", logicalSessionId: "logical" };
    } },
    getStoredSessionSnapshot: async () => ({ id: "stored", timelineRevision: 7 }),
    getTimelineReadPool: () => ({ readMessageMemoryMarkers: record("markers", { markers: [], missingItemIds: ["x"] }), readTimelineChanges: record("changes", Promise.resolve({ snapshotRequired: false })) }),
    readSessionUsage: async () => ({ tokens: 5 }),
    readSessionHistory: record("history", Promise.resolve({ items: [] })),
    readSessionTimelineWindow: record("window", Promise.resolve({ items: [] })),
    publishStateChangesIfNeeded: () => { published += 1; },
    readJson: async (request) => request.body,
    sendJson: (response, status, body) => response.resolve({ status, body }),
    unifiedErrorStatus: (error) => error.statusCode ?? 400
  };
  function dispatch(path, method = "GET", body = {}) {
    let resolve;
    const result = new Promise((done) => { resolve = done; });
    const handled = handleSessionTimelineHttpRequest({ ...dependencies,
      request: { method, body }, response: { resolve }, url: new URL(path, "http://localhost") });
    return { handled, result };
  }
  return { calls, dependencies, dispatch, published: () => published };
}

test("an old window cannot keep reading or acknowledging a frozen Session", async () => {
  const { dependencies, dispatch, calls } = fixture();
  dependencies.sessionApplicationService.referenceFor = async () => ({
    sessionId:"stored", metadata:{session:{deleting:true}}
  });
  dependencies.store.getSession = () => ({ id:"stored", deleting:true });
  for (const route of ["timeline/changes", "quick-messages", "events", "usage", "read-receipt"]) {
    const {result} = dispatch("/sessions/stored/" + route, route === "read-receipt" ? "POST" : "GET");
    assert.equal((await result).status, 404);
  }
  assert.deepEqual(calls, []);
});

test("timeline revisions and snapshots retain response envelopes", async () => {
  const f = fixture();
  assert.deepEqual(await f.dispatch("/session-timelines/revisions").result,
    { status: 200, body: { sessions: [{ sessionId: "stored", timelineRevision: 7 }] } });
  assert.deepEqual(f.calls, [["revisions"]]);
  assert.deepEqual(await f.dispatch("/sessions/public/stored-snapshot").result,
    { status: 200, body: { timelineRevision: 7, session: { id: "stored", timelineRevision: 7 } } });
});

test("incremental timeline reads resolve stable identity and retain snapshot-required status", async () => {
  const f = fixture();
  assert.equal((await f.dispatch("/sessions/public%2Fid/timeline/changes?after=12&limit=25").result).status, 200);
  assert.deepEqual(f.calls, [["reference", "public/id"], ["changes", { sessionId: "stored", after: 12, limit: 25 }]]);
  f.dependencies.getTimelineReadPool = () => ({ readTimelineChanges: async () => ({ snapshotRequired: true }) });
  assert.equal((await f.dispatch("/sessions/public/timeline/changes").result).status, 410);
});

test("events preserve historical and incremental cursor selection", async () => {
  const f = fixture();
  const page = await f.dispatch("/sessions/public/events?limit=2").result;
  assert.equal(page.body.sessionId, "logical");
  assert.equal(page.body.legacySessionId, "stored");
  assert.equal(page.body.beforeSequence, 5);
  assert.equal(page.body.hasMoreHistory, true);
  assert.deepEqual(f.calls[1], ["events", "stored", { hasAfter:false, after:0, beforeSequence: null, limit: 2 }]);
  assert.equal((await f.dispatch("/sessions/public/events?after=5&limit=2").result).body.hasMoreHistory, false);
  assert.deepEqual(f.calls[3], ["events", "stored", { hasAfter:true, after:5, beforeSequence: null, limit: 2 }]);
  await f.dispatch("/sessions/public/events?after=5&beforeSequence=8&limit=2").result;
  assert.deepEqual(f.calls[5], ["events", "stored", { hasAfter:true, after:5, beforeSequence: "8", limit: 2 }]);
});

test("history and anchor windows retain bounded page sizes and defaults", async () => {
  const f = fixture();
  await f.dispatch("/sessions/public%2Fid/history?before=cursor&limit=99999").result;
  assert.deepEqual(f.calls[0], ["history", "public/id", "cursor", 200]);
  await f.dispatch("/sessions/public/timeline/window?anchorKind=turn&anchor=turn-id&before=2.8&after=9999&limit=invalid").result;
  assert.deepEqual(f.calls[1], ["window", "public", { anchorKind: "turn", anchorId: "turn-id", before: 2, after: 200, limit: 200 }]);
  await f.dispatch("/sessions/public/timeline/window").result;
  assert.deepEqual(f.calls[2], ["window", "public", { anchorKind: "item", anchorId: null, before: 40, after: 40, limit: 48 }]);
});

test("read receipts commit before deferred state publishing and failures do not publish", async () => {
  const f = fixture();
  const result = await f.dispatch("/sessions/public/read-receipt", "POST", { throughSequence: 6 }).result;
  assert.deepEqual(f.calls[1], ["read", "stored", 6, true]);
  assert.deepEqual(result, { status: 200, body: { sessionId: "logical", legacySessionId: "stored", throughSequence: 6 } });
  assert.equal(f.published(), 0);
  await nextImmediate();
  assert.equal(f.published(), 1);
  f.dependencies.store.markSessionMessagesRead = () => { throw Object.assign(new Error("conflict"), { code: "CONFLICT", statusCode: 409 }); };
  assert.equal((await f.dispatch("/sessions/public/read-receipt", "POST").result).status, 409);
  await nextImmediate();
  assert.equal(f.published(), 1);
});

test("usage failures and unmatched methods preserve existing contracts", async () => {
  const f = fixture();
  assert.deepEqual(await f.dispatch("/sessions/public/usage").result, { status: 200, body: { tokens: 5 } });
  f.dependencies.readSessionUsage = async (_sessionId, _session, options) => ({ fresh: options.requireFreshAccount });
  assert.deepEqual(await f.dispatch("/sessions/public/usage?freshAccount=1").result,
    { status: 200, body: { fresh: true } });
  f.dependencies.readSessionUsage = async () => { throw new Error("unavailable"); };
  assert.equal((await f.dispatch("/sessions/public/usage").result).status, 503);
  f.dependencies.store.getSession = () => null;
  assert.equal((await f.dispatch("/sessions/public/usage").result).status, 404);
  assert.equal(f.dispatch("/sessions/public/history", "POST").handled, false);
  assert.equal(f.dispatch("/sessions/public/user-message-navigation").handled, false);
  assert.equal(f.dispatch("/other").handled, false);
});


test("draft usage reads only the exact stored provider/model and never invents context", async () => {
  const f = fixture();
  const reads = [];
  f.dependencies.sessionApplicationService.draftAccountUsageScope = () => "active";
  f.dependencies.store.getProviderModelUsage = (provider, model) => {
    reads.push([provider, model]);
    return provider === "fixture" && model === "model-a"
      ? { account: { provider, model, accountScope: "active", available: true, rateLimits: { primary: { usedPercent: 35 } } } } : null;
  };
  const first = await f.dispatch("/provider-model-usage?provider=fixture&model=model-a").result;
  assert.equal(first.body.account.rateLimits.primary.usedPercent, 35);
  assert.equal(first.body.context, null);
  const switched = await f.dispatch("/provider-model-usage?provider=other&model=model-b").result;
  assert.deepEqual(switched.body, { account: { available: null, provider: "other", model: "model-b" }, context: null, accountFresh: false });
  assert.deepEqual(reads, [["fixture", "model-a"], ["other", "model-b"]]);
  assert.equal((await f.dispatch("/provider-model-usage").result).status, 400);
});

test("draft quota requires a matching current account even when provider and model stay the same", async () => {
  const f = fixture();
  let scope = "old";
  f.dependencies.sessionApplicationService.draftAccountUsageScope = () => "active";
  f.dependencies.store.getProviderModelUsage = () => ({ account: { accountScope: scope, available: true } });
  for (scope of ["old", null, undefined]) {
    const result = await f.dispatch("/provider-model-usage?provider=fixture&model=m").result;
    assert.deepEqual(result.body.account, { available: null, provider: "fixture", model: "m" });
  }
});

test("message memory markers use a single bounded worker read for the displayed page", async () => {
  const { calls, dispatch } = fixture();
  const { result } = dispatch("/sessions/stored/message-memory-markers", "POST", { itemIds: ["x","y"] });
  assert.deepEqual(await result, { status: 200, body: { markers: [], missingItemIds: ["x"] } });
  assert.deepEqual(calls.filter(call => call[0] === "markers"), [["markers", { sessionId: "stored", itemIds: ["x","y"] }]]);
  assert.equal((await dispatch("/sessions/stored/message-memory-markers", "POST", { itemIds: Array(101).fill("x") }).result).status, 400);
});
