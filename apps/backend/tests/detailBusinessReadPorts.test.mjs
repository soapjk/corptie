import test from "node:test";
import assert from "node:assert/strict";
import { fixtureDetailBusinessReadPorts as createDetailBusinessReadPorts } from "./helpers/detailBusinessPorts.mjs";
import { DetailBusinessReadCache } from "../src/application/detailBusinessReadCache.mjs";

const scope = { session: { id: "legacy", sessionKind: "worker", workerSessionId: "logical:sample" }, logicalSessionId: "logical:sample",
  task: { id: "logical:sample" }, project: { id: "project" } };
const identity = { sessionId: "logical:sample", serverId: "server", principalId: "device:a", accountId: "account", deviceId: "a", catalogProfile: "business-read-v1" };
test("references and Artifact metadata never expose paths/URLs/content; fixed pending reference survives", async () => {
  const hash = "a".repeat(64), pendingHash = "b".repeat(64);
  const ports = createDetailBusinessReadPorts({ store: {},
    references: { list: () => [{ referenceId: "ref", targetType: "webURL", locator: "https://evil.invalid", displayName: "https://evil.invalid", metadata: "secret" }] },
    artifacts: { listForSession: () => [{ artifactId: "artifact", title: "Title", storageKey: "/private", content: "secret",
      currentVersion: 8, versions: [{ version: 8, contentHash: pendingHash, storageKey: "/private" }],
      references: [{ referenceId: "fixed", sessionId: "legacy", versionPolicy: "fixed", pinnedVersion: 2, pinnedHash: hash,
        pendingVersion: 8, pendingHash, required: true, resourceVersion: 3, authorizedByActorId: "secret" }],
      audit: [{ auditId: "audit", action: "reference.created", metadata: "secret", storageKey: "/private" }] }] } });
  const references = await ports.references.read(scope, identity), artifacts = await ports.artifacts.read(scope, identity);
  assert.doesNotMatch(JSON.stringify({ references, artifacts }), /private|evil|secret|locator|storageKey/);
  assert.equal(artifacts.items[0].version, 2);
  assert.equal(artifacts.items[0].contentHash, hash);
  assert.ok(!JSON.stringify(artifacts).includes(pendingHash));
  assert.equal(artifacts.items[0].references[0].pendingVersion, 8);
  assert.equal(artifacts.items[0].references[0].required, true);
  assert.equal(artifacts.items[0].readAvailable, true);
});
test("focus task navigation only targets its exact non-archived associated Session", () => {
  const tasks = [{ id: "a", title: "A", legacy_session_id: "session-a" }, { id: "b", title: "B", legacy_session_id: "session-b" }];
  const ports = createDetailBusinessReadPorts({ store: { listWorkerSessionsByProject: () => tasks,
    getSession: value => ({ id: value, workerSessionId: "a", sessionKind: "worker", projectId: "project" }),
    getLogicalSessionByLegacySessionId: value => ({ logicalSessionId: `logical:${value}`, legacySessionId: value }) } });
  const result = ports.focusTasks.read({ ...scope, task: null, session: { ...scope.session, sessionKind: "projectChat", workerSessionId: null } });
  assert.deepEqual(result.items[0].sessionTarget, { resourceType: "session", id: "a" });
  assert.equal(result.items[1].sessionTarget, null);
});
test("bounded reads preserve ISO timezone, use paired user authorization and perform no implicit Git/URL reads", async () => {
  let actor;
  const ports = createDetailBusinessReadPorts({ schedules: { list: (_, value) => { actor = value;
    return Array.from({ length: 25 }, (_, i) => ({ automationId: `schedule:${i}`, nextRunAt: "2026-10-11T12:00:00+08:00", timezone: "Asia/Shanghai", message: "secret" })); } } });
  const result = await ports.schedules.read(scope, identity);
  assert.equal(result.items.length, 20); assert.equal(result.hasMore, true);
  assert.equal(result.items[0].resource.id, "schedule:0");
  assert.equal(result.items[0].nextRunAt, "2026-10-11T12:00:00+08:00");
  assert.equal(actor.id, "user:paired-device:a");
  assert.doesNotMatch(JSON.stringify(result), /secret/);
});
test("Worktree projection removes paths/files and arbitrary job plans", async () => {
  const ports = createDetailBusinessReadPorts({ readWorktree: async () => ({ attached: true, repositoryId: "repo",
    worktree: { worktreeId: "tree", path: "/private", changedFiles: ["/private/secret"], branchName: "branch", changedFileCount: 1 },
    job: { id: "job", status: "running", plan: { secret: true } } }) });
  const result = await ports.worktree.read(scope);
  assert.doesNotMatch(JSON.stringify(result), /private|secret|plan|changedFiles/);
  assert.deepEqual(result.workspace, { resourceType: "worktree", id: "tree" });
});
test("empty and permission/error states are distinct; exception messages do not leak", async () => {
  const cache = new DetailBusinessReadCache({ empty: { dependencies: ["memory"], read: () => ({ items: [] }) },
    denied: { dependencies: ["artifact"], read: () => { throw Object.assign(new Error("/private/secret"), { status: 403 }); } } });
  assert.equal((await cache.read(scope, "empty", identity)).state, "empty");
  assert.deepEqual(await cache.read(scope, "denied", identity), { state: "error", code: "DETAIL_MODULE_ACCESS_DENIED" });
});
test("singleflight reads retain unaffected cached modules and invalidation rejects late results", async () => {
  let calls = 0, finish;
  const cache = new DetailBusinessReadCache({ memories: { dependencies: ["memory"], read: async () => {
    calls++; return await new Promise(resolve => { finish = resolve; }); } } });
  const a = cache.read(scope, "memories", identity), b = cache.read(scope, "memories", identity);
  await Promise.resolve(); finish({ items: [{ id: "memory" }] });
  assert.deepEqual(await a, await b); assert.equal(calls, 1);
  cache.invalidate({ resourceType: "workerSession", workerSessionId: "different-task" });
  await cache.read(scope, "memories", identity, { force: false }); assert.equal(calls, 1);
  const late = cache.read(scope, "memories", identity);
  await Promise.resolve(); cache.clear({ principalId: identity.principalId }); finish({ items: [{ id: "late" }] });
  await assert.rejects(late, { code: "DETAIL_READ_INVALIDATED" }); assert.equal(cache.scopes.size, 0);
});
test("scope and byte bounds evict cached pages without preserving raw source rows", async () => {
  const cache = new DetailBusinessReadCache({ test: { dependencies: ["reference"], read: () => ({ items: [{ label: "x".repeat(100) }] }) } },
    { maxScopes: 2, maxBytes: 400 });
  for (const principalId of ["a", "b", "c"]) await cache.read(scope, "test", { ...identity, principalId });
  assert.ok(cache.scopes.size <= 2); assert.ok(cache.bytes <= 400);
});


