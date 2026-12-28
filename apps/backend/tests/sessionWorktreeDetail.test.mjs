import test from "node:test";
import assert from "node:assert/strict";
import { createRepositoryWorktreeStatusReader } from "../src/application/repositoryWorktreeStatusReader.mjs";
import { GitWorkspaceManager } from "../src/runtime/gitWorkspaceManager.mjs";
import { rejectDevelopmentPreviewWrite } from "../src/application/backendHttpGuards.mjs";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

function fixture() {
  const logical = { logicalSessionId: "logical", legacySessionId: "session", repositoryId: "repo", activeWorkspaceId: "tree", activeBinding: { boundCwd: "/tree" } };
  const session = { id: "session", status: "completed", external: { cwd: "/not-the-tree" } };
  const tree = { worktreeId: "tree", path: "/tree", branchName: "task", isMain: false, availability: "available", dirty: false, aheadOfMain: 3, behindMain: 2, changedFiles: [], conflictFiles: [] };
  const main = { ...tree, worktreeId: "main", isMain: true, branchName: "develop" };
  let reads = 0;
  const latest = { value: null };
  const service = createRepositoryWorktreeStatusReader({ store: { getLogicalSession: () => logical,
    getLogicalSessionByLegacySessionId: () => logical, getSession: () => session,
    hasRunningWorktreeSession: id => { assert.equal(id, "tree"); return false; } },
    requireSessionReference: () => ({ sessionId: "session", logicalSessionId: "logical", metadata: { session } }),
    readLatestJob: () => latest.value,
    gitWorkspaces: { repositoryStatus: async id => { assert.equal(id, "logical"); reads++; return { mainWorktreeId: "main", worktrees: [tree, main] }; } } });
  return { service, logical, session, tree, main, latest, reads: () => reads };
}

test("Detail uses the persisted active Worktree and configured local main branch", async () => {
  const f = fixture();
  const result = await f.service.worktreeDetail("session");
  assert.equal(result.repositoryId, "repo");
  assert.equal(result.mainBranch, "develop");
  assert.equal(result.worktree.path, "/tree");
  assert.equal(result.worktree.aheadOfMain, 3);
  assert.equal(result.worktree.behindMain, 2);
  assert.equal(result.blockedReason, null);
  assert.equal(f.reads(), 1);
  f.tree.changedFiles = Array.from({ length: 200 }, (_, i) => `file-${i}.swift`);
  const bounded = await f.service.worktreeDetail("session");
  assert.equal(bounded.worktree.changedFileCount, 200);
  assert.equal(bounded.worktree.changedFiles.length, 20);
  f.latest.value = { id: "old", status: "canceled", plan: { items: [{ worktreeId: "tree" }] } };
  assert.equal((await f.service.worktreeDetail("session")).job, null);
  f.latest.value.status = "running";
  assert.equal((await f.service.worktreeDetail("session")).job.id, "old");
});

test("Session detail preserves independent Project and repository bindings", async () => {
  const { session, logical, service } = fixture();
  logical.repositoryId = "work:git-repository";
  session.projectId = "work:migrated-project";
  assert.equal((await service.worktreeDetail("session")).projectId, session.projectId);
  assert.equal((await service.worktreeDetail("session")).repositoryId, logical.repositoryId);
  session.projectId = null;
  assert.equal((await service.worktreeDetail("session")).projectId, null);
});

test("session card shows its linked target, hides stale jobs and keeps the saved route if the target is unavailable", async () => {
  const { logical, session, tree, main } = fixture();
  session.projectId = "work:release";
  const binding = { projectId: session.projectId, repositoryId: logical.repositoryId, worktreeId: "release",
    branchName: "release/2", revision: 3, status: "ready" };
  const target = { ...main, worktreeId: binding.worktreeId, branchName: binding.branchName, isMain: false };
  const service = createRepositoryWorktreeStatusReader({
    store: { getLogicalSession: () => logical, getProjectGitBinding: () => binding,
      getGitWorktree: () => tree, hasRunningWorktreeSession: () => false },
    requireSessionReference: () => ({ sessionId: session.id, logicalSessionId: logical.logicalSessionId, metadata: { session } }),
    readLatestJob: () => ({ id: "old", status: "running", plan: { items: [tree],
      projectGitBinding: { ...binding, revision: 1 } } }),
    gitWorkspaces: { sessionDetailInspection: async () => {
      if (binding.status === "unavailable") throw Object.assign(new Error(), { code: "PROJECT_GIT_BINDING_UNAVAILABLE" });
      return { mainWorktreeId: binding.worktreeId, projectGitBinding: binding, worktrees: [main, tree, target] };
    } }
  });
  const detail = await service.worktreeDetail(session.id);
  assert.equal(detail.job, null);
  assert.equal(detail.mainBranch, binding.branchName);
  assert.equal(detail.mainWorktreeId, binding.worktreeId);
  assert.equal(detail.blockedReason, null);
  logical.activeWorkspaceId = target.worktreeId;
  assert.equal((await service.worktreeDetail(session.id)).blockedReason, "MAIN_WORKTREE");
  logical.activeWorkspaceId = tree.worktreeId;
  binding.status = "unavailable";
  const unavailable = await service.worktreeDetail(session.id);
  assert.equal(unavailable.blockedReason, "WORKTREE_UNAVAILABLE");
  assert.equal(unavailable.mainBranch, binding.branchName);
  assert.equal(unavailable.worktree.path, tree.path);
  assert.equal(unavailable.worktree.behindMain, null);
});

