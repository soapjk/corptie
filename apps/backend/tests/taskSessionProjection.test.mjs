import assert from "node:assert/strict";
import test from "node:test";
import { createTaskSessionProjection } from "../src/application/taskSessionProjection.mjs";

test("terminal callbacks submit identity only; Worker owns the current state snapshot", async () => {
  const calls = [], task = { id: "task", lifecycle_state: "active", execution_status: "running" };
  const projection = createTaskSessionProjection({
    store: { settleTaskSessionExecution: async (...args) => { calls.push(args); return { task }; } }
  });
  const result = await projection.settleEntityWorkerSessionFromSession({ id: "session", status: "complete", stale: true });
  assert.deepEqual(calls, [["session"]]);
  assert.equal(result, task);
  assert.equal(result.execution_status, "running", "late complete callback cannot overwrite current DB evidence");
});

test("replaced Sessions cannot schedule memory work", async () => {
  const projection = createTaskSessionProjection({
    store: { settleTaskSessionExecution: async () => ({ task: { id: "task" }, current: false }) },
    memoryTopicService: { flushPending: () => assert.fail("replaced Session must not schedule topic work") }
  });
  await projection.settleEntityWorkerSessionFromSession({ id: "old" });
});

test("optional topic work follows database settlement and is omitted during startup", async () => {
  const calls = [];
  const projection = createTaskSessionProjection({
    store: { settleTaskSessionExecution: async id => { calls.push(["settle", id]); return { task: null }; } },
    memoryTopicService: { flushPending: async id => calls.push(["topics", id]) }
  });
  for (const id of ["assistantChat", "projectChat", "worker"]) await projection.settleEntityWorkerSessionFromSession({ id });
  await projection.settleEntityWorkerSessionFromSession({ id: "startup" }, { extractMemory: false });
  assert.deepEqual(calls, [["settle", "assistantChat"], ["topics", "assistantChat"], ["settle", "projectChat"],
    ["topics", "projectChat"], ["settle", "worker"], ["topics", "worker"], ["settle", "startup"]]);
});

test("startup reconciliation consumes bounded cursor pages without a Session list scan", async () => {
  const calls = [];
  const projection = createTaskSessionProjection({ store: {
    reconcileWorkerSessionExecutionPage: async input => { calls.push(input); return input.afterId ? { aligned: 1, nextCursor: null } : { aligned: 2, nextCursor: "task:100" }; }
  } });
  assert.equal(await projection.reconcileEntityWorkerSessionsAtStartup(), 3);
  assert.deepEqual(calls, [{ afterId: "", limit: 100 }, { afterId: "task:100", limit: 100 }]);
});
