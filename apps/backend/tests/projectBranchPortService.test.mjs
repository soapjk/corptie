import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { ProjectBranchPortService } from "../src/application/projectBranchPortService.mjs";
import { inspectGitWorkspace, listGitWorktrees } from "../src/utils/gitWorktreeInventory.mjs";

const run = promisify(execFile);
const git = async (path, ...args) => (await run("git", ["-C", path, ...args])).stdout.trimEnd();
const head = path => git(path, "rev-parse", "HEAD");
const success = { schemaVersion: 1, ok: true };
const submit = (input, preview) => ({ ...input, previewId: preview.previewId, requestId: randomUUID() });

async function commit(path, file, subject) {
  await writeFile(join(path, file), subject + "\n");
  await git(path, "add", "--", file);
  await git(path, "commit", "-m", subject);
  return head(path);
}

async function snapshot(path) {
  return Promise.all([
    git(path, "worktree", "list", "--porcelain", "-z"),
    git(path, "for-each-ref", "--format=%(refname) %(objectname)"),
    git(path, "status", "--porcelain=v1", "-z"),
    git(path, "diff", "--binary"), git(path, "diff", "--cached", "--binary")
  ]);
}

async function fixture(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "corptie-port-test-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, "source"), target = join(dir, "release");
  await git(dir, "init", "-b", "main", source);
  await git(source, "config", "user.name", "Port Tests");
  await git(source, "config", "user.email", "test@example.test");
  const base = await commit(source, "common.js", "common");
  await git(source, "worktree", "add", "-b", "release/1", target);
  const from = await inspectGitWorkspace(source);
  const to = await inspectGitWorkspace(target);
  const { repositoryId } = from;
  const input = { principal: "user:local", projectId: "source", sourceBranch: "main",
    targetBranch: "release/1", mode: "merge" };
  const bindings = [
    { projectId: "source", repositoryId, worktreeId: from.worktreeId, branchName: "main", status: "ready", revision: 1 },
    { projectId: "release", repositoryId, worktreeId: to.worktreeId, branchName: "release/1", status: "ready", revision: 2 }
  ];
  const owners = new Map(), jobs = new Map(), states = new Map();
  const store = {
    getProject: async id => ({ id, status: "active" }),
    getProjectGitBinding: async id => bindings.find(row => row.projectId === id),
    listProjectGitBindings: async id => bindings.filter(row => row.repositoryId === id),
    getGitWorktree: async (id, repo) => [from, to].find(row => row.worktreeId === id && row.repositoryId === repo),
    getWorktreeProjectId: async id => owners.get(id) ?? null,
    listWorktreeIntegrationJobsForWorktree: async (repo, id) => {
      assert.equal(repo, repositoryId);
      return jobs.get(id) ?? [];
    },
    getRuntimeState: async key => states.get(key) ?? null,
    setRuntimeState: async (key, value) => states.set(key, structuredClone(value))
  };
  return { dir, source, target, from, to, input, bindings, owners, jobs, base, store,
    service: new ProjectBranchPortService({ store }) };
}

test("merge previews only incoming paths and advances just the other project's branch once", async t => {
  const { source, target, input, service, store } = await fixture(t);
  const beforeTarget = await commit(target, "release.js", "release only");
  const beforeSource = await commit(source, "version.js", "ship v2");
  await writeFile(join(source, "common.js"), "staged");
  await git(source, "add", "--", "common.js");
  await writeFile(join(source, "common.js"), "unstaged");
  await git(source, "branch", "other-version");
  const before = await snapshot(source);
  const preview = await service.preview(input);
  assert.deepEqual(preview, { schemaVersion: 1, previewId: preview.previewId,
    commits: [{ oid: beforeSource, subject: "ship v2" }], files: ["version.js"] });
  assert.deepEqual(await snapshot(source), before);
  const request = submit(input, preview);
  const first = service.execute(request);
  const concurrent = new ProjectBranchPortService({ store }).execute(request);
  assert.deepEqual(await Promise.all([first, concurrent]), [success, success]);
  const result = await head(target);
  assert.equal(await git(target, "log", "-1", "--format=%P"), beforeTarget + " " + beforeSource);
  assert.equal(await readFile(join(target, "version.js"), "utf8"), "ship v2\n");
  assert.equal(await readFile(join(target, "common.js"), "utf8"), "common\n");
  assert.equal(await git(target, "status", "--porcelain"), "");
  assert.equal(await head(source), beforeSource);
  assert.equal(await git(source, "rev-parse", "other-version"), beforeSource);
  assert.deepEqual((await snapshot(source)).slice(2), before.slice(2));
  assert.deepEqual(await new ProjectBranchPortService({ store }).execute(request), success);
  assert.equal(await head(target), result);
  await assert.rejects(service.execute({ ...request, principal: "device:another" }), { code: "PORT_REQUEST_REUSED" });
  await assert.rejects(service.execute({ ...request, previewId: "changed" }), { code: "PORT_REQUEST_REUSED" });
  assert.deepEqual((await service.preview(input)).commits, []);
  assert.equal((await listGitWorktrees(source)).length, 2);
});

