import test from "node:test";
import assert from "node:assert/strict";
import { DetailBusinessInvalidation } from "../src/application/detailBusinessInvalidation.mjs";
import { DetailBusinessReadCache } from "../src/application/detailBusinessReadCache.mjs";

import { createClientInspectorDatabase } from "../src/store/clientInspectorDatabase.mjs";

function invalidationRouter(store, emit) {
  const reader = createClientInspectorDatabase({oldestStateChangeRevision:() => 0, ...store});
  return new DetailBusinessInvalidation(reader, emit, store.stateRevision());
}

test("durable token changes invalidate session display but not metadata reads; binding/provider changes do", async () => {
  let revision = 0, oldest = 1;
  const session = { id: "session", workerSessionId: "task", external: { provider: "provider", currentModel: "model" } };
  const changes = [], received = [];
  const router = invalidationRouter({ stateRevision: () => revision,
    oldestStateChangeRevision: () => oldest, stateChangesAfter: after => changes.filter(row => row.revision > after),
    getSession: () => session }, change => received.push(change));
  router.observe(session);
  const publish = async () => { changes.push({ revision: ++revision, entityType: "session", entityId: "session" }); await router.publishStateChanges(); };
  session.progress = "token"; await publish();
  assert.deepEqual(received, [{ resourceType: "session", sessionId: "session" }]);
  session.external.currentModel = "new"; await publish();
  assert.deepEqual(received.at(-2), { resourceType: "sessionMetadata", sessionId: "session" });
  assert.deepEqual(received.at(-1), { resourceType: "workerSession" });
  received.length = 0; await router.publishStateChanges(); assert.equal(received.length, 0);
  revision += 100; oldest = revision; await router.publishStateChanges(); assert.deepEqual(received, [undefined]);
});
test("Task changes invalidate Project focus lists in other Sessions without touching other Projects", async () => {
  const reads = [];
  const cache = new DetailBusinessReadCache({ focus: { dependencies: ["workerSession"], read: scope => { reads.push(scope.project.id); return { title: "task" }; } } });
  const a = { session: { id: "project-chat-a" }, project: { id: "project-a" } }, b = { session: { id: "project-chat-b" }, project: { id: "project-b" } };
  await cache.read(a, "focus", { sessionId: a.session.id }); await cache.read(b, "focus", { sessionId: b.session.id });
  let revision = 0;
  const router = invalidationRouter({ stateRevision: () => revision, getWorkerSession: () => ({ project_id: "project-a" }),
    stateChangesAfter: () => [{ revision, entityType: "workerSession", entityId: "task-a" }] }, change => cache.invalidate(change));
  revision++; await router.publishStateChanges();
  await cache.read(a, "focus", { sessionId: a.session.id }, { force: false });
  await cache.read(b, "focus", { sessionId: b.session.id }, { force: false });
  assert.deepEqual(reads, ["project-a", "project-b", "project-a"]);
});
test("reading another identity before publication does not erase pending metadata changes", async () => {
  let revision = 0; const session = { id: "s", cwd: "/old" }, received = [];
  const router = invalidationRouter({ stateRevision: () => revision,
    stateChangesAfter: () => [{ entityType: "session", entityId: "s", revision }], getSession: () => session }, change => received.push(change));
  router.observe(session); session.cwd = "/new"; router.observe(session); revision++;
  await router.publishStateChanges(); assert.equal(received.at(-1).resourceType, "sessionMetadata");
});
test("authorities without complete mutation notifications never return stale cache facts", async () => {
  let calls = 0;
  const cache = new DetailBusinessReadCache({ memory: { cacheable: false, dependencies: ["memory"], read: () => ({ version: ++calls }) } });
  const scope = { session: { id: "s" } }, identity = { sessionId: "s" };
  await cache.read(scope, "memory", identity, { force: false });
  assert.equal((await cache.read(scope, "memory", identity, { force: false })).data.version, 2);
});
test("supplementary resource events route module dependencies while token events do not", () => {
  const received = [], router = new DetailBusinessInvalidation({}, change => received.push(change));
  router.publishEvent("ProviderTokenDelta", {}, null);
  router.publishEvent("SessionTextDelta", {}, "session");
  assert.equal(received.length, 0);
  router.publishEvent("ProviderCapabilitiesChanged", {}, null);
  assert.deepEqual(received.at(-1), { resourceType: "provider" });
  router.publishEvent("ScheduledSessionTaskChanged", {}, "session");
  assert.deepEqual(received.at(-1), { resourceType: "schedule", sessionId: "session" });
  router.publishEvent("MemoryChanged", {}, null);
  assert.deepEqual(received.at(-1), { resourceType: "memory" });
});
test("known session display changes do not evict cached heavy business ports", async () => {
  let calls = 0;
  const cache = new DetailBusinessReadCache({ worktree: { dependencies: ["worktree", "sessionMetadata"], read: () => ({ branch: String(++calls) }) } });
  const scope = { session: { id: "s" }, logicalSessionId: "s" }, identity = { sessionId: "s" };
  await cache.read(scope, "worktree", identity);
  cache.invalidate({ resourceType: "session", sessionId: "s" });
  await cache.read(scope, "worktree", identity, { force: false }); assert.equal(calls, 1);
  cache.invalidate({ resourceType: "sessionMetadata", sessionId: "s" });
  await cache.read(scope, "worktree", identity, { force: false }); assert.equal(calls, 2);
});

test("request status events invalidate only their Task even without an entity payload", () => {
  const received = [], router = new DetailBusinessInvalidation({}, change => received.push(change));
  router.publishEvent("WorkerSessionChanged", { workerSessionId: "logical:requests", action: "coordination-request" }, null);
  assert.deepEqual(received, [{ resourceType: "workerSession", workerSessionId: "logical:requests" }]);
  router.publishEvent("WorkerSessionChanged", {}, null);
  assert.equal(received.length, 1);
});
