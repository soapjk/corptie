import {testWorkerAt} from "./helpers/testWorkerAt.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { AsyncCorptieStore } from "../src/store/asyncCorptieStore.mjs";
import { storeDomainOperationInventory, validateStoreDomainArguments } from "../src/store/storeDomainContract.mjs";
import { migrateStoreOffMainThread } from "../src/store/storeMigrationRunner.mjs";

const faultWorker = new URL("./fixtures/domainStoreFaultWorker.mjs", import.meta.url);
function fakeStore(options = {}) {
  return new AsyncCorptieStore({ dbPath: join(tmpdir(), "unused-domain-store.sqlite"), readConcurrency: 1,
    createWorker: testWorkerAt(faultWorker), startupTimeoutMs: 5000, queueTimeoutMs: 5000, ...options });
}

test("Worktree lookup and listing submit zero database operations", async () => {
  const create = testWorkerAt(faultWorker);
  const operations = [];
  const store = fakeStore({ createWorker(data) {
    const worker = create(data);
    const post = worker.postMessage.bind(worker);
    worker.postMessage = message => {
      if (message.type === "execute") operations.push(message.method);
      return post(message);
    };
    return worker;
  } });
  try {
    await store.initialize();
    store.worktreeInventory.register("repo", "/repo");
    store.worktreeInventory.snapshot = async () => ({ repository: { id: "repo" },
      inventoryVersion: "v1", worktrees: [{ worktreeId: "tree", repositoryId: "repo" }] });
    const [tree, rows] = await Promise.all([store.getGitWorktree("tree", "repo"), store.listGitWorktrees("repo")]);
    assert.deepEqual(tree, rows[0]);
    assert.deepEqual(operations, []);
  } finally { await store.close(); }
});

test("Worker errors preserve uncertain outcomes and validation context without permitting retry", async () => {
  const store = fakeStore();
  await store.initialize();
  try {
    await assert.rejects(store.createSession({ error: { code: "WORKSPACE_EFFECT_OUTCOME_UNKNOWN",
      outcome: "unknown", retryable: true, dispatchState: "unknown", stage: "provider-start" } }), {
      code: "WORKSPACE_EFFECT_OUTCOME_UNKNOWN", outcome: "unknown", retryable: false,
      dispatchState: "unknown", stage: "provider-start"
    });
    await assert.rejects(store.createSession({ error: { base: "TypeError", name: "EntityValidationError",
      code: "INVALID_ENTITY_NAME", statusCode: 400, field: "name", details: { reason: "invalid" } } }), error => {
      assert.ok(error instanceof TypeError);
      assert.equal(error.name, "EntityValidationError");
      assert.equal(error.statusCode, 400);
      assert.equal(error.field, "name");
      assert.deepEqual(error.details, { reason: "invalid" });
      return true;
    });
    // A committed write keeps its own error code; the commit fact travels as a
    // flag so callers never replay it. There is no "unknown" outcome any more.
    await assert.rejects(store.createSession({ error: { code: "RESPONSE_ENCODING_FAILED" },
      committed: true }), { code: "RESPONSE_ENCODING_FAILED", committed: true, retryable: false });
  } finally { await store.close(); }
});

test("server composition cannot submit before path resolution, and suspension preserves one database identity", async () => {
  const store = new AsyncCorptieStore({ createWorker: testWorkerAt(faultWorker), readConcurrency: 1 });
  try {
    await assert.rejects(store.getSession("early"), { code: "STORE_NOT_READY", outcome: "not_submitted" });
    const dbPath = join(tmpdir(), "deferred-domain-store.sqlite");
    await store.initialize({ dbPath, config: { value: "resolved" } });
    assert.equal(store.config.value, "resolved");
    assert.equal((await store.getSession({ id: "ready" })).id, "ready");
    await store.suspend();
    await assert.rejects(store.createSession({ id: "paused" }), { code: "STORE_NOT_READY", outcome: "not_submitted" });
    await assert.rejects(store.initialize({ dbPath: `${dbPath}.other` }), { code: "STORE_REBIND_FORBIDDEN" });
    await store.initialize();
    assert.equal((await store.createSession({ id: "resumed" })).id, "resumed");
  } finally { await store.close(); }
  await assert.rejects(store.initialize(), { code: "STORE_CLOSED" });
});

