import {projectWorkspaceTestStore} from "./helpers/projectWorkspaceTestStore.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { TaskDeletionService } from "../src/application/taskDeletionService.mjs";
import { deletionDirectoryIdentity, directoryKey } from "../src/runtime/taskDeletionRecovery.mjs";
import { mkdir, mkdtemp, realpath, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { taskLifecycleDispatchBlocker } from "../src/application/taskLifecycleDispatchBlocker.mjs";

test("deletion freezes only the target Session even without a repository route", () => {
  const store = { getWorkerSession: id => ({ deletion_status: id === "session:worker-deleting" ? "deleting" : null }) };
  assert.equal(taskLifecycleDispatchBlocker(store, { logicalSession: { workerSessionId: "session:worker-deleting" } }).reason, "TASK_DELETION_IN_PROGRESS");
  assert.equal(taskLifecycleDispatchBlocker(store, { logicalSession: { workerSessionId: "session:worker-sibling" } }), null);
});

test("empty children are deletable and child presence is no longer a blanket rejection", async () => {
  const leaf = fixture({ task: { parent_logical_session_id: "session:worker-parent" } });
  assert.equal((await leaf.service.inspect("session:worker-one")).status, "safe");
  assert.equal((await remove(leaf.service,"session:worker-one")).ok, true);
  const parent = fixture({ hasChildren: true });
  assert.equal((await remove(parent.service,"session:worker-one", { deleteWorktree: false })).ok, true);
});

test("selected desktop session must still be part of the inspected task and project", async () => {
  const f = fixture({ task: { project_id: "p", legacy_session_id: "session:selected" },
    sessions: [{ id: "session:selected", logicalSessionId: "session:worker-one", projectId: "p", status: "idle" }] });
  const actor = { type: "user", selectedProjectId: "p", selectedSessionId: "session:selected", selectedLogicalSessionId: "session:worker-one" };
  assert.equal((await f.service.inspect("session:worker-one", actor)).status, "safe");
  for (const changed of [{ selectedProjectId: "other" }, { selectedSessionId: "session:moved" }, { selectedLogicalSessionId: "logical:other" }]) {
    await assert.rejects(f.service.inspect("session:worker-one", { ...actor, ...changed }), { code: "TASK_DELETE_SCOPE_INVALID" });
  }
  assert.deepEqual(f.calls, []);
});

test("force cannot bypass busy Sessions, including metadata-only deletion", async () => {
  const f = fixture({ sessions: [{ id: "session:busy", status: "running" }] });
  for (const deleteWorktree of [true, false]) await assert.rejects(remove(f.service,"session:worker-one", {
    mode: "force", deleteWorktree, acknowledgeDataLoss: true
  }), { code: "SESSION_BUSY" });
  assert.deepEqual(f.calls, []);
});

test("an undelivered branch requires explicit consent before removal", async () => {
  for (const delivered of [true, false]) {
    const f = fixture({ task: { parent_logical_session_id: "session:worker-parent" }, inspection: { status: "available", worktree: {
      worktreeId: "tree:child", branchName: "task/child", mergedIntoMain: false, aheadOfMain: 20,
      statusSummary: "", deliveryComparison: { delivered, commitCount: delivered ? 0 : 1 }
    } } });
    const plan = await f.service.inspect("session:worker-one");
    assert.deepEqual(plan.risks.map(r => r.code), delivered ? [] : ["NOT_DELIVERED_TO_PARENT"]);
    if (delivered) assert.equal((await remove(f.service,"session:worker-one")).ok, true);
    else await assert.rejects(remove(f.service,"session:worker-one"), { code: "TASK_DELETE_USER_CONFIRMATION_REQUIRED" });
  }
});

test("the user preview never offers a shared Worktree for deletion", async () => {
  const f = fixture({task:{project_id:"project"},inspection:{status:"available", worktree:{
    worktreeId:"tree:shared", path:"/shared", mergedIntoMain:true
  }}});
  f.service.store.readSharedDeletionWorktree = () => true;
  f.service.backgroundProject = {inspect:assert.fail, stop:assert.fail, releaseManaged:assert.fail, cancelWakeups() {}};
  const actor = {type:"user",id:"user:local-macos"};
  const plan = await f.service.review("session:worker-one",actor);
  assert.equal(plan.sharedWorktree,true);
  assert.equal(plan.selection.worktreeId,undefined);
  assert.equal(plan.worktree,null);
  assert.deepEqual(plan.blockers,[]);
  await remove(f.service,"session:worker-one",{stopRunning:true,mode:"force",acknowledgeDataLoss:true},actor);
  assert.deepEqual(f.calls.map(([name])=>name),["mark","finalize"]);
});

test("a Worktree cleanup rejection preserves Sessions and Artifacts", async () => {
  const f = fixture({ sessions: [{ id: "session:one" }], associations: { artifacts: [{ artifactId: "a" }] },
    inspection: { status: "available", worktree: { worktreeId: "w", mergedIntoMain: true } },
    removeError: Object.assign(new Error("changed"), { code: "TASK_DELETE_SCOPE_INVALID" }) });
  await assert.rejects(remove(f.service,"session:worker-one"), { code: "TASK_DELETE_SCOPE_INVALID" });
  assert.equal(f.calls.some(([name]) => ["deleteSession", "artifacts", "finalize"].includes(name)), false);
});

async function remove(service, id, options, actor) {
  const {operation} = await service.request(id, options, actor);
  const result = await service.inFlight.get(operation.operationId) ?? await service.getOperation(operation.operationId);
  if (result.state !== "succeeded") throw Object.assign(new Error(result.errorMessage),{code:result.errorCode});
  return result.result;
}

function fixture(options = {}) {
  let item = { id: "session:worker-one", deletion_worktree_removed_at: null, ...options.task };
  const calls = [];
  let operation;
  const store = {
    beginAuthorizedWorkerSessionDeletion(id,input) {
      calls.push(["mark",id,"deleting"]);
      return operation = {workerSessionId:id,input,state:"queued",operationId:"op:one",stage:"freezing",attempt:1};
    },
    getWorkerSessionDeletionOperation:()=>operation,
    claimWorkerSessionDeletionPass:()=>({}),
    updateWorkerSessionDeletionOperation:(_id,patch)=>operation={...operation,...patch},
    settleWorkerSessionDeletionPass:(_claim,patch)=>{
      if (patch.state==="failed") store.markWorkerSessionDeletion(item.id,"delete_failed",patch.errorMessage);
      return operation={...operation,...patch};
    },
    getWorkerSession: () => item,
    listSessionsByWorkerSession: () => (options.sessions ?? []).map(session=>({workerSessionId:item.id, projectId:item.project_id,...session})),
    readFailedWorkerSessionDeletion: () => null,
    readWorkerSessionActiveStartup: () => options.activeStart ? {operation_id:'start:one'} : null,
    readWorkerSessionActiveExecutionSpace: () => null,
    readDeletionChildWorkerSessions: () => [],
    readSharedDeletionWorktree: () => false,
    selectOne: (sql) => sql.includes("FROM logical_sessions t WHERE t.parent_logical_session_id") ? (options.hasChildren ? { found: 1 } : null)
      : sql.includes("project_session_startup_operations") && options.activeStart ? { operation_id: "start:one" } : null,
    listWorkerSessionDeletionBlockingAssociations: () => options.associations ?? { artifacts: [] },
    getActiveWorktreeIntegrationJobForConflictWorkerSession: () => options.integrationJob ?? null,
    markWorkerSessionDeletion: (...args) => calls.push(["mark", ...args]),
    markWorkerSessionWorktreeRemoved: (...args) => {
      calls.push(["removed", ...args]);
      item = { ...item, deletion_worktree_removed_at: "now" };
    },
    finalizeWorkerSessionDeletion: (...args) => {
      calls.push(["finalize", ...args]);
      if (options.finalizeError) throw options.finalizeError;
      item = null;
      return { archivedSessionIds: [] };
    }
  };
  const inspection = options.inspection ?? { status: "none", worktree: null, blocker: null };
  const service = new TaskDeletionService({
    store:projectWorkspaceTestStore(store),
    authorize: async (input) => options.authorize ? options.authorize(input) : true,
    inspectWorktree: async () => inspection,
    removeWorktree: async (input) => {
      calls.push(["remove", input]);
      if (options.removeError) throw options.removeError;
      return { removed: true };
    },
    deleteSession: async (sessionId) => calls.push(["deleteSession", sessionId]),
    handleArtifacts: async (input) => {
      if ((input.artifacts ?? []).length > 0) calls.push(["artifacts", input.disposition]);
      return { disposition: input.disposition, artifactIds: (input.artifacts ?? []).map((item) => item.artifactId) };
    }
  });
  return { service, calls, getItem: () => item };
}

test("deletion preflight reports tracked, untracked, and unmerged risks separately", async () => {
  const { service } = fixture({
    inspection: {
      status: "available",
      blocker: "UNCOMMITTED_CHANGES",
      worktree: {
        worktreeId: "worktree:one", path: "/repo-one", branchName: "task/one",
        dirty: true, mergedIntoMain: false, aheadOfMain: 2,
        statusSummary: " M tracked.txt\n?? untracked.txt"
      }
    }
  });
  const plan = await service.inspect("session:worker-one");
  assert.equal(plan.status, "risky");
  assert.deepEqual(plan.risks.map((risk) => risk.code), [
    "UNCOMMITTED_CHANGES", "UNTRACKED_FILES", "NOT_MERGED_INTO_MAIN"
  ]);
  await assert.rejects(remove(service,"session:worker-one", { mode: "safe" }), { code: "TASK_DELETE_USER_CONFIRMATION_REQUIRED" });
});

test("authenticated force deletion with data loss acknowledged cleans before metadata", async () => {
  const { service, calls } = fixture({
    inspection: {
      status: "available", blocker: "NOT_MERGED_INTO_MAIN",
      repositoryId: "repository:one",
      worktree: {
        worktreeId: "worktree:one", path: "/repo-one", branchName: "task/one",
        dirty: false, mergedIntoMain: false, aheadOfMain: 1, statusSummary: ""
      }
    }
  });
  const result = await remove(service,"session:worker-one", {
    mode: "force", acknowledgeDataLoss: true
  }, { type: "user", id: "user:local-macos" });
  assert.equal(result.ok, true);
  assert.deepEqual(calls.map(([name]) => name), ["mark", "remove", "removed", "finalize"]);
});

test("metadata failure leaves an explicit retryable state after Worktree removal", async () => {
  const { service, calls, getItem } = fixture({
    inspection: {
      status: "available", blocker: null,
      worktree: {
        worktreeId: "worktree:one", path: "/repo-one", branchName: "task/one",
        dirty: false, mergedIntoMain: true, aheadOfMain: 0, statusSummary: ""
      }
    },
    finalizeError: Object.assign(new Error("database busy"), { code: "SQLITE_BUSY" })
  });
  await assert.rejects(
    remove(service,"session:worker-one", { mode: "safe" }),
    (error) => error.code === "SQLITE_BUSY" && error.message === "database busy"
  );
  assert.ok(getItem().deletion_worktree_removed_at);
  assert.equal(calls.at(-1)[0], "mark");
  assert.equal(calls.at(-1)[2], "delete_failed");
  const retryPlan = await service.inspect("session:worker-one");
  assert.equal(retryPlan.worktree, null);
  assert.equal(retryPlan.status, "safe");
});

test("main and shared Worktrees can never be force deleted", async () => {
  for (const blocker of ["MAIN_WORKTREE", "SHARED_WITH_ACTIVE_TASK"]) {
    const { service, calls } = fixture({
      inspection: {
        status: "available", blocker,
        worktree: {
          worktreeId: "worktree:one", path: "/repo", branchName: "main",
          isMain: blocker === "MAIN_WORKTREE", dirty: false, mergedIntoMain: true, aheadOfMain: 0, statusSummary: ""
        }
      }
    });
    await assert.rejects(
      remove(service,"session:worker-one", { mode: "force", acknowledgeDataLoss: true }),
      (error) => error.code === blocker
    );
    assert.equal(calls.some(([name]) => name === "remove"), false);
  }
});

test("manual conflict deletion cannot stop or cancel a live integration, even when keeping its worktree", async () => {
  const actor = { type: "user", id: "user:paired-device:mobile" };
  for (const [active, status, integrationJob] of [[true, "idle"], [false, "running"], [false, "idle", { id: "job", status: "paused" }]]) {
    const f = fixture({ task: { processing_source: "worktree_management", processing_job_id: "job" },
      associations: { conflict: { active } }, sessions: [{ id: "session:one", status }], integrationJob });
    f.service.stopSession = f.service.cancelIntegration = () => assert.fail("must not stop the merge");
    const plan = await f.service.inspect("session:worker-one", actor);
    assert.equal(plan.status, "blocked");
    assert.deepEqual(plan.blockers.map(b => [b.code, b.action]), [["CONFLICT_PROCESSING_ACTIVE", undefined]]);
    for (const deleteWorktree of [false, true]) {
      await assert.rejects(remove(f.service,"session:worker-one", { mode: "force", acknowledgeDataLoss: true,
        deleteWorktree, stopRunning: true, cancelIntegration: true }, actor), { code: "CONFLICT_PROCESSING_ACTIVE" });
    }
    assert.deepEqual(f.calls, []);
  }
});

test("a failed cleanup explains retention without overriding the current manual deletion risks", async () => {
  const actor = { type: "user", id: "user:paired-device:mobile" };
  const cleanup = { state: "blocked", code: "CONFLICT_CLEANUP_WORKTREE_CHANGED" };
  const f = fixture({ task: { processing_source: "child_reclamation" }, associations: { conflict: { active: false, cleanup } },
    inspection: { status: "available", worktree: { worktreeId: "tree:conflict", branchName: "integration/job",
      mergedIntoMain: true, dirty: true, statusSummary: " M local.txt" } } });
  const plan = await f.service.inspect("session:worker-one", actor);
  assert.deepEqual(plan.conflictCleanup, cleanup);
  assert.equal(plan.status, "risky");
  await assert.rejects(remove(f.service,"session:worker-one", { mode: "safe" }, actor),
    { code: "TASK_DELETE_USER_CONFIRMATION_REQUIRED" });
  assert.deepEqual(f.calls, []);
  assert.equal((await remove(f.service,"session:worker-one", { mode: "safe", deleteWorktree: false }, actor)).ok, true);
  assert.deepEqual(f.calls.map(([name]) => name), ["mark", "finalize"]);
});

test("an unfinished Worktree integration owns its conflict Task and Worktree", async () => {
  const { service, calls } = fixture({
    integrationJob: { id: "worktree_integration:one", status: "paused" },
    inspection: {
      status: "available",
      worktree: { worktreeId: "worktree:integration", branchName: "integration/one" }
    }
  });
  const plan = await service.inspect("session:worker-one");
  assert.equal(plan.status, "blocked");
  assert.equal(plan.blockers[0].code, "ACTIVE_WORKTREE_INTEGRATION_JOB");
  await assert.rejects(
    remove(service,"session:worker-one", { mode: "force", deleteWorktree: false }),
    (error) => error.code === "ACTIVE_WORKTREE_INTEGRATION_JOB"
  );
  assert.deepEqual(calls, []);
});

test("Task without a Worktree deletes metadata without unnecessary Git cleanup", async () => {
  const { service, calls } = fixture();
  const result = await remove(service,"session:worker-one", { mode: "safe" });
  assert.equal(result.ok, true);
  assert.deepEqual(calls.map(([name]) => name), ["mark", "finalize"]);
});

test("deletion validates and cleans Worktree before deleting Session history and metadata", async () => {
  const { service, calls } = fixture({
    sessions: [{ id: "session:one" }, { id: "session:two" }],
    inspection: {
      status: "available", blocker: null,
      worktree: {
        worktreeId: "worktree:one", path: "/repo-one", branchName: "task/one",
        dirty: false, mergedIntoMain: true, aheadOfMain: 0, statusSummary: ""
      }
    }
  });

  const plan = await service.inspect("session:worker-one");
  assert.equal(plan.associatedSessionCount, 2);
  const result = await remove(service,"session:worker-one", { mode: "safe" });

  assert.deepEqual(calls.map(([name]) => name), [
    "mark", "remove", "removed", "deleteSession", "deleteSession", "finalize"
  ]);
  assert.deepEqual(result.resources.deletedSessionIds, ["session:one", "session:two"]);
});

test("Session deletion failure stops before Worktree cleanup and remains retryable", async () => {
  const { service, calls, getItem } = fixture({ sessions: [{ id: "session:one" }] });
  service.deleteSession = async () => {
    throw Object.assign(new Error("provider unavailable"), { code: "PROVIDER_UNAVAILABLE" });
  };

  await assert.rejects(
    remove(service,"session:worker-one", { mode: "safe" }),
    (error) => error.code === "PROVIDER_UNAVAILABLE" && error.message === "provider unavailable"
  );
  assert.equal(getItem().deletion_worktree_removed_at, null);
  assert.deepEqual(calls.map(([name]) => name), ["mark", "mark"]);
});

test("missing and unauthorized Tasks return explicit errors before inspection or mutation", async () => {
  // Simulate a missing record with the same Store contract used in production.
  const missingService = new TaskDeletionService({
    store: projectWorkspaceTestStore({
      getWorkerSession: () => null,
      listSessionsByWorkerSession: () => [],
      listWorkerSessionDeletionBlockingAssociations: () => ({ artifacts: [] }),
      finalizeWorkerSessionDeletion: () => {}
    }),
    authorize: async () => true,
    inspectWorktree: async () => assert.fail("missing Task must not inspect a Worktree"),
    removeWorktree: async () => assert.fail("missing Task must not remove a Worktree"),
    deleteSession: async () => assert.fail("missing Task must not delete a Session"),
    handleArtifacts: async () => assert.fail("missing Task must not dispose Artifacts")
  });
  await assert.rejects(missingService.inspect("session:worker-missing"), (error) =>
    error.code === "TASK_NOT_FOUND" && error.statusCode === 404
  );

  const unauthorized = fixture({ authorize: async () => false });
  await assert.rejects(
    remove(unauthorized.service,"session:worker-one", { mode: "safe" }, { type: "agent", id: "agent:other" }),
    (error) => error.code === "TASK_DELETE_FORBIDDEN" && error.statusCode === 403
  );
  assert.deepEqual(unauthorized.calls, []);
});

test("bound Artifacts are exposed in the plan and use the selected deletion disposition", async () => {
  const { service, calls } = fixture({
    associations: {
      artifacts: [{ artifactId: "artifact:one", title: "Acceptance evidence" }]
    },
    inspection: {
      status: "available",
      worktree: {
        worktreeId: "worktree:one", branchName: "task/one", dirty: false,
        mergedIntoMain: true, aheadOfMain: 0, statusSummary: ""
      }
    }
  });
  const plan = await service.inspect("session:worker-one");
  assert.equal(plan.status, "safe");
  assert.deepEqual(plan.artifacts.map((artifact) => artifact.artifactId), ["artifact:one"]);
  await remove(service,"session:worker-one", { mode: "safe", artifactDisposition: "project" });
  assert.deepEqual(calls.map(([name]) => name), ["mark", "remove", "removed", "artifacts", "finalize"]);
  assert.deepEqual(calls.find(([name]) => name === "artifacts"), ["artifacts", "project"]);
});

test("retaining a Worktree bypasses Worktree-only risks and cleanup", async () => {
  const { service, calls } = fixture({
    inspection: {
      status: "available", blocker: "UNCOMMITTED_CHANGES", repositoryId: "repository:one",
      worktree: {
        worktreeId: "worktree:one", path: "/repo-one", branchName: "task/one",
        dirty: true, mergedIntoMain: false, aheadOfMain: 2, statusSummary: " M draft.txt"
      }
    }
  });
  const result = await remove(service,"session:worker-one", {
    mode: "safe", deleteWorktree: false, artifactDisposition: "retain"
  });
  assert.equal(result.ok, true);
  assert.equal(calls.some(([name]) => name === "remove"), false);
  assert.equal(calls.some(([name]) => name === "removed"), false);
});


test("an unconfirmed parent cannot discard Artifacts or child code through the raw service", async () => {
  const f = fixture({ task: { parent_logical_session_id: "session:worker-parent" }, associations: { artifacts: [{artifactId:"a"}] },
    inspection: { status:"available",worktree:{worktreeId:"w",path:"/new",branchName:"task/new",headOid:"new",mergedIntoMain:false,statusSummary:"?? unsaved"} } });
  await assert.rejects(remove(f.service,"session:worker-one", {artifactDisposition:"delete"}, {type:"parent_session",id:"logical:parent"}), {code:"TASK_DELETE_USER_CONFIRMATION_REQUIRED"});
  assert.equal(f.calls.length, 0);
});

test("explicit stop permission must settle a busy Session before Worktree removal", async () => {
  const sessions=[{id:"s",status:"running"}];
  const f=fixture({sessions});
  let stops=0;
  f.service.stopSession=async id=>{assert.equal(id,"s");stops++;sessions[0].status="idle";return {stopped:true};};
  await remove(f.service,"session:worker-one",{stopRunning:true});
  assert.equal(stops,1);
  const stuck=fixture({sessions:[{id:"s",status:"running"}]});
  stuck.service.stopSession=async()=>{};
  await assert.rejects(remove(stuck.service,"session:worker-one",{stopRunning:true}),{code:"SESSION_BUSY"});
  assert.equal(stuck.calls.some(([name])=>name==="remove"),false);
});

for(const blocker of ["WORKTREE_LOCKED","GIT_OPERATION_IN_PROGRESS","UNRESOLVED_CONFLICTS"]) test(`explicit deletion discards ${blocker} without requiring resolution`,async()=>{
  const f=fixture({inspection:{status:"available",blocker,worktree:{worktreeId:"w",branchName:"task/test",mergedIntoMain:false}}});
  assert.equal((await remove(f.service,"session:worker-one",{mode:"force",acknowledgeDataLoss:true},{type:"user",id:"user:local-macos"})).ok,true);
  assert.equal(f.calls.find(([name])=>name==="remove")[1].force,true);
});

test("integration blockers expose the exact occupying job and cancellation action",async()=>{
  const f=fixture({integrationJob:{id:"job:one",status:"running",phase:"merging"}});
  f.service.cancelIntegration=async()=>({id:"job:one",status:"running"});
  const plan=await f.service.inspect("session:worker-one");
  assert.deepEqual({id:plan.blockers[0].jobId,phase:plan.blockers[0].phase,action:plan.blockers[0].action,canResolve:plan.blockers[0].canResolve},
    {id:"job:one",phase:"merging",action:"cancelIntegration",canResolve:true});
  await assert.rejects(remove(f.service,"session:worker-one",{cancelIntegration:true}),{code:"ACTIVE_WORKTREE_INTEGRATION_JOB"});
  assert.equal(f.calls.some(([name])=>name==="remove"),false);
});


test("failed deletion retains the dispatch fence", () => {
  const store = { getWorkerSession: () => ({ deletion_status: "delete_failed" }) };
  assert.equal(taskLifecycleDispatchBlocker(store, { logicalSession: { workerSessionId: "session:worker-one" } }).reason, "TASK_DELETION_IN_PROGRESS");
});

test("detached background work blocks even when the Session turn is complete", async () => {
  const f = fixture({ inspection: { status: "available", worktree: { path: "/project", worktreeId: "tree", mergedIntoMain: true } } });
  let stopped = false;
  f.service.backgroundProject = {
    inspect: async () => ({ processes: stopped ? [] : [{ pid: 123 }], owners:[{pid:123,kernelStartTime:"start"}],canStop:true }),
    stop: async () => { stopped = true; }, cancelWakeups: () => {}
  };
  assert.equal((await f.service.inspect("session:worker-one")).blockers[0].code, "TASK_BACKGROUND_WORK_RUNNING");
  await assert.rejects(remove(f.service,"session:worker-one"), { code: "TASK_BACKGROUND_WORK_RUNNING" });
  assert.equal((await remove(f.service,"session:worker-one", { stopRunning: true })).ok, true);
});

test("confirmed user cleanup uses the live dedicated directory even with an empty or stale process list", async t => {
  const path = await realpath(await mkdtemp(join(tmpdir(), "corptie-user-delete-")));
  t.after(() => rm(path, {recursive:true, force:true}));
  const directory = directoryKey(await deletionDirectoryIdentity(path));
  const id = "session:worker-one";
  for (const scenario of ["empty","stale","replaced","shared","no-stop"]) {
    const f = fixture();
    const events = [];
    const store = f.service.store;
    const begin = store.beginAuthorizedWorkerSessionDeletion;
    store.beginAuthorizedWorkerSessionDeletion = (worker, input) => begin(worker, { ...input,
      target: { workerSessionId:id, worktreeId:"tree", sessionIds:[], artifactIds:[], path,
        directory:scenario === "replaced" ? "other" : directory, processKeys:scenario === "empty" || scenario === "no-stop" ? [] : ["42@old@hash"] }
    });
    store.readWorkerSessionDeletionRecoveryScope = async () => {
      if (scenario === "shared") throw Object.assign(new Error("shared"), {code:"SHARED_WITH_ACTIVE_TASK"});
      return {source:{path}};
    };
    f.service.backgroundProject = {
      cancelWakeups() {}, releaseManaged() { events.push("release"); }, stop:assert.fail,
      async stopOccupants(targetPath, check) { assert.equal(targetPath,path); await check(); events.push("stop"); }
    };
    const result = remove(f.service, id, {selection:{}, stopRunning:scenario !== "no-stop"},
      {type:"user",id:scenario === "empty" ? "user:paired-device:phone" : "user:local-macos"});
    if (scenario === "replaced" || scenario === "shared") {
      await assert.rejects(result, {code:scenario === "shared" ? "SHARED_WITH_ACTIVE_TASK" : "TASK_DELETE_SCOPE_INVALID"});
      assert.deepEqual(events, ["release"]);
      assert.ok(!f.calls.some(([name]) => name === "remove"));
    } else {
      assert.equal((await result).ok,true);
      assert.deepEqual(events, scenario === "no-stop" ? ["release"] : ["release","stop"]);
    }
  }
});

test("conflict cleanup uses the live destination even when recovery recorded no resolution head", async t => {
  const path = await realpath(await mkdtemp(join(tmpdir(), "corptie-conflict-destination-")));
  t.after(() => rm(path, {recursive:true, force:true}));
  const job = { status: "completed", details: {
    conflictAutomation: { workspaceId: "tree", workspaceBranch: "integration/one" },
    plan: { targetWorktreeId: "goal", items: [{ mergeStatus: "recovered", mergeMainHead: "earlier" }] }
  } };
  const worktree = { worktreeId: "tree", headOid: "merged", path,
    branchName: "integration/one", dirty: false, mergedIntoMain: true };
  const f = fixture({ sessions: [{ id: "resolver", status: "complete" }] });
  f.service.store.getWorktreeIntegrationJob = () => job;
  f.service.inspectWorktree = async (_id, _operation, snapshot) => {
    assert.equal(snapshot.conflictJob, job);
    return { status: "available", worktree };
  };
  assert.equal((await remove(f.service,"session:worker-one", { deleteWorktree: true }, { type: "conflict_cleanup", id: "job" })).ok, true);
  assert.deepEqual(f.calls.filter(([name]) => name === "deleteSession"), [["deleteSession", "resolver"]]);
  assert.equal(f.calls.filter(([name]) => name === "remove").length, 1);
});

test("recorded conflict steps cannot override a changed, dirty, locked or unmerged checkout", async () => {
  for (const change of [{ branchName: "other" }, { worktreeId: "other" }, { dirty: true },
    { isLocked: true }, { mergedIntoMain: false }, { mergedIntoMain: undefined }]) {
    const f = fixture({ inspection: { status: "available", worktree: { worktreeId: "tree", headOid: "merged",
      branchName: "integration/one", dirty: false, mergedIntoMain: true, ...change } } });
    f.service.store.getWorktreeIntegrationJob = () => ({ status: "completed", details: {
      conflictAutomation: { workspaceId: "tree", workspaceBranch: "integration/one" },
      plan: { targetWorktreeId: "goal", items: [{ resolutionHead: "merged", mergeMainHead: "parent", mergeStatus: "completed" }] }
    } });
    await assert.rejects(remove(f.service,"session:worker-one", { deleteWorktree: true }, { type: "conflict_cleanup", id: "job" }),
      { code: "CONFLICT_CLEANUP_WORKTREE_CHANGED" });
    assert.deepEqual(f.calls, []);
  }
});

test("conflict cleanup preserves borrowed tasks and only deletes the job's dedicated task", async () => {
  const job = {id:"worktree_integration:one",status:"completed",details:{conflictAutomation:{workerSessionId:"borrowed",sessionId:"session:dedicated",workspaceId:"wt:dedicated"}}};
  for (const id of ["borrowed","session:dedicated-worker"]) {
    const f = fixture({task:{id,processing_job_id:job.id,legacy_session_id:"session:dedicated",
      active_workspace_id:"wt:dedicated",processing_source:id==="borrowed"?null:"worktree_management"}});
    const requested = [];
    f.service.request = async (workerSessionId, options) => { assert.equal(options.stopRunning,false); requested.push(workerSessionId); return {operation:{state:"succeeded"}}; };
    job.details.conflictAutomation.workerSessionId = id;
    await f.service.requestConflictCleanup(job);
    assert.deepEqual(requested,id === "borrowed" ? [] : [id]);
  }
});

test("replaying queued cleanup resumes the same claim after write admission timeout", async () => {
  const { service } = fixture();
  const actor = { type: "startup_cleanup", id: "startup:one" };
  const operation = { workerSessionId: "session:worker-one", operationId: "deletion:one", state: "queued", input: { actor } };
  let claims = 0;
  service.store = {
    readFailedWorkerSessionDeletion: () => null,
    getWorkerSessionDeletionOperationByKey: () => operation,
    getWorkerSessionDeletionOperation: () => operation,
    claimWorkerSessionDeletionPass: () => {
      if (++claims === 1) throw Object.assign(new Error("queue timeout"), { code: "STORE_QUEUE_TIMEOUT", outcome: "not_submitted" });
      return { settled: { ...operation, state: "succeeded" } };
    }
  };
  await Promise.all([1, 2].map(() => service.request(operation.workerSessionId, { idempotencyKey: actor.id }, actor)));
  assert.equal((await service.inFlight.get(operation.operationId)).state, "succeeded");
  assert.equal(claims, 2);
});

test("only confirmed deletion releases managed processes before removing the Worktree", async () => {
  const f = fixture({ inspection: { status: "available", worktree: {
    worktreeId: "w", path: "/repo-one", mergedIntoMain: true
  } } });
  f.service.backgroundProject = {
    inspect: async () => ({ processes: [] }),
    cancelWakeups: async () => {},
    releaseManaged: async (workerSessionId, path) => f.calls.push(["release", workerSessionId, path])
  };
  await f.service.inspect("session:worker-one");
  assert.deepEqual(f.calls, []);
  await remove(f.service,"session:worker-one");
  assert.deepEqual(f.calls.find(([name]) => name === "release"), ["release", "session:worker-one", "/repo-one"]);
  assert.ok(f.calls.findIndex(([name]) => name === "release") < f.calls.findIndex(([name]) => name === "remove"));
});

test("unattended cleanup preserves dirty files without explicit user consent",async()=>{
  for (const [actor,options] of [[{type:"user"},{}],[{type:"user"},{mode:"force"}],
      [null,{mode:"force",acknowledgeDataLoss:true}],
      [{type:"user",id:"user:forged"},{mode:"force",acknowledgeDataLoss:true}],
      [{type:"child_delivery"},{mode:"force",acknowledgeDataLoss:true}]]) {
    const f=fixture({inspection:{status:"available",worktree:{worktreeId:"w",branchName:"feature",
      mergedIntoMain:true,dirty:true,statusSummary:"?? local.txt"}}});
    await assert.rejects(remove(f.service,"session:worker-one",options,actor),{code:"TASK_DELETE_USER_CONFIRMATION_REQUIRED"});
    assert.deepEqual(f.calls,[]);
  }
});

test("stopping a child checks parent and projection ownership before any effect", async () => {
  const id = "session:worker-one";
  const parent = {id:"session:parent", project_id:"project"};
  const child = {id, project_id:"project", parent_logical_session_id:parent.id};
  const f = fixture({task:child, sessions:[{id:"session:foreign", workerSessionId:"session:other"}]});
  f.service.store.getWorkerSession = key => key === id ? child : parent;
  f.service.cancelStartup = f.service.stopSession = assert.fail;
  await assert.rejects(f.service.stopChildExecution(id), {code:"TASK_DELETE_SCOPE_INVALID"});
  parent.project_id = "other";
  f.service.store.listSessionsByWorkerSession = assert.fail;
  await assert.rejects(f.service.stopChildExecution(id), {code:"TASK_DELETE_SCOPE_INVALID"});
});

test("keeping a shared checkout leaves its background processes running", async () => {
  const f = fixture({inspection:{status:"available",blocker:"SHARED_WITH_ACTIVE_TASK",
    worktree:{worktreeId:"tree",path:"/shared",mergedIntoMain:true}}});
  f.service.backgroundProject = {inspect:async () => ({processes:[{pid:1}],canStop:true}),
    cancelWakeups:async () => {}, releaseManaged:assert.fail, stop:assert.fail};
  await remove(f.service,"session:worker-one", {deleteWorktree:false,stopRunning:true});
  assert.deepEqual(f.calls.map(([name])=>name), ["mark","finalize"]);
});

test("confirmed discard does not re-evaluate file changes after releasing the same workspace", async () => {
  const worktree = {worktreeId:"tree", path:"/worker", branchName:"work", headOid:"first", mergedIntoMain:true};
  const f = fixture({inspection:{status:"available",worktree}});
  f.service.backgroundProject = {
    inspect: async () => ({processes:[]}), cancelWakeups: async () => {},
    releaseManaged: async () => { worktree.dirty = true; worktree.statusSummary = "?? new-draft"; }
  };
  let inspections = 0;
  f.service.inspectWorktree = async () => {
    inspections++;
    return {status:"available",worktree};
  };
  await remove(f.service,"session:worker-one", {mode:"force",acknowledgeDataLoss:true},
    {type:"user", id:"user:local-macos"});
  assert.equal(inspections,1);
  assert.equal(f.calls.find(([name])=>name==="remove")[1].force,true);
});

test("artifact disposition precedes detaching the runtime projection",async()=>{
  const f=fixture({sessions:[{id:"public"}],associations:{artifacts:[{artifactId:"a"}]}});
  await remove(f.service,"session:worker-one",{artifactDisposition:"project"});
  assert.deepEqual(f.calls.map(([name])=>name),["mark","artifacts","deleteSession","finalize"]);
});

test("only a claimed conflict checkout can stop current occupants, with the same scope on retry", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "corptie-conflict-occupants-")));
  t.after(() => rm(root, {recursive:true, force:true}));
  const actor = {type:"conflict_cleanup",id:"job"};
  const id = "session:worker-one";
  for (const mode of ["external","shared","replaced","unproven","unmerged","busy","retry","retryChanged"]) {
    const path = join(root, mode);
    await mkdir(path);
    const worktree = {path,worktreeId:"tree",headOid:"merged",branchName:"integration/one",
      mergedIntoMain:mode !== "unmerged",dirty:false};
    const f = fixture({inspection:{status:"available",worktree},
      sessions:[{id:"resolver",status:mode === "busy" ? "running" : "complete"}]});
    const store = f.service.store;
    store.getWorktreeIntegrationJob = () => ({id:"job",status:"completed",details:{
      conflictAutomation:{workspaceId:"tree",workspaceBranch:worktree.branchName}}});
    store.readWorkerSessionDeletionRecoveryScope = target => {
      assert.equal(target.path, path);
      if (mode === "shared") throw Object.assign(new Error("shared"),{code:"SHARED_WITH_ACTIVE_TASK"});
      return {source:worktree};
    };
    const retry = mode.startsWith("retry");
    const begin = store.beginAuthorizedWorkerSessionDeletion;
    store.beginAuthorizedWorkerSessionDeletion = (worker, input) => {
      const operation = begin(worker, input);
      if (retry) operation.attempt = 2;
      if (mode === "retryChanged") worktree.headOid = "different";
      return operation;
    };
    f.service.stopSession = assert.fail;
    f.service.backgroundProject = {
      inspect:assert.fail, releaseManaged:assert.fail, stop:assert.fail, cancelWakeups() {},
      async stopOccupants(directory, check) {
        assert.equal(directory,path);
        assert.equal(store.getWorkerSessionDeletionOperation().state,"running");
        if (mode === "replaced") {
          await rename(path, path + "-old");
          await mkdir(path);
        }
        await check();
        if (mode === "unproven") throw Object.assign(new Error("pid"),{code:"TASK_BACKGROUND_IDENTITY_UNPROVEN"});
        f.calls.push(["stop"]);
      }
    };
    const result = remove(f.service,id,{deleteWorktree:true,stopRunning:false},actor);
    const code = {shared:"SHARED_WITH_ACTIVE_TASK",replaced:"TASK_DELETE_SCOPE_INVALID",
      unproven:"TASK_BACKGROUND_IDENTITY_UNPROVEN",unmerged:"CONFLICT_CLEANUP_WORKTREE_CHANGED",
      busy:"SESSION_BUSY",retryChanged:"TASK_DELETE_SCOPE_INVALID"}[mode];
    if (code) {
      await assert.rejects(result, {code});
      assert.ok(!f.calls.some(([name]) => ["stop","remove","deleteSession"].includes(name)));
    } else {
      assert.equal((await result).ok,true);
      assert.deepEqual(f.calls.map(([name])=>name),["mark","stop","remove","removed","deleteSession","finalize"]);
    }
  }
});

test("cleanup recovery consults the original deletion before reporting preservation",async()=>{
  const f=fixture();
  f.service.store.getWorkerSession=()=>null;
  const job={id:"one",status:"completed",details:{conflictAutomation:{
    workerSessionId:"resolver",sessionId:"projection",workspaceId:"worktree"}}};
  const prior={state:"succeeded",workerSessionId:"resolver",operationId:"delete:one"};
  f.service.store.getWorkerSessionDeletionOperationByKey=(id,key)=>{
    assert.equal(id,"resolver");
    assert.equal(key,"conflict-cleanup:one");
    return prior;
  };
  assert.deepEqual(await f.service.requestConflictCleanup(job),prior);
  assert.deepEqual(f.calls,[]);
});
