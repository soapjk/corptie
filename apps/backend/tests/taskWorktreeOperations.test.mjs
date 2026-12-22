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
    ignoreLogicalSessionIds: ["logical:one"], deleteBranch: true
  });
  assert.equal(f.calls[2][1], "TaskWorktreeReclaimed");
  assert.equal(result.canReclaim, false);
  assert.deepEqual(result.cleanup, { removed: true });
});

test("safe deletion preserves ignored local files before calling Git removal", async () => {
  const f = fixture();
  f.worktree.path = "/repo/local";
  const inspection = await f.operations.inspectWorkerSessionWorktree(f.task.id);
  f.gitWorkspaces.checkCleanupFiles = async () => { throw Object.assign(new Error("local files"), {code:"IGNORED_FILES_PRESENT"}); };
  await assert.rejects(f.operations.removeWorkerSessionDeletionWorktree({workerSessionId:f.task.id, inspection, force:false}),
    {code:"IGNORED_FILES_PRESENT"});
  assert.deepEqual(f.calls, []);
});

test("deletion forwards explicit force confirmation and only retires matching routes", async () => {
  const f = fixture();
  const inspection = await f.operations.inspectWorkerSessionWorktree(f.task.id);
  f.logical.activeWorkspaceId = "tree:replacement";
  const input = {workerSessionId:f.task.id, inspection, force:true,
    target:{workerSessionId:f.task.id,repositoryId:inspection.repositoryId,worktreeId:f.worktree.worktreeId,sessionIds:[f.session.id]}};
  await assert.rejects(f.operations.removeWorkerSessionDeletionWorktree(input),{code:"TASK_DELETE_SCOPE_INVALID"});
  assert.deepEqual(f.calls,[]);
  f.logical.activeWorkspaceId = "tree:one";
  for (const change of [{sessionIds:[]}, {path:"/different"}, {repositoryId:"another"}]) {
    await assert.rejects(f.operations.removeWorkerSessionDeletionWorktree({...input,target:{...input.target,...change}}),
      {code:"TASK_DELETE_SCOPE_INVALID"});
  }
  assert.deepEqual(f.calls,[]);
  await f.operations.removeWorkerSessionDeletionWorktree(input);
  assert.deepEqual(f.calls, [["remove", {
    repositoryId: "repository:one", workingDirectory: "/repository",
    sourceWorktreeId: "tree:one", ignoreLogicalSessionIds: ["logical:one"],
    deleteBranch: true, safeOnly:false, forceDeleteUnmerged: true,
    acknowledgeIrrecoverable: true
  }],["retire","logical:one","tree:one"]]);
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