test("suspending an initializing port cannot close the replacement queues during resume", async () => {
  const store = fakeStore();
  const first = assert.rejects(store.initialize());
  await store.suspend();
  await first;
  assert.equal(store.closed, false);
  try {
    await store.initialize();
    assert.equal((await store.getSession({ id: "resumed" })).id, "resumed");
  } finally { await store.close(); }
});

test("domain RPC rejects raw SQL, undeclared methods, closures and mutable metadata", async () => {
  const store = fakeStore({ config: { retained: { value: 1 } } });
  try {
    assert.equal(store.db, undefined);
    assert.equal(store.selectAll, undefined);
    assert.equal(store.runInTransaction, undefined);
    await assert.rejects(store.query("selectAll", ["SELECT 1"]), { code: "STORE_OPERATION_UNSUPPORTED" });
    await assert.rejects(store.query("createSession", [{}]), { code: "STORE_OPERATION_UNSUPPORTED" });
    await assert.rejects(store.command("getSession", ["x"]), { code: "STORE_OPERATION_UNSUPPORTED" });
    await assert.rejects(store.command("createSession", [{ hook: () => {} }]), { code: "STORE_ARGUMENTS_INVALID" });
    assert.throws(() => { store.config.retained.value = 2; }, TypeError);
    assert.throws(() => { store.metadata = {}; }, TypeError);
    assert.ok(storeDomainOperationInventory.deferredRepositoryMethods.includes("createWorkerSessionCompletionIntent"));
    assert.ok(storeDomainOperationInventory.deferredRepositoryMethods.includes("updateWorkerSession"));
    await assert.rejects(store.command("updateWorkerSession", ["task:missing", {}]), { code: "STORE_OPERATION_UNSUPPORTED" });
    const accessor = { get field() { throw new Error("must not execute"); } };
    assert.throws(() => validateStoreDomainArguments([accessor]), { code: "STORE_ARGUMENTS_INVALID" });
    assert.throws(() => validateStoreDomainArguments(["x".repeat(100)], 10), { code: "STORE_ARGUMENTS_TOO_LARGE" });
  } finally { await store.close(); }
});

test("a blocked read does not block the event loop or independent writer, and its Worker is replaced", async () => {
  const store = fakeStore({ readTimeoutMs: 120 });
  await store.initialize();
  let beats = 0;
  const heartbeat = setInterval(() => beats++, 10);
  try {
    const blocked = assert.rejects(store.getSession({ delayMs: 2000 }), { code: "STORE_READ_TIMEOUT" });
    const result = await store.createSession({ id: "independent-write" });
    assert.equal(result.id, "independent-write");
    await blocked;
    assert.ok(beats >= 3, "database project must not execute on the parent event loop");
    assert.equal((await store.getSession({ id: "after-replacement" })).id, "after-replacement");
  } finally { clearInterval(heartbeat); await store.close(); }
});

test("session sync overtakes pending usage reports and switching periods keeps the active reader", async () => {
  const store = fakeStore();
  await store.initialize();
  const active = new AbortController(), stale = new AbortController();
  try {
    const completed = [];
    const read = (method, args, controller) => store.query(method, args, {
      signal: controller?.signal, cancelQueuedOnly: true
    }).then(value => completed.push(value.method));
    const started = read("readTurnTokenReport", [1], active);
    const cancelled = assert.rejects(read("readTurnTokenReport", [7], stale),
      { code: "STORE_CANCELLED", outcome: "not_submitted" });
    const current = read("readTurnTokenReport", [30]);
    const opening = read("readSessionSync", ["session:one", null]);
    active.abort();
    stale.abort();
    await Promise.all([started, cancelled, current, opening]);
    assert.deepEqual(completed, ["readTurnTokenReport", "readSessionSync", "readTurnTokenReport"]);
  } finally { await store.close(); }
});