test("task cherry-pick requires a second preview, validates membership and preserves the selected order", async t => {
  const { dir, source, target, input, service, owners, base } = await fixture(t);
  const task = join(dir, "task");
  await git(source, "worktree", "add", "-b", "task/backport", task);
  const { worktreeId } = await inspectGitWorkspace(task);
  const a = await commit(task, "first.js", "first");
  const b = await commit(task, "skip.js", "skip");
  const c = await commit(task, "last\nfile.js", "last");
  const targetOnly = await commit(target, "local.js", "release patch");
  const outside = await commit(source, "other.js", "unrelated");
  await writeFile(join(task, "draft.js"), "uncommitted");
  const pick = { ...input, mode: "cherry-pick", sourceBranch: "task/backport" };
  await assert.rejects(service.preview(pick), { code: "PORT_SOURCE_FORBIDDEN", statusCode: 403 });
  owners.set(worktreeId, "release");
  await assert.rejects(service.preview(pick), { code: "PORT_SOURCE_FORBIDDEN" });
  owners.set(worktreeId, "source");
  const choices = await service.preview(pick);
  assert.deepEqual(choices.commits.map(item => item.oid), [a, b, c]);
  assert.deepEqual(choices.files, []);
  await assert.rejects(service.execute(submit(pick, choices)), { code: "PORT_PREVIEW_REQUIRED" });
  for (const id of [base, targetOnly, outside]) {
    await assert.rejects(service.preview({ ...pick, commits: [id] }), { code: "PORT_COMMIT_INVALID" });
  }
  for (const commits of [[a, a], [a.slice(0, 7)], ["HEAD"], ["--all"], a]) {
    await assert.rejects(service.preview({ ...pick, commits }), { code: "PORT_COMMITS_INVALID" });
  }
  const selected = { ...pick, commits: [c, a] };
  await assert.rejects(service.execute(submit(selected, choices)), { code: "PORT_PREVIEW_STALE" });
  const preview = await service.preview(selected);
  assert.deepEqual(preview.commits.map(item => item.oid), [c, a]);
  assert.deepEqual(preview.files, ["first.js", "last\nfile.js"]);
  await assert.rejects(service.execute(submit({ ...pick, commits: [a, c] }, preview)), { code: "PORT_PREVIEW_STALE" });
  assert.deepEqual(await service.execute(submit(selected, preview)), success);
  assert.equal(await git(target, "log", "--reverse", "--format=%s", targetOnly + "..HEAD"), "last\nfirst");
  assert.equal(await git(target, "ls-files", "--", "skip.js", "draft.js", "other.js"), "");
  assert.equal(await readFile(join(task, "draft.js"), "utf8"), "uncommitted");
  assert.equal(await head(task), c);
  assert.equal(await head(source), outside);
  assert.equal((await listGitWorktrees(source)).length, 3);
});