test("performance budget is visible before the first observed turn",async ()=>{
  const verification={sessionId:'logical:s',available:true,policy:{enabled:false,limit:3},budgets:[]};
  const ports=createDetailBusinessReadPorts({observability:{latestSummary:()=>null},verificationBudgetService:{snapshot:id=>{assert.equal(id,'logical:s');return verification;}}});
  assert.deepEqual(await ports.turn.read({logicalSessionId:'logical:s'}),{verification});
});

test("native worker keeps the selected grant on both initial and subsequent pages", async () => {
  const hash = "e".repeat(64);
  const current = { ...scope, task: null };
  const ports = createDetailBusinessReadPorts({ artifacts: {
    list() { assert.fail("private sessions must not fall back to the Project list"); },
    listForSession(_context, sessionId, workerSessionId, options) {
      assert.equal(sessionId, current.session.id);
      assert.equal(workerSessionId, current.logicalSessionId);
      assert.equal(options.logicalSessionId, current.logicalSessionId);
      return [{ artifactId: "artifact:png", currentVersion: 3, versions: [{ version: 1, contentHash: hash }],
        references: [
          { logicalSessionId: current.logicalSessionId, referenceId: "no-projection", versionPolicy: "fixed", pinnedVersion: 3 },
          { logicalSessionId: "logical:different", sessionId, referenceId: "foreign", versionPolicy: "fixed", pinnedVersion: 3 },
          { logicalSessionId: current.logicalSessionId, sessionId: "wrong", referenceId: "wrong", versionPolicy: "fixed", pinnedVersion: 3 },
          { sessionId, referenceId: "withdrawn", revokedAt: "now", versionPolicy: "fixed", pinnedVersion: 3 },
          ...Array.from({ length: 20 }, (_, index) => ({ sessionId, logicalSessionId: current.logicalSessionId,
            referenceId: "pending:" + index, versionPolicy: "latest_approved", pinnedVersion: 2 })),
          { sessionId, logicalSessionId: current.logicalSessionId, referenceId: "selected", versionPolicy: "fixed", pinnedVersion: 1,
            pinnedHash: options.offset === 0 ? hash : "d".repeat(64) }
        ] }];
    }
  } });
  const first = (await ports.artifacts.read(current, identity)).items[0];
  assert.equal(first.version, 1);
  assert.equal(first.references.length, 20);
  assert.equal(first.references.at(-1).resource.id, "selected");
  assert.equal(first.contentHash, hash);
  assert.equal(first.readAvailable, true);
  assert.doesNotMatch(JSON.stringify(first), /no-projection|foreign|wrong|withdrawn/);
  const conflict = (await ports.artifacts.readPage(current, identity, "20", 20)).items[0];
  assert.equal(conflict.readAvailable, false);
  assert.equal(conflict.contentHash, undefined);
});

test("worker pages never widen to the project when session listing is unavailable", async () => {
  const ports = createDetailBusinessReadPorts({ artifacts: { list() { assert.fail("unexpected project read"); } } });
  assert.deepEqual(await ports.artifacts.read(scope, identity), { items: [], hasMore: false });
  assert.deepEqual(await ports.artifacts.readPage(scope, identity, "20", 20), { items: [], hasMore: false, sourceCursor: null });
});

test("detail reads use the message projection for files and logical ownership for worker memories", async () => {
  const files = [], owners = [];
  const ports = createDetailBusinessReadPorts({ references: { list: id => { files.push(id); return []; } },
    store: { listMemoryPage: ({ ownerType, ownerId }) => { owners.push([ownerType, ownerId]); return { items: [], hasMore: false }; } } });
  await ports.references.read(scope);
  await ports.references.readPage(scope, identity);
  await ports.memories.read(scope);
  await ports.memories.readPage(scope, identity);
  assert.deepEqual(files, ["legacy", "legacy"]);
  assert.deepEqual(owners, [["workerSession", scope.logicalSessionId], ["workerSession", scope.logicalSessionId]]);
});
