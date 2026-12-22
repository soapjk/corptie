import assert from "node:assert/strict";
import test from "node:test";
import { createTimelineChangeDispatcher } from "../src/application/timelineChangeDispatcher.mjs";

function fixture(overrides = {}) {
  const calls = [];
  const dispatcher = createTimelineChangeDispatcher({
    readChangeScope: async () => ({sessionId: "session:stored", logicalSessionId: "logical:bound",
      requestedSessionId: "public", workerSessionId: "logical:bound"}),
    invalidateDevices: (value) => calls.push(["invalidate", value]),
    publishDeviceTimeline: (id) => calls.push(["publish", id]),
    scheduleTimelineChange: (value) => calls.push(["schedule", value]),
    ...overrides
  });
  return { calls, dispatcher };
}

test("legacy aliases include resolved product identities without duplicate entries", async () => {
  const f = fixture();
  const aliases = await f.dispatcher.resolveTimelineChangeSessionAliases("codex:original");
  for (const id of ["codex:original", "original", "session:original", "logical:original",
    "session:stored", "stored", "logical:bound", "bound", "public"]) {
    assert.ok(aliases.includes(id), id);
  }
  assert.equal(new Set(aliases).size, aliases.length);
});

test("route lookup failures retain best-effort lexical aliases", async () => {
  const f = fixture({ readChangeScope: () => { throw new Error("not ready"); } });
  assert.deepEqual(await f.dispatcher.resolveTimelineChangeSessionAliases("session:one"), [
    "session:one", "one", "codex:one", "logical:one"
  ]);
  assert.deepEqual(await f.dispatcher.resolveTimelineChangeSessionAliases(null), []);
});

test("canonical timeline publication occurs once regardless of legacy alias count", async () => {
  const f = fixture();
  const change = { sessionId: "codex:original", timelineRevision: 7 };
  await f.dispatcher.scheduleTimelineChangePublish(change);
  assert.deepEqual(f.calls.map(([kind]) => kind), ["publish", "schedule", "invalidate"]);
  assert.ok(f.calls[2][1].sessionIds.length > 1);
  assert.deepEqual(f.calls[0], ["publish", "codex:original"]);
  assert.deepEqual(f.calls[1], ["schedule", change]);
});

test("only quick-message contribution changes notify the exact Task scope", async () => {
  const changes = [];
  const f = fixture({ readChangeScope: () => ({workerSessionId:"logical:one"}),
    publishQuickMessages: change => changes.push(change) });
  await f.dispatcher.scheduleTimelineChangePublish({ sessionId: "s", revision: 1 });
  assert.equal(changes.length, 0);
  await f.dispatcher.scheduleTimelineChangePublish({ sessionId: "s", revision: 2, quickMessagesChanged: true });
  assert.deepEqual(changes, [{ schemaVersion: 1, sessionId: "s", workerSessionId: "logical:one" }]);
});

test("only common statistics changes or completed history construction invalidate other scopes", async () => {
  let revision = 0;
  const changes = [];
  const f = fixture({ readChangeScope: () => ({workerSessionId:"logical:one",commonRevision:revision}), publishQuickMessages: change => changes.push(change) });
  await f.dispatcher.scheduleTimelineChangePublish({ sessionId: "s", quickMessagesChanged: true });
  assert.equal(changes.at(-1).commonChanged, undefined);
  revision++;
  await f.dispatcher.scheduleTimelineChangePublish({ sessionId: "s", quickMessagesChanged: true });
  assert.equal(changes.at(-1).commonChanged, true);
  await f.dispatcher.scheduleTimelineChangePublish({ sessionId: "s", quickMessagesChanged: true });
  assert.equal(changes.at(-1).commonChanged, undefined);
  await f.dispatcher.scheduleTimelineChangePublish({ sessionId: "s", quickMessagesChanged: true, quickMessagesGlobalChanged: true });
  assert.equal(changes.at(-1).commonChanged, true);
});

test("a blocked database cannot delay canonical timeline delivery", async () => {
  let release;
  const database = new Promise(resolve => { release = resolve; });
  const f = fixture({readChangeScope: () => database});
  const change = {sessionId: "session:busy", revision: 3};
  const pending = f.dispatcher.scheduleTimelineChangePublish(change);
  assert.deepEqual(f.calls, [["publish", change.sessionId], ["schedule", change]]);
  release({});
  await pending;
  assert.equal(f.calls.at(-1)[0], "invalidate");
});
