import assert from "node:assert/strict";
import test from "node:test";
import { ClientWorktreeManagementAPI } from "../src/application/clientWorktreeManagementAPI.mjs";

test("paired branch writes allow checkout and reviewed local cleanup only", async () => {
  const calls = [], events = [];
  const api = new ClientWorktreeManagementAPI({ worktrees: { repositoryBranches: {
    perform: async (...args) => { calls.push(args); return { deleted: ["old"] }; }
  } }, emit: (...args) => events.push(args) });
  const review = { action: "delete_merged", target: { name: "main", headOid: "a" }, branches: [{ name: "old", headOid: "b" }] };
  await api.branchAction("repo", { ...review, force: true, remote: "origin" });
  await api.branchAction("repo", { action: "checkout", branch: "kept" });
  assert.deepEqual(calls, [["repo", review], ["repo", { action: "checkout", branch: "kept" }]]);
  assert.equal(events[0][0], "WorktreeGitOperationChanged");
  assert.equal(events[0][1].action, "delete_merged");
  for (const action of ["push", "delete", "fetch", "pull", "set_upstream"]) {
    await assert.rejects(api.branchAction("repo", { action, branch: "old" }), { code: "INVALID_ACTION" });
  }
  assert.equal(calls.length, 2);
});

test("paired rollback and Git recovery share the desktop services and require exact targets", async () => {
  const calls = [];
  const preview = { job: { id: "job" }, rollback: { id: "review", targets: [] } };
  const api = new ClientWorktreeManagementAPI({ worktrees: {
    prepareRollback: async id => { calls.push(["preview", id]); return preview; },
    confirmRollback: async (id, input) => { calls.push(["rollback", id, input]); return { id, status: "canceled" }; },
    resumeRollbackReview: id => ({ id, status: "queued" }),
    handleWorktreeGitOperation: async (...args) => { calls.push(["git", ...args]); return { action: "abort" }; }
  } });
  assert.deepEqual(await api.jobAction("job", "cancel-preview", {}), preview);
  const input = { confirmed: true, reviewId: "review" };
  assert.equal((await api.jobAction("job", "rollback", input)).job.status, "canceled");
  assert.equal((await api.jobAction("job", "resume", {})).job.status, "queued");
  assert.equal((await api.workspaceAction("repo", "tree", "git-operation", { action: "abort", expectedHead: "head" })).result.action, "abort");
  assert.deepEqual(calls, [["preview", "job"], ["rollback", "job", input], ["git", "repo", "tree", { action: "abort", expectedHead: "head" }]]);
});

test("paired commit authority is server supplied, never upgraded by a request body",async()=>{
  let authority;
  const api=new ClientWorktreeManagementAPI({repositoryApplicationService:{runWorkspaceAction:async(_repo,_tree,_action,_input,context)=>{authority=context;return {};}}});
  await api.workspaceAction("repo","tree","commit",{authority:{kind:"local_user"}});
  assert.deepEqual(authority,{kind:"paired_device"});
});

test("paired local repair rejects override bodies and never returns host paths", async () => {
  const calls = [];
  const api = new ClientWorktreeManagementAPI({ worktrees: { async worktreeLocalState(...args) {
    calls.push(args);
    return { state: "conflict", scope: "worktreeLocal", code: "LOCAL_STATE_PATH_UNSAFE", message: "/private/host/path" };
  } } });
  assert.equal((await api.localState("repo", "tree")).state, "conflict");
  assert.equal(JSON.stringify(await api.localState("repo", "tree", {})).includes("/private"), false);
  assert.deepEqual(calls.map(item => item[2]), [{ repair: false }, { repair: true }]);
  for (const body of [[], { path: "/untrusted" }, { root: "/untrusted" }, false]) {
    await assert.rejects(api.localState("repo", "tree", body), { code: "INVALID_PROJECT_COMMAND" });
  }
  assert.equal(calls.length, 2);
});