test("unbound Sessions never guess a tree from a provider cwd", async () => {
  const f = fixture(); f.logical.activeWorkspaceId = null;
  assert.equal((await f.service.worktreeDetail("session")).attached, false);
  assert.equal(f.reads(), 0);
});

test("unsafe states disable operations without conflating dirty files and commit counts", async () => {
  const f = fixture();
  for (const [row, field, value, reason] of [[f.tree, "dirty", true, null],
    [f.main, "dirty", true, null], [f.tree, "operationState", "rebase", "GIT_OPERATION_IN_PROGRESS"],
    [f.main, "isLocked", true, null], [f.tree, "isDetached", true, "DETACHED_HEAD"],
    [f.tree, "availability", "missing", "WORKTREE_UNAVAILABLE"], [f.tree, "isMain", true, "MAIN_WORKTREE"]]) {
    const previous = row[field]; row[field] = value;
    assert.equal((await f.service.worktreeDetail("session")).blockedReason, reason);
    row[field] = previous;
  }
  f.session.status = "running";
  assert.equal((await f.service.worktreeDetail("session")).blockedReason, "SESSION_BUSY");
  f.session.status = "blocked";
  f.session.external.activeTurnId = "turn:waiting";
  assert.equal((await f.service.worktreeDetail("session")).blockedReason, null);
});

test("auto-follow reads only checkout state, without loading manual review details", async () => {
  const f = fixture();
  f.latest.value = { status: "paused", phase: "awaiting_commit_policy_resolution", plan: { items: [f.tree] } };
  const result = await f.service.worktreeDetail("session", { forAutoFollow: true });
  assert.equal(result.blockedReason, null);
  assert.equal(result.job, null);
  assert.equal(result.worktree.behindMain, 2);
  assert.equal((await f.service.worktreeDetail("session")).job.phase, "awaiting_commit_policy_resolution");
});

test("bounded Detail enrichment reads local Git markers and retains changed/conflict files", async t => {
  const directory = await mkdtemp(join(tmpdir(), "corptie-detail-git-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, "rebase-merge"));
  await mkdir(join(directory, "main-git"));
  const manager = new GitWorkspaceManager({ store: {} });
  manager.repositoryStatus = async () => ({ worktrees: [
    { path: "/tree", gitDirCanonicalPath: directory, availability: "available", statusSummary: "UU conflict.swift\n?? new.swift" },
    { path: "/main", gitDirCanonicalPath: join(directory,"main-git"), availability: "available", statusSummary: "" }
  ] });
  const calls = [];
  manager.gitOutput = async (path, args) => { calls.push([path, args]); return "conflict.swift\n"; };
  const result = await manager.sessionDetailInspection("logical");
  assert.equal(result.worktrees[0].operationState, "rebase");
  assert.deepEqual(result.worktrees[0].changedFiles, ["conflict.swift", "new.swift"]);
  assert.deepEqual(result.worktrees[0].conflictFiles, ["conflict.swift"]);
  assert.deepEqual(calls, [["/tree", ["diff", "--name-only", "--diff-filter=U"]]]);
  assert.equal(result.worktrees[1].operationState, null);

  calls.length = 0;
  manager.repositoryStatus = async () => ({ worktrees: [
    { path: "/main", gitDirCanonicalPath: join(directory,"main-git"), availability: "available", statusSummary: "UU conflict.swift" }
  ] });
  const unmerged = await manager.sessionDetailInspection("logical");
  assert.equal(unmerged.worktrees[0].operationState, "unmerged_index");
  assert.deepEqual(calls, [["/main", ["ls-files", "--unmerged"]], ["/main", ["diff", "--name-only", "--diff-filter=U"]]]);
});

test("Development can read the new projection but cannot mutate Git", () => {
  const options = { response: {}, developmentPreview: true, sendJson: () => {},
    url: new URL("http://localhost/sessions/session/worktree-detail") };
  assert.equal(rejectDevelopmentPreviewWrite({ ...options, request: { method: "GET" } }), false);
  assert.equal(rejectDevelopmentPreviewWrite({ ...options, request: { method: "POST" } }), true);
  assert.equal(rejectDevelopmentPreviewWrite({ ...options, request: { method: "GET" },
    url: new URL("http://localhost/worktree-management/repositories/repo/integration-plans") }), true);
});
