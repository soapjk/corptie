import assert from "node:assert/strict";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AsyncCorptieStore } from "../src/store/asyncCorptieStore.mjs";
import { providerSessionLifecycleDomainHandlers } from "../src/store/providerSessionLifecycleDomain.mjs";

test("lifecycle snapshot handlers reject main-thread execution before touching a Store", () => {
  const store = new Proxy({}, { get() { assert.fail("main thread must not reach synchronous Store"); } });
  for (const handler of Object.values(providerSessionLifecycleDomainHandlers)) {
    assert.throws(() => handler(store, { sessionId: "session:one" }), { code: "STORE_WORKER_REQUIRED" });
  }
});

test("real domain Worker returns coherent lifecycle route, checkpoint and turn changes", { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "corptie-lifecycle-domain-"));
  const paths = { dataRoot: directory, configPath: join(directory, "config.json"), dbPath: join(directory, "corptie.sqlite") };
  let store;
  try {
    await seed(paths);
    store = new AsyncCorptieStore({ ...paths, startupTimeoutMs: 10000, readConcurrency: 1 });
    await store.initialize();
    const execution = await store.readSessionExecutionContext({ sessionId: "session:one" });
    assert.equal(execution.session.id, "session:one");
    assert.equal(execution.logicalSession.activeBinding.providerSessionId, "provider-session:one");
    assert.equal(execution.logicalSession.activeThreadId, "route-thread:one");
    assert.equal(execution.worktree, null);
    const transition = await store.readSessionTransitionContext({ sessionId: "session:one", logicalSessionId: "logical:one" });
    assert.deepEqual(transition.checkpoint, { activeTurnId: "turn:running", lastCompletedTurnId: "turn:complete" });
    const changes = await store.readSessionTurnChangesContext({ sessionId: "session:one", providerThreadId: "provider-session:one",
      bindingId: "binding:one", providerId: "test-provider", turnId: "turn:complete" });
    assert.equal(changes.binding.providerThreadId, "route-thread:one");
    assert.equal(changes.items.length, 1);
    assert.equal(changes.items[0].id, "file-change:one");
    const historical = await store.readSessionTurnChangesContext({ sessionId:"session:one",providerThreadId:"provider-session:one",
      bindingId:"binding:one",providerId:"test-provider",turnId:"turn:complete",inline:true });
    assert.equal(historical.undoAvailable,false,"a newer running turn prevents undo");
    assert.deepEqual(historical.items.map(item=>item.id),["file-change:one"]);
    await assert.rejects(store.readSessionExecutionContext({ sessionId: "session:one", logicalSessionId: "logical:two" }),
      { code: "STALE_WORKSPACE_ROUTE" });
    await assert.rejects(store.readSessionExecutionContext({ sessionId: "session:one", logicalSessionId: "logical:missing" }),
      { code: "STALE_WORKSPACE_ROUTE" });
    await assert.rejects(store.readSessionTurnChangesContext({ sessionId: "session:one", providerThreadId: "provider-session:two",
      bindingId: "binding:two", providerId: "test-provider", turnId: "turn:complete" }), { code: "STALE_WORKSPACE_ROUTE" });
    assert.equal((await store.readSessionExecutionContext({ sessionId: "session:one" })).session.id, "session:one",
      "a rejected snapshot rolls back cleanly for the next read");
  } finally {
    await store?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

function seed(workerData) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./fixtures/sessionLifecycleSeedWorker.mjs", import.meta.url), { workerData });
    let result;
    worker.once("message", message => { result = message; });
    worker.once("error", reject);
    worker.once("exit", code => {
      if (code !== 0 || !result?.ok) reject(Object.assign(new Error(result?.error?.message ?? `Seed Worker exited: ${code}`), result?.error));
      else resolve();
    });
  });
}
