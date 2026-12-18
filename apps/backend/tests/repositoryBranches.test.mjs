import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, mkdtemp, realpath, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { GitWorkspaceManager } from "../src/runtime/gitWorkspaceManager.mjs";
import { RepositoryBranches } from "../src/runtime/repositoryBranches.mjs";
import { inspectGitWorkspace } from "../src/utils/gitWorktreeInventory.mjs";

const exec = promisify(execFile);
const git = async (cwd, ...args) => (await exec("git", ["-C", cwd, ...args], {
  env: { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.test", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.test" }
})).stdout.trim();

async function setup(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "corptie-branches-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, "repo"), remote = join(directory, "origin.git");
  await git(directory, "init", "--bare", "-b", "main", remote);
  await git(directory, "init", "-b", "main", root);
  await git(root, "commit", "--allow-empty", "-m", "base");
  await git(root, "remote", "add", "origin", remote);
  await git(root, "push", "-u", "origin", "main");
  const {repositoryId} = await inspectGitWorkspace(root);
  const store = { resolveWorkspacePath: () => root, upsertGitWorkspaceSnapshot: () => {} };
  const gitWorkspaces = new GitWorkspaceManager({store,taskWorktreesRoot:join(directory,"trees")});
  const service = new RepositoryBranches({store,gitWorkspaces});
  return { root, directory, remote, store, repositoryId, gitWorkspaces, compare: target => service.compareToTarget(repositoryId, target),
    list: options => service.list(repositoryId, options), perform: input => service.perform(repositoryId, input) };
}

function deletion(inventory, ...names) {
  const tip = name => ({ name, headOid: inventory.branches.find(row => row.name === name).headOid });
  return { action: "delete_merged", target: tip("main"), branches: names.map(tip) };
}

test("local main comparisons are independent of tracking refs and skip detached or unborn main", async t => {
  const { root, list, gitWorkspaces } = await setup(t);
  await git(root, "commit", "--allow-empty", "-m", "local");
  await git(root, "branch", "old");
  await git(root, "branch", "--set-upstream-to=origin/main", "old");
  await git(root, "switch", "-c", "pending");
  await git(root, "commit", "--allow-empty", "-m", "feature");
  await git(root, "switch", "main");
  await git(root, "commit", "--allow-empty", "-m", "main");
  const targetHeadOid = await git(root, "rev-parse", "HEAD");
  const calls = [];
  gitWorkspaces.execFile = (cmd, args, opts) => { calls.push(args); return exec(cmd, args, opts); };
  const inventory = await list();
  const old = inventory.branches.find(row => row.name === "old");
  assert.equal(old.ahead, 1);
  assert.equal(old.behind, 0);
  assert.deepEqual(old.mainComparison, { target: "main", targetHeadOid, ahead: 0, behind: 1 });
  assert.equal(old.canDeleteMerged, true);
  const pending = inventory.branches.find(row => row.name === "pending");
  assert.deepEqual(pending.mainComparison, { target: "main", targetHeadOid, ahead: 1, behind: 1 });
  assert.equal(pending.pendingIntegration, true);
  assert.equal(pending.canDeleteMerged, false);
  assert.equal(calls.filter(args => args.some(arg => arg.includes("ahead-behind"))).length, 1);
  assert.ok(!calls.some(args => args.includes("checkout") || args.includes("fetch") || args.includes("rev-list")));
  const readOnly = (await list({ readOnly: true })).branches.find(row => row.name === "old");
  assert.deepEqual(readOnly.mainComparison, old.mainComparison);
  assert.equal(readOnly.canDeleteMerged, false);
  gitWorkspaces.execFile = (cmd, args, opts) => args.some(arg => arg.includes("ahead-behind"))
    ? Promise.reject(new Error("unknown field name")) : exec(cmd, args, opts);
  const legacy = (await list()).branches;
  assert.equal(legacy.find(row => row.name === "pending").pendingIntegration, true);
  assert.ok(legacy.every(row => !row.canDeleteMerged && !row.mainComparison));
  gitWorkspaces.execFile = exec;
  await git(root, "switch", "--detach");
  assert.ok((await list()).branches.every(row => !row.canDeleteMerged && !row.mainComparison));
  await git(root, "switch", "--orphan", "unborn");
  assert.ok((await list()).branches.every(row => !row.canDeleteMerged && !row.mainComparison));
});