test("refuses ambiguous, inactive, foreign, task-owned and mismatched maintenance targets", async t => {
  const { source, input, service, store, from, to, owners, bindings } = await fixture(t);
  await git(source, "branch", "unbound");
  await assert.rejects(service.preview({ ...input, principal: "" }), { statusCode: 401 });
  for (const change of [{ mode: "rebase" }, { sourceBranch: "--all" }, { targetBranch: "main" },
    { sourceBranch: "refs/heads/main" }, { commits: ["HEAD"] }]) {
    await assert.rejects(service.preview({ ...input, ...change }), { statusCode: 400 });
  }
  await assert.rejects(service.preview({ ...input, targetBranch: "unbound" }), { code: "PORT_TARGET_UNAVAILABLE" });
  owners.set(to.worktreeId, "other");
  await assert.rejects(service.preview(input), { code: "PORT_TARGET_FORBIDDEN" });
  owners.clear();
  const original = { ...bindings[1] };
  for (const override of [{ repositoryId: "foreign" }, { status: "unavailable" },
    { projectId: "source" }, { worktreeId: from.worktreeId }]) {
    bindings[1] = { ...original, ...override };
    await assert.rejects(service.preview(input), { code: "PORT_TARGET_UNAVAILABLE" });
  }
  bindings[1] = original;
  bindings.push({ ...original, projectId: "second-owner" });
  await assert.rejects(service.preview(input), { code: "PORT_TARGET_UNAVAILABLE" });
  bindings.pop();
  store.getProject = async () => ({ status: "archived" });
  await assert.rejects(service.preview(input), { code: "PORT_TARGET_UNAVAILABLE" });
  store.getProject = async () => ({ status: "active" });
  store.getGitWorktree = async () => from;
  await assert.rejects(service.preview(input), { code: "PORT_PREVIEW_STALE" });
});

test("preview binds the principal, both binding revisions and both branch tips", async t => {
  const { source, target, input, service, bindings, base } = await fixture(t);
  await commit(source, "version.js", "ready");
  const preview = await service.preview(input);
  const stale = request => assert.rejects(service.execute(request), { code: "PORT_PREVIEW_STALE" });
  await stale(submit({ ...input, principal: "device:other" }, preview));
  for (const row of bindings) {
    row.revision++;
    await stale(submit(input, preview));
    row.revision--;
  }
  await commit(source, "later.js", "advance source");
  await stale(submit(input, preview));
  assert.equal(await head(target), base);
  const refreshed = await service.preview(input);
  const advanced = await commit(target, "local.js", "advance destination");
  await stale(submit(input, refreshed));
  assert.equal(await head(target), advanced);
});

test("rejects active jobs, unfinished Git operations and staged, unstaged or untracked destination edits", async t => {
  const { source, target, input, service, from, to, jobs, store, base } = await fixture(t);
  await commit(source, "fix.js", "fix");
  const preview = await service.preview(input);
  const attempt = code => assert.rejects(service.execute(submit(input, preview)), { code, statusCode: 409 });
  for (const tree of [from, to]) {
    jobs.set(tree.worktreeId, [{ status: "paused" }]);
    await attempt("REPOSITORY_BUSY");
    jobs.clear();
  }
  store.hasBusyWorktreeSession = async id => id === to.worktreeId;
  await attempt("REPOSITORY_BUSY");
  store.hasBusyWorktreeSession = async () => false;
  for (const [name, code] of [["CHERRY_PICK_HEAD", "GIT_OPERATION_IN_PROGRESS"], ["index.lock", "WORKTREE_LOCKED"]]) {
    const path = join(to.gitDirCanonicalPath, name);
    await writeFile(path, base + "\n", { flag: "wx" });
    await attempt(code);
    assert.equal(await readFile(path, "utf8"), base + "\n");
    await unlink(path);
  }
  await git(target, "config", "merge.autoStash", "true");
  await writeFile(join(target, "notes.js"), "draft");
  await attempt("PORT_TARGET_DIRTY");
  await git(target, "add", "--", "notes.js");
  await attempt("PORT_TARGET_DIRTY");
  await writeFile(join(target, "notes.js"), "draft edited");
  const before = await snapshot(target);
  await attempt("PORT_TARGET_DIRTY");
  assert.deepEqual(await snapshot(target), before);
});

test("conflicted merge and later pick leave no partial result, stash, temporary branch or extra checkout", async t => {
  const { source, target, input, service } = await fixture(t);
  const a = await commit(source, "part.js", "first step");
  const b = await commit(source, "common.js", "source edit");
  await commit(target, "common.js", "other edit");
  const beforeTarget = await snapshot(target), beforeSource = await snapshot(source);
  await assert.rejects(service.preview(input), { code: "MERGE_CONFLICT", statusCode: 409, message: /common\.js/u });
  await assert.rejects(service.preview({ ...input, mode: "cherry-pick", commits: [a, b] }),
    { code: "CHERRY_PICK_CONFLICT", statusCode: 409 });
  assert.deepEqual(await snapshot(target), beforeTarget);
  assert.deepEqual(await snapshot(source), beforeSource);
});

