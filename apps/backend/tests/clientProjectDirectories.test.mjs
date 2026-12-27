import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, parse } from "node:path";
import test from "node:test";
import { browseProjectDirectory, projectDirectoryRoots, resolveProjectDirectory, saveProjectDirectoryRoots } from "../src/application/clientProjectDirectories.mjs";

test("project selection reveals only a verified main checkout allowed by the same directory grant", async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "corptie-project-worktrees-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const main = join(base, "main checkout"), linked = join(base, "linked");
  const nested = join(main, "nested");
  await mkdir(nested, { recursive: true });
  const git = (...args) => execFileSync("git", ["-C", main, ...args], { stdio: "pipe" });
  git("init", "-b", "feature");
  git("-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "--allow-empty", "-m", "initial");
  git("worktree", "add", "-b", "other", linked);
  const picker = { checkProjectRoot: true };
  const store = { getRuntimeState: () => ({ roots: [linked, nested] }) };
  const ssh = { sshWorkspace: true };
  assert.equal((await browseProjectDirectory(linked, store, ssh)).gitRestriction, undefined);
  assert.equal((await browseProjectDirectory(main, store, ssh, picker)).gitRestriction, undefined);
  assert.equal((await browseProjectDirectory(base, store, ssh, picker)).gitRestriction, undefined);
  for (const [path, kind] of [[linked, "linkedWorktree"], [nested, "subdirectory"]]) {
    const listing = await browseProjectDirectory(path, store, ssh, picker);
    assert.equal(listing.path, path, "suggestion must not change the selected directory");
    assert.deepEqual(listing.gitRestriction, path === linked ? undefined : { kind, mainPath: main });
    assert.deepEqual((await browseProjectDirectory(path, store, {}, picker)).gitRestriction, { kind });
  }
  await assert.rejects(browseProjectDirectory(main, store, {}, picker), { code: "DIRECTORY_OUTSIDE_ROOT" });
  const unavailable = join(base, "invalid");
  await mkdir(unavailable);
  await writeFile(join(unavailable, ".git"), "gitdir: missing");
  assert.equal((await browseProjectDirectory(unavailable, store, ssh, picker)).path, unavailable);
});

test("browse and select an unregistered directory within the host's configured root", async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "corptie-project-picker-")));
  const root = join(base, "projects");
  const repo = join(root, "repo");
  await mkdir(repo, { recursive: true });
  await writeFile(join(root, "file"), "");
  await symlink(base, join(root, "outside"));
  const previous = process.env.CORPTIE_PROJECT_DIRECTORY_ROOT;
  t.after(async () => {
    if (previous === undefined) delete process.env.CORPTIE_PROJECT_DIRECTORY_ROOT;
    else process.env.CORPTIE_PROJECT_DIRECTORY_ROOT = previous;
    await rm(base, { recursive: true, force: true });
  });
  delete process.env.CORPTIE_PROJECT_DIRECTORY_ROOT;
  assert.deepEqual(await projectDirectoryRoots(), [homedir()]);
  const values = new Map();
  const store = { getRuntimeState: key => values.get(key), setRuntimeState: (key, value) => values.set(key, value) };
  await saveProjectDirectoryRoots(store, [repo, root, repo], () => {});
  assert.deepEqual(await projectDirectoryRoots(store), [repo, root]);
  assert.equal((await browseProjectDirectory(undefined, store)).path, repo);
  await assert.rejects(saveProjectDirectoryRoots(store, [base], () => { throw new Error("revoked"); }));
  assert.deepEqual(await projectDirectoryRoots(store), [repo, root]);
  process.env.CORPTIE_PROJECT_DIRECTORY_ROOT = root;
  assert.deepEqual(await browseProjectDirectory(), { schemaVersion: 1, path: root, parent: null, directories: ["repo"] });
  assert.deepEqual(await resolveProjectDirectory(repo), { path: repo, parent: root });
  await assert.rejects(resolveProjectDirectory(join(root, "outside")), { code: "DIRECTORY_OUTSIDE_ROOT" });
  await assert.rejects(resolveProjectDirectory(join(root, "file")), { code: "INVALID_DIRECTORY" });
});

test("SSH workspace browsing starts at home and follows accessible directories up to the filesystem root", async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "corptie-ssh-picker-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const workspace = join(base, "workspace");
  const other = join(base, "other");
  await mkdir(workspace);
  await mkdir(other);
  await symlink(other, join(workspace, "linked"));
  await symlink(join(base, "missing"), join(workspace, "broken"));
  await writeFile(join(workspace, "file"), "");
  const store = { getRuntimeState: () => assert.fail("SSH must not load the shared directory allowlist") };
  const identity = { sshWorkspace: true };
  const home = await realpath(homedir());
  const root = parse(home).root;
  assert.deepEqual(await projectDirectoryRoots(store, identity), [root]);
  assert.equal((await resolveProjectDirectory(undefined, store, identity)).path, home);
  assert.equal((await resolveProjectDirectory(root, store, identity)).parent, null);
  assert.deepEqual(await browseProjectDirectory(workspace, store, identity),
    { schemaVersion: 1, path: workspace, parent: dirname(workspace), directories: ["linked"] });
  assert.equal((await resolveProjectDirectory(join(workspace, "linked"), store, identity)).path, other);
  await assert.rejects(browseProjectDirectory("workspace", store, identity), { code: "INVALID_DIRECTORY" });
  await assert.rejects(browseProjectDirectory(join(workspace, "file"), store, identity), { code: "INVALID_DIRECTORY" });
  await assert.rejects(browseProjectDirectory(join(workspace, "broken"), store, identity), { code: "DIRECTORY_UNAVAILABLE" });
  if (process.getuid?.() > 0) {
    await chmod(other, 0);
    try {
      await assert.rejects(browseProjectDirectory(other, store, identity), { code: "DIRECTORY_ACCESS_DENIED", status: 403 });
    } finally { await chmod(other, 0o700); }
  }
});

test("Windows Cloud directory decisions never inherit SSH, desktop or an expired grant", async () => {
  const cloud = {cloudWorkspace:true, pairedDevice:true};
  const store = {hostDirectories:{
    roots:["D:/ssh"], resolve:async () => ({path:"D:/ssh"}),
    cloud:{roots:["F:/shared"], resolve:async path => {
      if (path !== "F:/shared") throw Object.assign(Error("denied"), {code:"DIRECTORY_OUTSIDE_ROOT"});
      return {path};
    }}
  }};
  assert.deepEqual(await projectDirectoryRoots(store, cloud), ["F:/shared"]);
  assert.deepEqual(await resolveProjectDirectory("F:/shared", store, cloud), {path:"F:/shared"});
  assert.deepEqual(await projectDirectoryRoots(store, {sshWorkspace:true}), ["D:/ssh"]);
  await assert.rejects(resolveProjectDirectory("D:/ssh", store, cloud), {code:"DIRECTORY_OUTSIDE_ROOT"});
  store.hostDirectories.cloud = undefined;
  assert.deepEqual(await projectDirectoryRoots(store, cloud), []);
  await assert.rejects(resolveProjectDirectory("F:/shared", store, cloud), {code:"DIRECTORY_ACCESS_DENIED"});
});