test("batch cleanup removes only the reviewed merged local refs, preserving remote tips and files", async t => {
  const { root, list, perform, remote } = await setup(t);
  await git(root, "branch", "topic/一个");
  await git(root, "branch", "keep");
  await git(root, "branch", "topic/tracked");
  await git(root, "push", "-u", "origin", "topic/tracked");
  const remoteTip = await git(remote, "rev-parse", "topic/tracked");
  await git(root, "commit", "--allow-empty", "-m", "main");
  await git(root, "branch", "-f", "topic/tracked", "HEAD");
  await writeFile(join(root, "untracked.txt"), "keep me");
  const review = deletion(await list(), "topic/一个", "topic/tracked");
  assert.deepEqual(await perform(review), { deleted: ["topic/一个", "topic/tracked"], retainedSettings: [] });
  assert.deepEqual((await list()).branches.map(row => row.name), ["keep", "main"]);
  assert.equal(await git(remote, "rev-parse", "topic/tracked"), remoteTip);
  assert.equal(await git(root, "rev-parse", "origin/topic/tracked"), remoteTip);
  assert.equal(await readFile(join(root, "untracked.txt"), "utf8"), "keep me");
  assert.equal(await git(root, "rev-parse", "main"), review.target.headOid);
  await assert.rejects(git(root, "config", "--local", "--get", "branch.topic/tracked.remote"));
  await assert.rejects(perform(review), { code: "BRANCH_CHANGED" });
});

test("cleanup fails closed for protected, occupied, stale, malformed and unmerged selections", async t => {
  const { root, directory, store, list, perform } = await setup(t);
  for (const name of ["one", "two", "release", "parent"]) await git(root, "branch", name);
  await git(root, "branch", "--track", "child", "parent");
  await git(root, "switch", "-c", "pending");
  await git(root, "commit", "--allow-empty", "-m", "feature");
  await git(root, "switch", "main");
  const before = await list();
  const review = deletion(before, "one", "two");
  for (const branches of [[], [review.branches[0], review.branches[0]], [{ name: "one", headOid: "abc" }]]) {
    await assert.rejects(perform({ ...review, branches }), { code: "INVALID_BRANCH_ACTION" });
  }
  store.listProjectGitBindings = () => [{ projectId: "p", branchName: "release", worktreeId: "stale", status: "unavailable" }];
  const byName = new Map((await list()).branches.map(row => [row.name, row]));
  for (const protectedName of ["main", "parent", "release", "pending"]) {
    assert.ok(!byName.get(protectedName).canDeleteMerged);
    await assert.rejects(perform(deletion(before, "one", protectedName)), { code: "BRANCH_CHANGED" });
  }
  store.getLatestWorktreeIntegrationJob = () => ({ id: "running", status: "running" });
  await assert.rejects(perform(review), { code: "WORKTREE_BUSY" });
  store.getLatestWorktreeIntegrationJob = () => null;
  await git(root, "worktree", "add", join(directory, "second"), "two");
  await assert.rejects(perform(review), { code: "BRANCH_CHANGED" });
  await git(root, "worktree", "remove", join(directory, "second"));
  await git(root, "commit", "--allow-empty", "-m", "move target");
  await assert.rejects(perform(review), { code: "BRANCH_CHANGED" });
  const updated = deletion(await list(), "one", "two");
  await git(root, "branch", "-f", "two", "HEAD");
  await assert.rejects(perform(updated), { code: "BRANCH_CHANGED" });
  assert.equal(await git(root, "rev-parse", "one"), review.branches[0].headOid);
});