test("the reviewed conflict can be canceled, resolved per file and continued without applying earlier steps twice", async t => {
  const { source, target, input, service, store } = await fixture(t);
  const a = await commit(source, "part.js", "first step");
  const b = await commit(source, "common.js", "source edit");
  await commit(target, "common.js", "target edit");
  const before = await snapshot(target);
  const pick = { ...input, mode:"cherry-pick", commits:[a,b], resolutions:[] };
  const conflict = await service.preview(pick);
  assert.equal(conflict.conflicts[0].file, "common.js");
  assert.equal(conflict.conflicts[0].step, b);
  await assert.rejects(service.execute(submit(pick,conflict)), {code:"PORT_PREVIEW_STALE"});
  // Dismissing an unresolved preview simply drops its choices.
  assert.deepEqual(await snapshot(target), before);
  assert.deepEqual((await service.preview(pick)).conflicts, conflict.conflicts);
  const {key} = conflict.conflicts[0];
  await assert.rejects(service.preview({...pick,resolutions:[{key,side:"neither"}]}), {code:"PORT_RESOLUTIONS_INVALID"});
  const selected = {...pick,resolutions:[{key,side:"source"}]};
  const preview = await service.preview(selected);
  assert.match(preview.patch, /\+source edit/u);
  assert.deepEqual(await snapshot(target),before);
  const request = submit(selected,preview);
  assert.deepEqual(await service.execute(request), success);
  assert.deepEqual(await service.execute(request), success);
  assert.equal(await readFile(join(target,"common.js"),"utf8"),"source edit\n");
  assert.equal(await git(target,"rev-list","--count","HEAD"),"4");
  const receipt = await store.getRuntimeState("project-branch-port:v1:request:" +
    createHash("sha256").update(JSON.stringify(request.requestId)).digest("hex"));
  assert.deepEqual(receipt.applied.map(pair=>pair.source), [a,b]);
  assert.equal(receipt.applied[1].result,await head(target));
});

test("each cherry-pick must pass the destination's exact Artifact gate, even for an intermediate file", async t => {
  const { source, target, input, service, store } = await fixture(t);
  const a = await commit(source, "plain.js", "first step");
  const b = await commit(source, "notes.md", "release notes");
  await git(source, "rm", "--", "notes.md");
  await git(source, "commit", "-m", "remove notes");
  const c = await head(source);
  const selected = { ...input, mode: "cherry-pick", commits: [a, b, c] };
  const preview = await service.preview(selected);
  assert.deepEqual(preview.files, ["plain.js"]);
  const before = await snapshot(target);
  await assert.rejects(service.execute(submit(selected, preview)), { code: "GIT_ARTIFACT_POLICY_REJECTED" });
  assert.deepEqual(await snapshot(target), before);
  const hash = createHash("sha256").update("release notes\n").digest("hex");
  store.artifactVerifyRepositoryPromotion = async fixed =>
    fixed.repositoryPath === target && fixed.path === "notes.md" && fixed.contentHash === hash;
  assert.deepEqual(await service.execute(submit(selected, preview)), success);
  assert.equal(await git(target, "ls-files", "--", "notes.md"), "");
  assert.equal(await git(target, "rev-list", "--count", "HEAD"), "4");
});

test("a job admitted during preparation blocks publication and identical retries reuse the prepared commit", async t => {
  const { source, target, input, service, to, jobs, store, base } = await fixture(t);
  await commit(source, "fix.js", "fix");
  const request = submit(input, await service.preview(input));
  const save = store.setRuntimeState;
  let prepared;
  store.setRuntimeState = async (key, value) => {
    if (value.state === "prepared") {
      prepared = value.head;
      jobs.set(to.worktreeId, [{ status: "queued" }]);
    }
    return save(key, value);
  };
  await assert.rejects(service.execute(request), { code: "REPOSITORY_BUSY" });
  assert.equal(await head(target), base);
  assert.equal(await git(target, "status", "--porcelain"), "");
  jobs.clear();
  assert.deepEqual(await new ProjectBranchPortService({ store }).execute(request), success);
  assert.equal(await head(target), prepared);
});

