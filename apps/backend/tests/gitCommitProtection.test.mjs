import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { GitCommitProtection, parseStatusPaths } from "../src/runtime/gitCommitProtection.mjs";

const execFileAsync = promisify(execFile);

test("protection and push status probes leave the live index untouched", async () => {
  const { GitHubPushManager } = await import("../src/runtime/gitHubPushManager.mjs");
  const fixture = await createRepository();
  try {
    const tracked = join(fixture.path, "tracked.js");
    await writeFile(tracked, "export const value = 1;\n");
    await execFileAsync("git", ["-C", fixture.path, "add", "tracked.js"]);
    const indexPath = join(fixture.path, ".git", "index");
    const before = await readFile(indexPath);
    // Dirty the stat cache without changing the staged blob.
    await writeFile(tracked, "export const value = 1;\n");
    const protection = new GitCommitProtection({ rules: [] });
    const push = new GitHubPushManager();
    await Promise.all([
      protection.runGit(fixture.path, ["status", "--porcelain"]),
      push.runGit(fixture.path, ["status", "--porcelain"])
    ]);
    assert.deepEqual(await readFile(indexPath), before);
  } finally { await fixture.close(); }
});
const rules = [
  { path: ".corptie", kind: "directory" },
  { path: "AGENTS.md", kind: "file", onlyWhenSymlink: true }
];

test("status parser preserves renamed source and destination paths", () => {
  assert.deepEqual(
    parseStatusPaths(" M file.txt\0R  new.txt\0old.txt\0?? .corptie/tool.sh\0"),
    [".corptie/tool.sh", "file.txt", "new.txt", "old.txt"]
  );
});

test("project-default ignored local Agent files require no additional decision", async () => {
  const fixture = await createRepository();
  const protection = new GitCommitProtection({ rules });
  try {
    await mkdir(join(fixture.path, ".corptie"));
    await writeFile(join(fixture.path, ".corptie", "restart.sh"), "#!/bin/sh\n");
    const inspection = await protection.inspect(fixture.path);
    assert.equal(inspection.requiresDecision, false);
    assert.deepEqual(inspection.protectedPaths, []);
  } finally {
    await fixture.close();
  }
});

test("directory rules also ignore a same-name local symlink", async () => {
  const fixture = await createRepository();
  const protection = new GitCommitProtection({ rules });
  const shared = await mkdtemp(join(tmpdir(), "corptie-shared-config-"));
  try {
    await symlink(shared, join(fixture.path, ".corptie"));
    const inspection = await protection.inspect(fixture.path);
    assert.deepEqual(inspection.protectedPaths, [".corptie"]);
    assert.deepEqual(inspection.suggestedIgnorePatterns, ["/.corptie"]);

    await protection.resolve(fixture.path, { decision: "ignore" });
    const ignored = await execFileAsync("git", ["-C", fixture.path, "check-ignore", ".corptie"]);
    assert.equal(ignored.stdout.trim(), ".corptie");
    assert.deepEqual((await protection.inspect(fixture.path)).protectedPaths, []);
  } finally {
    await fixture.close();
    await rm(shared, { recursive: true, force: true });
  }
});

test("tracked project instructions are allowed while a local symlink is protected", async () => {
  const fixture = await createRepository();
  const protection = new GitCommitProtection({ rules });
  try {
    await writeFile(join(fixture.path, "AGENTS.md"), "Project instructions\n");
    await git(fixture.path, ["add", "AGENTS.md"]);
    await git(fixture.path, ["commit", "-m", "Add project instructions"]);
    await writeFile(join(fixture.path, "AGENTS.md"), "Updated project instructions\n");
    assert.deepEqual((await protection.inspect(fixture.path)).protectedPaths, []);

    await rm(join(fixture.path, "AGENTS.md"));
    await git(fixture.path, ["rm", "AGENTS.md"]);
    await git(fixture.path, ["commit", "-m", "Remove project instructions"]);
    await writeFile(join(fixture.path, "shared.md"), "Local instructions\n");
    await symlink(join(fixture.path, "shared.md"), join(fixture.path, "AGENTS.md"));
    assert.deepEqual((await protection.inspect(fixture.path)).protectedPaths, ["AGENTS.md"]);
  } finally {
    await fixture.close();
  }
});