test("read cancellation retires the reader and queued project has a bounded deadline", async () => {
  const store = fakeStore({ readQueueCapacity: 1, readTimeoutMs: 3000 });
  await store.initialize();
  const controller = new AbortController();
  try {
    const blocked = assert.rejects(store.query("getWorkerSession", [{ delayMs: 2000 }], { signal: controller.signal }), { code: "STORE_CANCELLED" });
    const queued = assert.rejects(store.query("getWorkerSession", [{}], { queueTimeoutMs: 30 }),
      { code: "STORE_QUEUE_TIMEOUT", outcome: "not_submitted" });
    await assert.rejects(store.getWorkerSession({}), { code: "STORE_QUEUE_FULL", outcome: "not_submitted" });
    await queued;
    controller.abort();
    await blocked;
    assert.equal((await store.getWorkerSession({ id: "recovered" })).id, "recovered");
  } finally { await store.close(); }
});

test("a timed-out write is settled without an unknown state and is never replayed", async () => {
  const directory = await mkdtemp(join(tmpdir(), "corptie-domain-write-"));
  const counterPath = join(directory, "count");
  const store = fakeStore({ writeTimeoutMs: 40 });
  let changes = 0;
  store.setStateDirtyListener(() => changes++);
  store.setTimelineDirtyListener(() => {});
  await store.initialize();
  try {
    // This fixture never records a write receipt, so the port can prove the
    // mutation did not commit and says exactly that instead of "unknown".
    await assert.rejects(store.createSession({ counterPath, afterCommitDelayMs: 200 }),
      error => error.code === "STORE_WRITE_NOT_COMMITTED" && error.retryable === true);
    assert.equal(changes, 0, "no commit notification for a write that did not commit");
    // Reads are unaffected and later writes run on a replacement Worker.
    assert.equal((await store.getSession({ id: "reads-still-project" })).id, "reads-still-project");
    assert.equal((await store.createSession({ id: "next-command" })).id, "next-command");
  } finally { await store.close(); await rm(directory, { recursive: true, force: true }); }
});

test("writer crash is decided by the receipt and does not poison later reads or replay the command", async () => {
  const store = fakeStore();
  await store.initialize();
  try {
    await assert.rejects(store.createSession({ crash: true }), { code: "STORE_WRITE_NOT_COMMITTED", retryable: true });
    assert.equal((await store.getWorkerSession({ id: "still-readable" })).id, "still-readable");
    assert.equal((await store.createSession({ id: "new-command" })).id, "new-command");
  } finally { await store.close(); }
});

test("close rejects queued project without submission and settles an active write without an unknown state", async () => {
  const store = fakeStore({ writeConcurrency: 1, writeTimeoutMs: 5000 });
  await store.initialize();
  // Shutdown cannot wait for a replacement Worker, so the write is reported as
  // committed-but-unavailable: callers must not replay it.
  const active = assert.rejects(store.createSession({ delayMs: 2000 }),
    { code: "STORE_WRITE_COMMITTED_RESULT_UNAVAILABLE", committed: true });
  const queued = assert.rejects(store.createSession({}), { code: "STORE_CLOSED", outcome: "not_submitted" });
  await store.close({ writeGraceMs: 5 });
  await Promise.all([active, queued]);
  await store.close();
  await assert.rejects(store.getWorkerSession("after-close"), { code: "STORE_CLOSED" });
});

test("ready-then-crash does not reset the database Worker restart budget", async () => {
  const store = fakeStore({ writeConcurrency: 1, maxWorkerRestarts: 1 });
  await store.initialize();
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      // The second crash also exhausts the budget needed to read the receipt,
      // so the port reports a service failure rather than guessing a state.
      await assert.rejects(store.createSession({ crash: true }), error => {
        assert.ok(["STORE_WRITE_NOT_COMMITTED", "STORE_UNAVAILABLE"].includes(error.code), error.code);
        return true;
      });
    }
    await assert.rejects(store.createSession({}), { code: "STORE_WORKER_UNAVAILABLE", outcome: "not_submitted" });
    assert.equal((await store.getSession({ id: "reader-is-independent" })).id, "reader-is-independent");
  } finally { await store.close(); }
});

