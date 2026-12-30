import { readWorkerSessionWorktreeOccupancy, readWorkerSessionStartupWorktree } from "../src/store/taskWorktreeInspectionDomain.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { createTaskWorktreeOperations } from "../src/application/taskWorktreeOperations.mjs";

function fixture() {
  const calls = [];
  const task = { id: "logical:one", legacy_session_id: "session:one", lifecycle_state: "in_progress" };
  const session = { id: "session:one", workerSessionId: task.id, status: "idle" };
  const logical = { logicalSessionId: task.id, legacySessionId: session.id, activeBinding: {}, activeWorkspaceId: "tree:one" };
  const worktree = {
    worktreeId: "tree:one", availability: "available", isMain: false,
    dirty: false, mergedIntoMain: true, pendingIntegration: false,
    sessions: [{ sessionId: session.id, logicalSessionId: logical.logicalSessionId }]
  };
  const store = {
    getWorkerSession: () => task,
    listSessionsByWorkerSession: () => [session],
    getSession: () => session,
    getLogicalSessionByLegacySessionId: () => logical,
    getLogicalSession: () => logical,
    retireLogicalSessionWorkspace: (...args) => {
      calls.push(["retire", ...args]);
      logical.activeWorkspaceId = null;
    }
  };
  const gitWorkspaces = {
    workerSessionDeletionStatus: async () => ({ repositoryId: "repository:one", worktrees: [worktree] }),
    removeMergedWorktree: async (input) => { calls.push(["removeMerged", input]); return { removed: true }; },
    removeWorktreeForRepository: async (input) => { calls.push(["remove", input]); return { removed: true }; }
  };
  const operations = createTaskWorktreeOperations({
    store, gitWorkspaces,
    repositoryApplicationService: { requireRepository: async () => ({ mainPath: "/repository" }) },
    emitEvent: (...args) => calls.push(["event", ...args])
  });
  return { operations, calls, task, session, logical, worktree, store, gitWorkspaces };
}

test("inspection reports an absent task without attempting cleanup", async () => {
  const f = fixture();
  f.store.getWorkerSession = () => null;
  await assert.rejects(f.operations.inspectWorkerSessionWorktree("missing"), {
    code: "TASK_NOT_FOUND", statusCode: 404
  });
  assert.deepEqual(f.calls, []);
});

test("reclamation refuses busy, main, dirty, unmerged and pending-integration worktrees", async () => {
  for (const [mutate, blocker] of [
    [(f) => { f.session.status = "running"; }, "SESSION_BUSY"],
    [(f) => { f.store.getSessionRuntimeBlocker = (_, options) => options.includeQueued && { reason: "PENDING_MESSAGE" }; }, "SESSION_BUSY"],
    [(f) => { f.worktree.isMain = true; }, "MAIN_WORKTREE"],
    [(f) => { f.worktree.dirty = true; }, "UNCOMMITTED_CHANGES"],
    [(f) => { f.worktree.mergedIntoMain = false; }, "NOT_MERGED_INTO_MAIN"],
    [(f) => { f.worktree.pendingIntegration = true; }, "INTEGRATION_PENDING"]
  ]) {
    const f = fixture();
    mutate(f);
    const inspection = await f.operations.inspectWorkerSessionWorktree(f.task.id);
    assert.equal(inspection.blocker, blocker);
    assert.equal(inspection.canReclaim, false);
    await assert.rejects(f.operations.reclaimWorkerSessionWorktree(f.task.id), { code: blocker, statusCode: 409 });
    assert.deepEqual(f.calls, []);
  }
});

test("reclamation removes before retiring routes and emits the completed operation", async () => {
  const f = fixture();
  const result = await f.operations.reclaimWorkerSessionWorktree(f.task.id);
  assert.deepEqual(f.calls.map((call) => call[0]), ["removeMerged", "retire", "event"]);
  assert.deepEqual(f.calls[0][1], {
    logicalSessionId: "logical:one", sourceWorktreeId: "tree:one",
    ignoreLogicalSessionIds: ["logical:one"], safeOnly: true, deleteBranch: true
  });
  assert.equal(f.calls[2][1], "TaskWorktreeReclaimed");
  assert.equal(result.canReclaim, false);
  assert.deepEqual(result.cleanup, { removed: true });
});

test("deletion uses only an admitted target and leaves route retirement to erasure", async () => {
  const f = fixture();
  const target = {workerSessionId:f.task.id,repositoryId:"repository:one",worktreeId:"tree:one",directory:"1/2/3/4"};
  const input = {workerSessionId:f.task.id, operationId:"delete:one", target};
  for (const change of [{operationId:null}, {workerSessionId:"another"}, {target:{...target,worktreeId:null}},
    {target:{...target,repositoryId:null}}]) {
    await assert.rejects(f.operations.removeWorkerSessionDeletionWorktree({...input,...change}),{code:"TASK_DELETE_SCOPE_INVALID"});
  }
  assert.deepEqual(f.calls,[]);
  for (const force of [false,true]) {
    await f.operations.removeWorkerSessionDeletionWorktree({...input,force});
    assert.deepEqual(f.calls.splice(0), [["remove", {
      repositoryId: target.repositoryId, workingDirectory: "/repository", projectGitBinding:undefined,
      sourceWorktreeId: target.worktreeId, taskDeletionOperationId:input.operationId, taskDeletionDirectory:target.directory,
      deleteBranch:true, safeOnly:!force, forceDeleteUnmerged:force, acknowledgeIrrecoverable:force
    }]]);
  }
});

test("a logical route without a materialized Session blocks cleanup and still returns a preview", () => {
  const store = {
    listLogicalSessionsByWorkspaceId: () => [{ workerSessionId: "task", legacySessionId: null }],
    getSession: () => assert.fail("no Session ID is available"),
    getSessionRuntimeBlocker: () => assert.fail("no Session ID is available")
  };
  assert.deepEqual(readWorkerSessionWorktreeOccupancy(store, "task", "repo", "tree"), { foreign: false, busy: true, job: undefined });
});

test("an unbound reservation never derives a checkout from its branch name", async () => {
  const f=fixture();
  f.task.legacy_session_id=null;
  f.store.listSessionsByWorkerSession=()=>[];
  f.store.getWorkerSessionWorkspaceContext=()=>({repository:{id:"repo"}});
  f.store.readWorkerSessionStartupWorktree=()=>null;
  assert.equal((await f.operations.inspectWorkerSessionWorktree(f.task.id)).status,"none");
  assert.deepEqual(f.calls,[]);
  const proof={worktree_id:"tree",repository_id:"repo",dedicated:1,startup_operation_id:"start",created_by_startup_operation_id:"other"};
  assert.throws(()=>readWorkerSessionStartupWorktree({selectAll:()=>[proof]},f.task.id,"repo"),{code:"TASK_DELETE_SCOPE_INVALID"});
});

test("a foreign projection cannot be reclaimed with a worker's route", async () => {
  const f=fixture();
  f.session.workerSessionId="session:other";
  await assert.rejects(f.operations.reclaimWorkerSessionWorktree(f.task.id),{code:"NO_WORKSPACE_ROUTE"});
  assert.deepEqual(f.calls,[]);
});