test("paired Worktree facade uses repository services and a closed action allowlist", async () => {
  const calls = [];
  const api = new ClientWorktreeManagementAPI({
    worktrees: {
      repositories: async () => [{ id: "repo:one" }],
      repository: async (id, options) => ({ repository: { id }, inventory: { repositoryId: id, worktrees: [] }, latestJob: null, options }),
      worktreeGitHubPushStatus: async (repositoryId, worktreeId) => ({ repositoryId, worktreeId }),
      get: async id => ({ id }),
      preflight: async (repositoryId, input) => ({ id: "job:one", repositoryId, input }),
      createCandidate: async (repositoryId, input) => ({ id: "candidate:one", repositoryId, input }),
      startCandidate: async (repositoryId, input) => ({ id: "job:started", repositoryId, input }),
      deleteWorktree: async (repositoryId, worktreeId) => ({ repositoryId, worktreeId }),
      confirm: async (id, input) => ({ id, input }), cancel: async (id, input) => ({ id, input }),
      retry: async id => ({ id }), resolveConflictWithAgent: async id => ({ id }),
      prepareCommitPolicyResolution: async id => ({ id, phase: "prepared" }),
      resolveCommitPolicy: async (id, input) => ({ id, phase: "resolved", input }),
      resolveCommitPolicyResidue: async (id, input) => ({ id, phase: "residue-resolved", input })
    },
    repositoryApplicationService: {
      readDevelopmentService: async repositoryId => ({ repositoryId }),
      runWorkspaceAction: async (repositoryId, workspaceId, action, input) => {
        calls.push({ repositoryId, workspaceId, action, input }); return { result: { ok: true } };
      },
      runDevelopmentServiceAction: async (repositoryId, action, input) => ({ repositoryId, action, input })
    }
  });

  assert.deepEqual(await api.repositories(), { repositories: [{ id: "repo:one" }] });
  assert.equal((await api.job("job:one")).job.id, "job:one");
  assert.deepEqual(await api.repository("repo:one", { forceFresh: true }), {
    repository: { id: "repo:one" }, inventory: { repositoryId: "repo:one", worktrees: [] }, latestJob: null, options: { forceFresh: true }
  });
  assert.equal((await api.createPlan("repo:one", { operationType: "merge" })).job.id, "job:one");
  assert.equal((await api.createCandidate("repo:one", {})).candidate.id, "candidate:one");
  assert.equal((await api.startCandidate("repo:one", { idempotencyKey: "start:one" })).job.id, "job:started");
  assert.equal((await api.jobAction("job:one", "retry", {})).job.id, "job:one");
  assert.equal((await api.jobAction("job:one", "commit-policy-prepare", {})).job.phase, "prepared");
  assert.equal((await api.jobAction("job:one", "commit-policy-decisions", { decisions: [] })).job.phase, "resolved");
  assert.equal((await api.jobAction("job:one", "commit-policy-residue", { decisions: [] })).job.phase, "residue-resolved");
  assert.equal((await api.workspaceAction("repo:one", "tree:one", "synchronize", {})).result.ok, true);
  assert.deepEqual(calls, [{ repositoryId: "repo:one", workspaceId: "tree:one", action: "synchronize", input: {} }]);
  await assert.rejects(api.workspaceAction("repo:one", "tree:one", "arbitrary", {}), { code: "ROUTE_NOT_AVAILABLE" });
  await assert.rejects(api.developmentServiceAction("repo:one", "arbitrary", {}), { code: "ROUTE_NOT_AVAILABLE" });
  await assert.rejects(api.jobAction("job:one", "arbitrary", {}), { code: "ROUTE_NOT_AVAILABLE" });
});

test("device diff is scoped to both repository and Worktree and accepts a single relative path", async () => {
  const calls = [];
  const api = new ClientWorktreeManagementAPI({ worktrees: {
    repositories: async () => [{id:"repo"}],
    worktreeDiff: async (...args) => { calls.push(args); return {files:[]}; }
  }});
  assert.deepEqual(await api.repositories(), { repositories: [{id:"repo"}] });
  for (const file of [null, "dir/文档 + test.md"]) await api.diff("repo", "tree", file);
  for (const file of ["../outside", "/etc/file", "dir/../file", "x\0y", ""]) {
    await assert.rejects(api.diff("repo", "tree", file), {code:"INVALID_WORKTREE_PATH"});
  }
  assert.deepEqual(calls, [["repo","tree",null], ["repo","tree","dir/文档 + test.md"]]);
});