test("failed startup rejects pending operations and close reaps all Workers", async () => {
  const workerURL = new URL(`data:text/javascript,${encodeURIComponent(`
    import { parentPort } from 'node:worker_threads';
    parentPort.postMessage({type:'fatal',error:{code:'INJECTED_INIT_FAILURE',message:'fixture'}});
    parentPort.on('message',()=>{});`)}`);
  const store = fakeStore({ createWorker: testWorkerAt(workerURL) });
  try {
    await assert.rejects(store.initialize(), { code: "INJECTED_INIT_FAILURE" });
    await assert.rejects(store.getSession("x"), { code: "STORE_CLOSED" });
  } finally { await store.close(); }
});

test("real domain Worker performs SQLite reads and transactions without a parent connection", { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "corptie-domain-real-"));
  const paths = { dbPath: join(directory, "corptie.sqlite"), configPath: join(directory, "config.json"), dataRoot: directory };
  let store;
  try {
    await migrateStoreOffMainThread(paths);
    store = new AsyncCorptieStore({ ...paths, readConcurrency: 1, startupTimeoutMs: 10000 });
    await store.initialize();
    let committed = 0;
    store.setStateDirtyListener(() => committed++);
    const created = await store.createSession({ id: "session:domain-rpc", status: "idle", provider: "mock", title: "Local fixture" });
    assert.equal(created.id, "session:domain-rpc");
    assert.ok(committed > 0);
    const ref = {sessionId:created.id, ordinaryTables:["session_capability_grants"]};
    const initialEpoch = store.ordinaryDispatchEpoch(ref);
    const sibling = await store.createSession({ id:"session:sibling", provider:"mock", status:"idle" });
    await store.grantSessionCapability(sibling.id, "test");
    assert.equal(store.ordinaryDispatchEpoch(ref), initialEpoch);
    await store.grantSessionCapability(created.id, "test");
    assert.notEqual(store.ordinaryDispatchEpoch(ref), initialEpoch);
    assert.equal((await store.getSession(created.id)).title, "Local fixture");
    assert.equal(await store.getWorkerSession("task:missing"), null);
    assert.deepEqual(await store.getItems(created.id), []);
    // A standalone successful rename also runs inside the RPC transaction;
    // repository-level BEGIN must not bypass the shared nesting coordinator.
    await store.renameSession(created.id, "Before refusal");
    assert.equal((await store.getSession(created.id)).title, "Before refusal");
    const beforeRefusal = committed;
    await assert.rejects(store.createUserMessageDelivery({ sessionId: created.id, binding: { bindingId: "stale" } }),
      { code: "STALE_WORKSPACE_ROUTE" });
    assert.equal(committed, beforeRefusal, "a refused command cannot publish a commit");
    assert.deepEqual(await store.getItems(created.id), []);
    await store.renameSession(created.id, "Renamed");
    assert.equal((await store.getSession(created.id)).title, "Renamed");
    const role = await store.createAgent({ name: "RPC role" });
    const project = await store.createProject({ name: "RPC_Project", contributorAgentIds: [role.agentId] });
    const task = await store.createWorkerSession({ title: "RPC_Task", projectId: project.id });
    const beforeBindingRefusal = committed;
    await assert.rejects(store.bindSessionToWorkerSession(created.id, task.id, "project:wrong"), { code: "SESSION_TASK_PROJECT_MISMATCH" });
    assert.equal(committed, beforeBindingRefusal);
    assert.equal((await store.getWorkerSession(task.id)).legacy_session_id, null);
    await store.createSession({ id: task.id, workerSessionId: task.id, projectId: project.id,
      agentId: role.agentId, sessionKind: "worker", title: "RPC_Task" });
    assert.equal((await store.bindSessionToWorkerSession(task.id, task.id, project.id)).workerSessionId, task.id);
    assert.equal((await store.getWorkerSession(task.id)).legacy_session_id, task.id);
    await store.renameSession(task.id, "WorkerName");
    assert.equal((await store.getSession(task.id)).title, "WorkerName");
    assert.equal((await store.pinSession(task.id, true)).pinned, true);
    assert.equal((await store.getSession(created.id)).title, "Renamed");
  } finally { await store?.close(); await rm(directory, { recursive: true, force: true }); }
});