test("a local Agent symlink cannot be included as if it were a real project file", async () => {
  const fixture = await createRepository();
  const protection = new GitCommitProtection({ rules });
  try {
    await writeFile(join(fixture.path, "shared.md"), "Local instructions\n");
    await symlink(join(fixture.path, "shared.md"), join(fixture.path, "AGENTS.md"));
    const inspection = await protection.inspect(fixture.path);
    assert.deepEqual(inspection.localSymlinkPaths, ["AGENTS.md"]);
    await assert.rejects(
      () => protection.resolve(fixture.path, { decision: "include" }),
      (error) => error?.code === "GIT_LOCAL_AGENT_SYMLINK_NOT_COMMITTABLE"
    );
    await git(fixture.path, ["config", "--local", "corptie.privateFilesWarning", "false"]);
    await assert.rejects(
      () => protection.resolve(fixture.path),
      (error) => error?.code === "GIT_LOCAL_AGENT_SYMLINK_NOT_COMMITTABLE"
    );
  } finally {
    await fixture.close();
  }
});

test("do not remind preference is stored per repository", async () => {
  const fixture = await createRepository();
  const protection = new GitCommitProtection({ rules });
  try {
    await mkdir(join(fixture.path, ".corptie"));
    await writeFile(join(fixture.path, ".corptie", ".gitignore"), "*\n");
    await writeFile(join(fixture.path, ".corptie", "local.json"), "{}\n");
    await protection.resolve(fixture.path, { decision: "include", neverRemind: true });
    const inspection = await protection.inspect(fixture.path);
    assert.equal(inspection.warningEnabled, false);
    await assert.rejects(execFileAsync("git", ["-C", fixture.path, "config", "--local", "--get", "corptie.privateFilesWarning"]));
    assert.equal(JSON.parse(await readFile(join(fixture.path, ".corptie/git/private-files-warning-disabled.json"), "utf8")).disabled, true);
    assert.equal(inspection.requiresDecision, false);
    assert.deepEqual(inspection.protectedPaths, []);
  } finally {
    await fixture.close();
  }
});

async function createRepository() {
  const path = await mkdtemp(join(tmpdir(), "corptie-commit-protection-"));
  await git(path, ["init", "-b", "main"]);
  await writeFile(join(path, "README.md"), "initial\n");
  await git(path, ["add", "README.md"]);
  await git(path, ["commit", "-m", "Initial commit"]);
  return { path, close: () => rm(path, { recursive: true, force: true }) };
}

async function git(cwd, arguments_) {
  await execFileAsync("git", ["-C", cwd, ...arguments_], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Corptie Tests",
      GIT_AUTHOR_EMAIL: "tests@corptie.local",
      GIT_COMMITTER_NAME: "Corptie Tests",
      GIT_COMMITTER_EMAIL: "tests@corptie.local"
    }
  });
}

test("commit review can ignore a protected directory or just the listed literal paths", async t => {
  for (const wholeDirectory of [true, false]) {
    const fixture = await createRepository();
    t.after(fixture.close);
    const dir = ".claude/skills";
    const existing = [dir + "/one", dir + "/two[1]"];
    const protection = new GitCommitProtection({rules:[{path:".claude", kind:"directory"}]});
    await mkdir(join(fixture.path, dir), {recursive:true});
    for (const path of existing) await symlink("../local", join(fixture.path, path));
    assert.equal((await protection.inspect(fixture.path)).ignoreDirectory, dir);
    await assert.rejects(protection.resolve(fixture.path, {decision:"ignore_directory:.claude"}));
    await protection.resolve(fixture.path, {decision:wholeDirectory ? "ignore_directory:" + dir : "ignore_listed"});
    await writeFile(join(fixture.path, dir, "two1"), "new");
    await writeFile(join(fixture.path, ".claude", "settings.json"), "{}");
    assert.deepEqual((await protection.inspect(fixture.path)).protectedPaths,
      wholeDirectory ? [".claude/settings.json"] : [".claude/settings.json", dir + "/two1"]);
    await git(fixture.path, ["add", "-f", dir + "/two1"]);
    assert.equal((await protection.inspect(fixture.path)).ignoreDirectory, undefined);
  }
});
