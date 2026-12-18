import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, realpath, rm, readFile, writeFile } from "node:fs/promises";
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
  return { root, directory, remote, store, repositoryId, compare: target => service.compareToTarget(repositoryId, target), list: () => service.list(repositoryId), perform: input => service.perform(repositoryId, input) };
}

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