test("temporary detached HEAD during bisect or rebase cannot release a branch for cleanup", async t => {
  const { root, directory, list, perform } = await setup(t);
  for (const message of ["second", "third"]) await git(root, "commit", "--allow-empty", "-m", message);
  await git(root, "branch", "topic");
  await git(root, "branch", "sibling");
  const review = deletion(await list(), "topic", "sibling");
  const path = join(directory, "working");
  await git(root, "worktree", "add", path, "topic");
  await git(path, "bisect", "start", "HEAD", "HEAD~2");
  const during = (await list()).branches.find(row => row.name === "topic");
  assert.equal(during.worktreePath, null);
  assert.equal(during.canDeleteMerged, false);
  await assert.rejects(perform(review), { code: "BRANCH_CHANGED" });
  await git(path, "bisect", "reset");
  await git(path, "switch", "--detach");
  const rebase = join((await inspectGitWorkspace(path)).gitDirCanonicalPath, "rebase-merge");
  await mkdir(rebase);
  await writeFile(join(rebase, "head-name"), "refs/heads/topic\n");
  await writeFile(join(rebase, "update-refs"), "refs/heads/sibling\n" + review.target.headOid + "\n");
  assert.ok((await list()).branches.every(row => !row.canDeleteMerged));
  await assert.rejects(perform(review), { code: "BRANCH_CHANGED" });
});

test("a ref moving during the delete transaction preserves every selected branch", async t => {
  const { root, gitWorkspaces, list, perform } = await setup(t);
  await git(root, "branch", "one");
  await git(root, "branch", "two");
  await git(root, "commit", "--allow-empty", "-m", "main");
  const review = deletion(await list(), "one", "two");
  gitWorkspaces.execFile = (cmd, args, opts) => {
    if (args.includes("update-ref")) execFileSync("git", ["-C", root, "branch", "-f", "two", "HEAD"]);
    return exec(cmd, args, opts);
  };
  await assert.rejects(perform(review), { code: "BRANCH_GIT_FAILED" });
  assert.equal(await git(root, "rev-parse", "one"), review.branches[0].headOid);
  assert.equal(await git(root, "rev-parse", "two"), review.target.headOid);
});

test("branch integration state uses each owning project's maintenance tip and protects unavailable refs", async t => {
  const { root, directory, store, repositoryId, list, perform } = await setup(t);
  const release = join(directory, "release"), feature = join(directory, "feature");
  await git(root, "worktree", "add", "-b", "release", release);
  await git(release, "commit", "--allow-empty", "-m", "release only");
  await git(root, "worktree", "add", "-b", "feature", feature, "release");
  const maintenance = await inspectGitWorkspace(release);
  const source = await inspectGitWorkspace(feature);
  const binding = { projectId: "work:release", repositoryId, worktreeId: maintenance.worktreeId,
    branchName: "release", revision: 1, status: "ready" };
  store.listProjectGitBindings = () => [binding];
  store.listGitWorktrees = () => [{ ...maintenance, branchName: "release" }, { ...source, branchName: "feature" }];
  store.getWorktreeProjectId = () => binding.projectId;
  const pending = async name => (await list()).branches.find(row => row.name === name).pendingIntegration;
  assert.equal(await pending("release"), false);
  assert.equal(await pending("feature"), false);
  await git(feature, "commit", "--allow-empty", "-m", "unmerged");
  assert.equal(await pending("feature"), true);
  binding.status = "unavailable";
  await assert.rejects(perform({ action: "checkout", branch: "release" }), { code: "PROJECT_GIT_BINDING_UNAVAILABLE" });
});