test("a target change after preparing the receipt invalidates the request without moving the new tip", async t => {
  const { source, target, input, service, store } = await fixture(t);
  await commit(source, "fix.js", "fix");
  const request = submit(input, await service.preview(input));
  const save = store.setRuntimeState;
  let other;
  store.setRuntimeState = async (key, value) => {
    if (value.state === "prepared") other = await commit(target, "other.js", "external change");
    return save(key, value);
  };
  await assert.rejects(service.execute(request), { code: "PORT_PREVIEW_STALE" });
  assert.equal(await head(target), other);
  assert.equal(await git(target, "status", "--porcelain"), "");
  assert.equal(await git(target, "ls-files", "--", "fix.js"), "");
});

test("ignored local files cannot be overwritten by a fast-forward", async t => {
  const { source, target, input, service, from, base } = await fixture(t);
  await commit(source, "settings.js", "incoming");
  const request = submit(input, await service.preview(input));
  await appendFile(join(from.commonGitDirCanonicalPath, "info", "exclude"), "\n/settings.js\n");
  await writeFile(join(target, "settings.js"), "private settings");
  await assert.rejects(service.execute(request), { code: "PORT_UPDATE_FAILED" });
  assert.equal(await readFile(join(target, "settings.js"), "utf8"), "private settings");
  assert.equal(await head(target), base);
  assert.equal(await git(target, "status", "--porcelain"), "");
});

test("a reference hook veto leaves the target index and checkout at the reviewed baseline", async t => {
  const { dir, source, target, input, service } = await fixture(t);
  await commit(source, "fix.js", "fix");
  const request = submit(input, await service.preview(input));
  const hooks = join(dir, "hooks");
  await mkdir(hooks);
  await writeFile(join(hooks, "reference-transaction"), [
    "#!/bin/sh",
    'if test "$1" = prepared && grep -q " refs/heads/release/1$"; then exit 1; fi',
    "exit 0", ""
  ].join("\n"), { mode: 0o755 });
  await git(source, "config", "core.hooksPath", hooks);
  const before = await snapshot(target);
  await assert.rejects(service.execute(request), { code: "PORT_UPDATE_FAILED" });
  assert.deepEqual(await snapshot(target), before);
});

test("retains unexpected checkout hook files instead of forcibly removing them", async t => {
  const { dir, source, target, input, service, base } = await fixture(t);
  await commit(source, "fix.js", "fix");
  const hooks = join(dir, "hooks");
  await mkdir(hooks);
  await writeFile(join(hooks, "post-checkout"), "#!/bin/sh\necho retained > hook-output\n", { mode: 0o755 });
  await git(source, "config", "core.hooksPath", hooks);
  await assert.rejects(service.preview(input), { code: "PORT_WORKTREE_RETAINED" });
  const scratch = (await listGitWorktrees(source)).find(row => row.isDetached);
  assert.ok(scratch);
  assert.equal(await readFile(join(scratch.path, "hook-output"), "utf8"), "retained\n");
  await unlink(join(scratch.path, "hook-output"));
  await git(source, "worktree", "remove", "--", scratch.path);
  await rmdir(dirname(scratch.path));
  assert.equal(await head(target), base);
});

test("recovers an interrupted completion receipt without reapplying changes after another target commit", async t => {
  const { source, target, input, service, store } = await fixture(t);
  const pick = { ...input, mode: "cherry-pick", commits: [await commit(source, "fix.js", "fix")] };
  const request = submit(pick, await service.preview(pick));
  const save = store.setRuntimeState;
  let interrupted = true;
  store.setRuntimeState = async (key, value) => {
    if (value.state === "completed" && interrupted) {
      interrupted = false;
      throw new Error("lost acknowledgement");
    }
    return save(key, value);
  };
  await assert.rejects(service.execute(request), { code: "PORT_RECEIPT_PENDING" });
  assert.equal(await readFile(join(target, "fix.js"), "utf8"), "fix\n");
  const later = await commit(target, "other.js", "later");
  assert.deepEqual(await new ProjectBranchPortService({ store }).execute(request), success);
  assert.equal(await head(target), later);
  assert.equal(await git(target, "rev-list", "--count", "HEAD"), "3");
});
