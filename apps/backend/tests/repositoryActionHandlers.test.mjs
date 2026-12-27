import assert from "node:assert/strict";
import test from "node:test";
import { createRepositoryActionHandlers } from "../src/application/repositoryActionHandlers.mjs";

function fixture(overrides={}) {
  const calls = [];
  const workspace = { worktreeId: "tree", path: "/tree", availability: "available", dirty: true };
  const record = (name) => async (...args) => { calls.push([name, ...args]); return { ok: true }; };
  const handlers = createRepositoryActionHandlers({
    store: {
      getGitRepository: () => ({ id: "repository" }),
      listGitWorktrees: () => [{ isMain: true, availability: "available", path: "/main", canonicalPath: "/canonical", worktreeId: "main" }]
    },
    gitWorkspaces: {
      repositoryStatusForPath: async (...args) => { calls.push(["inspect", ...args]); return { worktrees: [workspace] }; },
      removeWorktreeForRepository: record("remove"),
      commitWorktreeChangesForRepository: record("commit"),
      mergeWorktreeIntoMainForRepository: record("merge")
    },
    projectToolsets: { inspect: async () => ({ configured: true }), run: record("run"), selectProfile: record("profile") },
    gitCommitProtection: { inspect: record("protectionInspect") },
    gitHubPushes: { pushBranch: record("push") },
    rebuildAndRestartRepositoryService: record("restart"),
    generateUnownedWorktreeCommitMessage: async () => "message",
    resolveRepositoryCommitProtection: record("protection"),
    ...overrides
  });
  return { calls, handlers, workspace, repository: { id: "repository", mainPath: "/main" } };
}

test("repository context resolves the available main worktree canonical path", async () => {
  const f = fixture();
  assert.deepEqual(await f.handlers.resolveRepositoryContext("repository"), {
    id: "repository", mainPath: "/canonical", mainWorkspaceId: "main", mainBranch: undefined, workspaceCount: 1
  });
});

test("commit preparation and commit share the Markdown policy service without routing through a merge Job",async()=>{
  const calls=[];
  const f=fixture({markdownCommitPolicy:{
    inspectCommitPolicy:async context=>{calls.push(["inspect",context]);return {schemaVersion:2,reviewId:"review:one",commitPolicyBlocker:{files:[]}};},
    commit:async(context,input,protection)=>{calls.push(["commit",context,input]);await protection();return {committed:true};}
  }});
  const prepared=await f.handlers.performRepositoryWorkspaceAction(f.repository,"tree","commit-prepare");
  assert.equal(prepared.schemaVersion,2);assert.equal(prepared.reviewId,"review:one");assert.ok(prepared.protection);
  const authority={kind:"paired_device"};
  await f.handlers.performRepositoryWorkspaceAction(f.repository,"tree","commit",{commitMessage:"mine",reviewId:"review:one"},authority);
  assert.deepEqual(calls[1][1].authority,authority);
  assert.deepEqual(f.calls.map(([name])=>name),["inspect","protectionInspect","inspect","protection"]);
});

test("repository-level initialization cannot bypass authenticated Project Session setup", async () => {
  const f = fixture();
  for (const action of ["initialize", "update"]) {
    await assert.rejects(f.handlers.performRepositoryDevelopmentServiceAction(f.repository, action), {
      code: "TOOLSET_PERMISSION_DENIED", statusCode: 403
    });
  }
  assert.deepEqual(f.calls, []);
});

test("workspace mutations require fresh target-worktree inspection and commit protection", async () => {
  const f = fixture();
  await f.handlers.performRepositoryWorkspaceAction(f.repository, "tree", "commit", { commitMessage: "commit" });
  assert.deepEqual(f.calls.map(([name]) => name), ["inspect", "protection", "commit"]);
  assert.equal(f.calls[0][3].forceFresh, true);
  assert.equal(f.calls[0][3].inspectionLevel, "session");
  assert.equal(f.calls[0][3].activeWorkspaceId, "tree");
  assert.equal(f.calls[2][1].sourceWorktreeId, "tree");
});

test("device synchronization rejects a moved worktree before mutation", async () => {
  const f = fixture();
  f.workspace.headOid = "new";
  f.workspace.dirty = false;
  await assert.rejects(f.handlers.performRepositoryWorkspaceAction(f.repository, "tree", "synchronize",
    { expectedBranchName: "topic", expectedHeadOid: "old" }, { kind: "paired_device" }), { code: "WORKTREE_HEAD_CHANGED" });
  assert.deepEqual(f.calls.map(([name]) => name), ["inspect"]);
});

test("deletion forwards explicit irreversible-operation acknowledgements", async () => {
  const f = fixture();
  await f.handlers.performRepositoryWorkspaceAction(f.repository, "tree", "delete", {
    deleteBranch: false, forceDeleteUnmerged: true, acknowledgeIrrecoverable: true
  });
  assert.deepEqual(f.calls[1], ["remove", {
    releaseOccupants: true, repositoryId: "repository", workingDirectory: "/main", sourceWorktreeId: "tree",
    deleteBranch: false, forceDeleteUnmerged: true, acknowledgeIrrecoverable: true
  }]);
});

test("unavailable workspaces are rejected before an operation is dispatched", async () => {
  const f = fixture();
  f.workspace.availability = "missing";
  await assert.rejects(f.handlers.performRepositoryWorkspaceAction(f.repository, "tree", "commit"), { code: "WORKSPACE_NOT_FOUND" });
  assert.deepEqual(f.calls.map(([name]) => name), ["inspect"]);
});