test("branch inventory and remote operations preserve a checkout-free branch through publish, divergence, retirement and upstream selection", async t => {
  const { root, directory, remote, list, perform } = await setup(t);
  const name = "feature/topic";
  await git(root, "branch", name);
  const branch = async () => (await list()).branches.find(branch => branch.name === name);
  assert.equal((await branch()).status, "no_upstream");
  assert.equal((await branch()).worktreePath, null);
  await assert.rejects(perform({ action: "push", branch: name, remote: "/tmp/not-configured" }), {code: "INVALID_REMOTE"});
  await perform({action: "push", branch: name, remote: "origin"});
  assert.equal((await branch()).upstream, "origin/" + name);
  const peer = join(directory, "peer");
  await git(directory, "clone", "--branch", name, remote, peer);
  await git(peer, "commit", "--allow-empty", "-m", "remote change");
  await git(peer, "push");
  await perform({action: "fetch", branch: name, remote: "origin"});
  assert.equal((await branch()).status, "behind");
  assert.equal((await branch()).behind, 1);
  assert.ok((await list()).lastFetchAt);
  const originalMain = await git(root, "rev-parse", "HEAD");
  await perform({action: "pull", branch: name});
  assert.equal(await git(root, "rev-parse", name), await git(peer, "rev-parse", "HEAD"));
  assert.equal(await git(root, "rev-parse", "HEAD"), originalMain);
  assert.equal((await branch()).pendingIntegration, true);
  // An upstream behind this checkout-free branch is already integrated.
  await perform({action:"set_upstream", branch:name, upstream:"origin/main"});
  const beforeNoOp = await git(root, "rev-parse", name);
  await perform({action:"pull", branch:name});
  assert.equal(await git(root, "rev-parse", name), beforeNoOp);
  await perform({action:"set_upstream", branch:name, upstream:"origin/" + name});
  const checkouts = await Promise.all(Array.from({length: 2}, () => perform({ action: "checkout", branch: name })));
  assert.ok(checkouts[0].worktreeId);
  assert.deepEqual(checkouts[0], checkouts[1]);
  const path = (await branch()).worktreePath;
  await git(path, "commit", "--allow-empty", "-m", "local change");
  assert.equal((await branch()).status, "ahead");
  await git(peer, "commit", "--allow-empty", "-m", "another remote change");
  await git(peer, "push");
  await perform({action:"fetch", branch:name, remote:"origin"});
  assert.equal((await branch()).status, "diverged");
  const originalLocal = await git(path, "rev-parse", "HEAD");
  const originalRemote = await git(remote, "rev-parse", name);
  await assert.rejects(perform({action:"push", branch:name}));
  assert.equal(await git(remote, "rev-parse", name), originalRemote);
  await assert.rejects(perform({action:"pull", branch:name}));
  assert.equal(await git(path, "rev-parse", "HEAD"), originalLocal);
  await writeFile(join(path, "user.txt"), "preserve");
  await assert.rejects(perform({action:"pull", branch:name}), {code:"BRANCH_GIT_FAILED"});
  assert.equal(await git(path, "rev-parse", "HEAD"), originalLocal);
  assert.equal(await readFile(join(path, "user.txt"), "utf8"), "preserve");
  await git(peer, "push", "origin", "--delete", name);
  await perform({action:"fetch", branch:name, remote:"origin"});
  assert.equal((await branch()).status, "gone");
  assert.equal((await branch()).upstreamGone, true);
  const mirror = join(directory, "new-remote.git");
  await git(directory, "init", "--bare", mirror);
  await git(root, "remote", "add", "second", mirror);
  await perform({action:"push", branch:name, remote:"second"});
  assert.equal((await branch()).upstream, "second/" + name);
  assert.equal(await git(mirror,"rev-parse",name), originalLocal);
  await assert.rejects(perform({action:"set_upstream", branch:name, upstream:"--help"}), {code:"INVALID_UPSTREAM"});
  await perform({action:"set_upstream", branch:name, upstream:"origin/main"});
  assert.equal((await branch()).upstream, "origin/main");
  assert.equal((await branch()).status, "ahead");
});

test("source comparison follows the selected local target, including checkout-free branches", async t => {
  const {root, compare, store} = await setup(t);
  await git(root, "branch", "release/old");
  await git(root, "commit", "--allow-empty", "-m", "advance");
  assert.deepEqual(await compare("main"), [
    {name:"main", ahead:0, behind:0}, {name:"release/old", ahead:0, behind:1}
  ]);
  assert.deepEqual(await compare("release/old"), [
    {name:"main", ahead:1, behind:0}, {name:"release/old", ahead:0, behind:0}
  ]);
  store.listProjectGitBindings = () => [{ branchName: "release/old", status: "unavailable" }];
  assert.equal((await compare("main")).find(branch => branch.name === "release/old").isProjectMaintenance, true);
  await assert.rejects(compare("HEAD"), {code:"BRANCH_NOT_FOUND"});
});
