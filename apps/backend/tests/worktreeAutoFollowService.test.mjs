import { projectWorkspaceTestStore } from "./helpers/projectWorkspaceTestStore.mjs";
import { authorizeWorktreeAutoFollow, changeWorktreeAutoFollow } from "../src/store/worktreeAutoFollowDomain.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { WorktreeAutoFollowService } from "../src/application/worktreeAutoFollowService.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { ClientInspectorAPI } from "../src/application/clientInspectorAPI.mjs";
import { handleSessionGitHttpRequest } from "../src/application/sessionGitHttpApi.mjs";
import { GitWorkspaceManager } from "../src/runtime/gitWorkspaceManager.mjs";

function fixture() {
  let persisted = null, reads = 0, heads = 0, count = 0;
  const logical = { logicalSessionId: "logical", legacySessionId: "session", repositoryId: "repo", activeWorkspaceId: "tree", activeBinding: { boundCwd: "/tree" } };
  const session = { id: "session", status: "completed", archived: false };
  const source = { worktreeId: "tree", branchName: "feature", path: "/tree", isMain: false,
    dirty: false, availability: "available", behindMain: 2 };
  const main = { worktreeId: "main", branchName: "develop", path: "/main", isMain: true, dirty: false };
  const detail = { attached: true, repositoryId: "repo", mainWorktreeId: "main", mainBranch: "develop", blockedReason: null, worktree: source };
  const jobs = new Map(), calls = [], events = [];
  const store = { getRuntimeState: () => structuredClone(persisted), setRuntimeState: (_key, value) => { persisted = structuredClone(value); },
    getLogicalSessionByLegacySessionId: () => logical, getLogicalSession: () => logical,
    getSession: () => session, getWorkerSession: () => null, getGitWorktree: id => id === "main" ? main : source,
    listWorktreeIntegrationJobs: () => [...jobs.values()] };
  Object.assign(store, {
    authorizeWorktreeAutoFollow(job) { return authorizeWorktreeAutoFollow(this, job); },
    changeWorktreeAutoFollow(...args) { return changeWorktreeAutoFollow(this, ...args); },
    getSessionReferenceData(id) {
      const logical = this.getLogicalSessionByLegacySessionId(id) ?? this.getLogicalSession(id);
      return logical ? {logical, session:this.getSession(logical.legacySessionId)} : null;
    },
    readAutoFollowDraftId(repo, id, revision) {
      return this.listWorktreeIntegrationJobs(repo).find(job => job.details?.automaticFollow?.worktreeId === id
        && job.details.automaticFollow.revision === revision && job.status === "awaiting_confirmation")?.id;
    }
  });
  const jobService = {
    executionOwner: id => [...jobs.values()].find(job => job.status === "running"
      && job.details?.plan?.items.some(item => item.worktreeId === id))?.id,
    preflight: async (repo, options) => {
      calls.push(["preflight", repo, options]);
      const job = { id: `job-${++count}`, repositoryId: repo, status: "awaiting_confirmation", planFingerprint: "proof",
        automaticFollow: options.automaticFollow, details: { automaticFollow: options.automaticFollow },
        plan: { operationType: "sync", targetWorktreeId: "main", blockingRisks: [], items: [source, main].map(row => ({ ...row, commitStatus: "not_needed" })) } };
      jobs.set(job.id, job); return job;
    },
    confirm: async (id, input) => { calls.push(["confirm", id, input]); const job = jobs.get(id); job.status = "queued"; return job; },
    get: id => jobs.get(id), cancel: async id => { calls.push(["cancel", id]); jobs.get(id).status = "canceled"; }
  };
  const options = { store, readDetail: async () => { reads++; return structuredClone(detail); }, jobs: jobService,
    readHead: async path => { heads++; return path === "/main" ? "main-head" : "source-head"; }, onEvent: (...event) => events.push(event) };
  const service = new WorktreeAutoFollowService(options);
  const enable = () => service.set("session", { enabled: true, expectedWorktreeId: "tree" });
  return { service, enable, options, store, logical, session, source, main, detail, jobs, jobService, calls, events,
    reads: () => reads, heads: () => heads };
}

test("auto-follow cannot use the main worker identity from a delegated projection", async () => {
  const f = fixture();
  await f.enable();
  f.session.workerSessionId = "session:main";
  f.session.projectId = "project";
  f.store.getWorkerSession = id => ({id, project_id: f.session.projectId, legacy_session_id: f.session.id});
  await f.service.tick();
  assert.deepEqual(f.calls, []);
  assert.equal(f.heads(), 0);
});

test("default off performs no Git work and a persisted opt-in survives service recreation", async () => {
  const f = fixture();
  assert.equal((await f.service.state("tree")).enabled, false);
  await f.service.tick(); assert.equal(f.reads(), 0); assert.equal(f.heads(), 0);
  await f.enable();
  const restored = new WorktreeAutoFollowService(f.options);
  assert.equal((await restored.state("tree")).enabled, true);
  await restored.tick();
  assert.deepEqual(f.calls[0], ["preflight", "repo", { operationType: "one_way_sync", sourceWorktreeIds: ["tree"], targetWorktreeId: "main",
    automaticFollow: { worktreeId: "tree", revision: 1 } }]);
  assert.equal(f.calls[1][2].confirmed, true);
  assert.equal(f.calls[1][2].planFingerprint, "proof");
  assert.deepEqual(f.calls[1][2].commitProtectionDecisions, []);
  assert.equal((await restored.state("tree")).status, "running");
});

test("auto-follow invalidates cached tips and follows a verified rebind within the same project only", async () => {
  const f = fixture();
  const binding = { projectId: "work:one", repositoryId: "repo", worktreeId: "main",
    branchName: "develop", status: "ready", revision: 1 };
  f.session.projectId = f.detail.projectId = binding.projectId;
  f.store.getProjectGitBinding = () => binding;
  f.store.getWorktreeProjectId = () => binding.projectId;
  f.source.behindMain = 0;
  await f.enable();
  await f.service.tick();
  assert.equal((await f.service.state("tree")).status, "aligned");
  const release = { ...f.main, worktreeId: "release", branchName: "release/2", isMain: false };
  Object.assign(binding, { worktreeId: release.worktreeId, branchName: release.branchName, revision: 2 });
  f.store.getGitWorktree = id => id === "release" ? release : id === "tree" ? f.source : null;
  Object.assign(f.detail, { mainWorktreeId: release.worktreeId, mainBranch: release.branchName });
  f.source.behindMain = 2;
  await f.service.tick();
  assert.deepEqual(f.calls[0], ["preflight", "repo", { operationType: "one_way_sync", sourceWorktreeIds: ["tree"],
    projectId: "work:one", projectGitBinding: binding, targetWorktreeId: "release",
    automaticFollow: { worktreeId: "tree", revision: 2 } }]);
  f.jobs.get("job-1").status = "completed";
  f.session.projectId = "work:other";
  await f.service.tick();
  assert.equal((await f.service.state("tree")).reason, "WORKTREE_BINDING_CHANGED");
  assert.equal(f.calls.length, 2);
});

test("a sync canceled by a project rebind can resume without treating a manual cancellation as consent", async () => {
  const f = fixture();
  f.session.projectId = f.detail.projectId = "work:one";
  const binding = { projectId: "work:one", repositoryId: "repo", worktreeId: "main",
    branchName: "develop", revision: 1, status: "ready" };
  f.store.getProjectGitBinding = () => binding;
  await f.enable();
  await f.service.tick();
  Object.assign(f.jobs.get("job-1"), { status: "canceled", audit: [{ event: "project_binding_changed" }] });
  binding.revision++;
  await f.service.tick();
  assert.equal(f.calls[2][2].projectGitBinding.revision, 2);
  assert.equal(f.calls[2][2].automaticFollow.revision, 2);
  f.jobs.get("job-2").status = "canceled";
  await f.service.tick();
  assert.equal((await f.service.state("tree")).status, "paused");
  assert.equal(f.calls.length, 4);
});

test("unavailable maintenance binding does not fall back to the physical checkout", async () => {
  const f = fixture();
  f.session.projectId = f.detail.projectId = "work:one";
  const binding = { projectId: "work:one", repositoryId: "repo", worktreeId: "main",
    branchName: "develop", revision: 1, status: "ready" };
  f.store.getProjectGitBinding = () => binding;
  await f.enable();
  binding.status = "unavailable";
  await f.service.tick();
  assert.equal((await f.service.state("tree")).reason, "PROJECT_GIT_BINDING_UNAVAILABLE");
  assert.equal(f.heads(), 0);
  assert.deepEqual(f.calls, []);
});

test("SQLite persists opt-in through Store close and reopen", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "corptie-auto-follow-store-"));
  let store;
  try {
    const open = async () => {
      const next = new CorptieStore({ dbPath: join(dir, "db.sqlite"), configPath: join(dir, "config.json"), manageProcessEnvironment: false });
      await next.initialize({ resolveDataPath: false }); return next;
    };
    store = await open();
    const f = fixture(); f.options.store = { ...f.store,
      getRuntimeState: key => store.getRuntimeState(key), setRuntimeState: (key, value) => store.setRuntimeState(key, value) };
    const first = new WorktreeAutoFollowService(f.options);
    await first.set("session", { enabled: true, expectedWorktreeId: "tree" });
    store.close(); store = await open();
    assert.equal((await new WorktreeAutoFollowService(f.options).state("tree")).enabled, true);
  } finally { store?.close(); await rm(dir, { recursive: true, force: true }); }
});

test("actual active execution and Git operation wait then resume", async () => {
  for (const reason of ["SESSION_BUSY", "GIT_OPERATION_IN_PROGRESS", "DETACHED_HEAD", "WORKTREE_UNAVAILABLE"]) {
    const f = fixture(); await f.enable(); f.detail.blockedReason = reason;
    await f.service.tick(); assert.equal(f.calls.length, 0); assert.equal((await f.service.state("tree")).reason, reason);
    f.detail.blockedReason = null; await f.service.tick(); assert.equal(f.calls.filter(call => call[0] === "confirm").length, 1);
  }
});

test("a running Session that wins the write lock only defers that sync, never discards a conflict", async () => {
  const f = fixture();
  await f.enable();
  await f.service.tick();
  const first = f.jobs.get((await f.service.state("tree")).jobId);
  Object.assign(first, { status: "paused", phase: "awaiting_session_idle" });
  f.detail.blockedReason = "SESSION_BUSY";
  await f.service.tick();
  assert.equal((await f.service.state("tree")).reason, "SESSION_BUSY");
  assert.equal(first.status, "canceled");
  f.detail.blockedReason = null;
  await f.service.tick();
  const next = f.jobs.get((await f.service.state("tree")).jobId);
  assert.notEqual(next.id, first.id);
  Object.assign(next, { status: "paused", phase: "awaiting_session_idle" });
  next.plan.items[0].rebaseStarted = true;
  await f.service.tick();
  assert.equal(next.status, "paused");
  assert.equal((await f.service.state("tree")).reason, "AUTO_FOLLOW_NEEDS_ATTENTION");
});

test("an aligned source never waits on queue or Session activity", async () => {
  const f = fixture();
  f.source.behindMain = 0;
  f.detail.blockedReason = "SESSION_BUSY";
  await f.enable();
  await f.service.tick();
  assert.equal((await f.service.state("tree")).status, "aligned");
  assert.deepEqual(f.calls, []);
});

test("an aligned branch avoids full Git inspections until its tips change", async () => {
  const f = fixture(); f.source.behindMain = 0; await f.enable(); await f.service.tick();
  const reads = f.reads();
  await f.service.tick(); assert.equal(f.reads(), reads); assert.equal(f.calls.length, 0);
  assert.equal((await f.service.state("tree")).status, "aligned");
  f.service.readHead = async () => "new-main-head"; f.source.behindMain = 1;
  await f.service.tick(); assert.equal(f.calls[0][0], "preflight");
});

test("replacement binding, target branch changes and archived Sessions do not inherit authorization", async () => {
  for (const change of [f => f.logical.activeWorkspaceId = "replacement", f => f.main.branchName = "other",
    f => f.session.archived = true, f => f.logical.repositoryId = "other"]) {
    const f = fixture(); await f.enable(); change(f); await f.service.tick();
    assert.equal(f.calls.length, 0); assert.equal((await f.service.state("tree")).status, "paused");
  }
  const f = fixture();
  await assert.rejects(f.service.set("session", { enabled: true, expectedWorktreeId: "other" }), { code: "WORKTREE_STATE_CHANGED" });
  await assert.rejects(f.service.set("session", { enabled: "true", expectedWorktreeId: "tree" }), { code: "INVALID_AUTO_FOLLOW" });
});

test("a retired automatic job checks Git and does not restart a stopped sync", async () => {
  for (const [behind, status] of [[0, "aligned"], [2, "paused"]]) {
    const f = fixture();
    await f.enable();
    await f.service.tick();
    f.source.behindMain = behind;
    f.jobService.get = async () => { throw Object.assign(new Error("Retired"), { code: "INTEGRATION_JOB_NOT_FOUND" }); };
    f.jobs.clear();
    await f.service.tick();
    await f.service.tick();
    assert.equal((await f.service.state("tree")).jobId, null);
    assert.equal((await f.service.state("tree")).status, status);
    assert.equal(f.calls.length, 2);
  }
});

test("a conflict pauses indefinitely, never generates automatic recovery or duplicate jobs", async () => {
  const f = fixture(); await f.enable(); await f.service.tick();
  const id = (await f.service.state("tree")).jobId; f.jobs.get(id).status = "paused";
  const restored = new WorktreeAutoFollowService(f.options);
  for (let i = 0; i < 3; i++) await restored.tick();
  assert.equal(f.calls.length, 2); assert.equal((await restored.state("tree")).status, "paused");
  f.jobs.get(id).status = "completed"; f.source.behindMain = 0;
  await restored.tick(); assert.equal((await restored.state("tree")).status, "aligned");
});

test("re-enabling automatic follow releases a canceled predecessor but retains active conflicts", async () => {
  const f = fixture();
  await f.enable(); await f.service.tick();
  const oldId = (await f.service.state("tree")).jobId;
  f.jobs.get(oldId).status = "canceled";
  await f.service.tick();
  assert.equal((await f.service.state("tree")).status, "paused");
  await f.service.set("session", { enabled: false, expectedWorktreeId: "tree" });
  await f.enable();
  assert.equal((await f.service.state("tree")).jobId, null);
  await f.service.tick();
  const nextId = (await f.service.state("tree")).jobId;
  assert.notEqual(nextId, oldId);
  f.jobs.get(nextId).status = "paused";
  await f.service.set("session", { enabled: false, expectedWorktreeId: "tree" });
  await f.enable();
  assert.equal((await f.service.state("tree")).jobId, nextId);
});

test("turning off during preflight cancels the draft without confirm or rebase", async () => {
  const f = fixture(); await f.enable();
  const original = f.jobService.preflight;
  f.jobService.preflight = async (...args) => {
    const job = await original(...args);
    await f.service.set("session", { enabled: false, expectedWorktreeId: "tree" }); return job;
  };
  await f.service.tick();
  assert.deepEqual(f.calls.map(call => call[0]), ["preflight", "cancel"]);
  const heads = f.heads(); await f.service.tick(); assert.equal(f.heads(), heads);
});

test("actual blocked plans and route changes before confirmation cancel", async () => {
  for (const change of [job => job.plan.blockingRisks.push({ code: "CONFLICT" })]) {
    const f = fixture(); await f.enable(); const original = f.jobService.preflight;
    f.jobService.preflight = async (...args) => { const job = await original(...args); change(job); return job; };
    await f.service.tick(); assert.deepEqual(f.calls.map(call => call[0]), ["preflight", "cancel"]);
  }
  const f = fixture(); await f.enable(); const original = f.jobService.preflight;
  f.jobService.preflight = async (...args) => { const job = await original(...args); f.detail.blockedReason = "SESSION_BUSY"; return job; };
  await f.service.tick(); assert.deepEqual(f.calls.map(call => call[0]), ["preflight", "cancel"]);
});

test("only overlapping jobs defer automatic follow and concurrent checks coalesce", async () => {
  for (const treeId of ["unrelated", "tree", "main"]) {
    const f = fixture(); await f.enable();
    f.jobs.set("manual", { id: "manual", status: "running", details: { plan: { items: [{worktreeId:treeId}] } } });
    await Promise.all([f.service.tick(), f.service.tick()]);
    assert.equal(f.calls.filter(call=>call[0]==="confirm").length, treeId==="unrelated" ? 1 : 0);
    assert.equal(f.heads(), 2);
  }
});

test("parent baseline authorization follows actual relationships rather than hierarchy counters", async () => {
  const f=fixture();
  f.source.hierarchy={role:"child",rootWorkerSessionId:"session:worker-root",parentWorkerSessionId:"session:worker-parent",hierarchyRevision:1,bindingRevision:1,
    comparison:{worktreeId:"main",branchName:"develop",behind:2}};
  await f.enable();
  f.source.hierarchy.hierarchyRevision=9; f.source.hierarchy.bindingRevision=7;
  await f.service.tick();
  assert.equal(f.calls[0][2].taskScope.rootWorkerSessionId,"session:worker-parent");
  assert.equal(f.calls[0][2].taskScope.expectedHierarchyRevision,9);
  const job=f.jobs.get((await f.service.state("tree")).jobId);
  job.details.plan={...job.plan,taskScope:f.calls[0][2].taskScope};
  assert.equal(await f.service.authorizes(job),true);
});

test("restart discards only its own unconfirmed auto draft and creates a fresh safe plan", async () => {
  for (const recorded of [true, false]) {
    const f = fixture(); await f.enable();
    const draft = await f.jobService.preflight("repo", { automaticFollow: { worktreeId: "tree", revision: 1 } });
    if (recorded) await f.service.save("tree", { jobId: draft.id }, draft.details.automaticFollow.revision);
    const restored = new WorktreeAutoFollowService(f.options);
    await restored.tick();
    assert.equal(f.jobs.get(draft.id).status, "canceled");
    assert.deepEqual(f.calls.map(call => call[0]), ["preflight", "cancel", "preflight", "confirm"]);
    assert.equal((await restored.state("tree")).status, "running");
  }
});

test("shutdown during preflight leaves no confirmed automatic Git job", async () => {
  const f = fixture(); await f.enable(); const original = f.jobService.preflight;
  f.jobService.preflight = async (...args) => { const draft = await original(...args); f.service.stop(); return draft; };
  await f.service.tick();
  assert.deepEqual(f.calls.map(call => call[0]), ["preflight", "cancel"]);
});

test("desktop and paired commands use the same exact-bound setting service", async () => {
  const calls = [];
  const set = async (...args) => { calls.push(args); return { enabled: true, status: "waiting" }; };
  const scope = { sessionId: "session" };
  const api = new ClientInspectorAPI({ setWorktreeAutoFollow: set });
  const body = { enabled: true, expectedWorktreeId: "tree" };
  await api.perform(scope, "worktree.autoFollow", body);
  await new Promise((resolve, reject) => {
    assert.equal(handleSessionGitHttpRequest({ request: { method: "POST" }, response: {},
      url: new URL("http://localhost/sessions/session/worktree-auto-follow"), readJson: async () => body,
      setWorktreeAutoFollow: set, sendJson: (_res, code) => code === 200 ? resolve() : reject(new Error(String(code))), errorStatus: () => 400 }), true);
  });
  assert.deepEqual(calls, [["session", body], ["session", body]]);
});

test("persisted authorization covers one exact sync, not merge, another tree or a stale grant", async () => {
  const f = fixture(); await f.enable();
  const entry = (await f.service.entries()).tree;
  const draft = await f.jobService.preflight("repo", {});
  const job = { repositoryId: "repo", details: { plan: draft.plan, automaticFollow: { worktreeId: "tree", revision: entry.revision } } };
  assert.equal(await f.service.authorizes(job), true);
  job.details.plan.operationType = "merge"; assert.equal(await f.service.authorizes(job), false);
  job.details.plan.operationType = "sync"; f.logical.activeWorkspaceId = "another";
  assert.equal(await f.service.authorizes(job), false); f.logical.activeWorkspaceId = "tree";
  await f.service.set("session", { enabled: false, expectedWorktreeId: "tree" });
  assert.equal(await f.service.authorizes(job), false);
});

for (const conflict of [false, true]) {
  test(`automatic follow runs real local Git rebase (${conflict ? "conflict preserved" : "clean diverged branches"})`, async () => {
    const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const exec = promisify(execFile);
    const dir = await mkdtemp(join(tmpdir(), "corptie-auto-follow-git-"));
    const main = join(dir, "main"), source = join(dir, "feature");
    const git = async (cwd, ...args) => (await exec("git", ["-C", cwd, ...args])).stdout.trim();
    try {
      await exec("git", ["init", "-b", "develop", main]);
      await git(main, "config", "user.name", "Test"); await git(main, "config", "user.email", "test@example.invalid");
      await writeFile(join(main, "shared.txt"), "base\n");
      await git(main, "add", "."); await git(main, "commit", "-m", "base");
      await git(main, "worktree", "add", "-b", "feature", source);
      await writeFile(join(source, conflict ? "shared.txt" : "feature.txt"), "feature\n");
      await git(source, "add", "."); await git(source, "commit", "-m", "feature");
      await writeFile(join(main, conflict ? "shared.txt" : "main.txt"), "main\n");
      await git(main, "add", "."); await git(main, "commit", "-m", "main");
      const mainHead = await git(main, "rev-parse", "HEAD");
      const f = fixture(); f.source.path = source; f.main.path = main; f.logical.activeBinding.boundCwd = source;
      f.service.readHead = path => git(path, "rev-parse", "HEAD");
      const original = f.jobService.confirm;
      const manager = new GitWorkspaceManager({ store: projectWorkspaceTestStore({}) });
      f.jobService.confirm = async (id, input) => {
        const job = await original(id, input);
        try {
          await manager.rebaseIntegrationSource({ path: source, targetHead: mainHead,
            expectedSourceHead: await git(source, "rev-parse", "HEAD"), jobId: id });
          job.status = "completed"; f.source.behindMain = 0;
        } catch (error) { assert.equal(error.code, "REBASE_CONFLICT"); job.status = "paused"; }
        return job;
      };
      await f.enable(); await f.service.tick(); await f.service.tick();
      assert.equal(await git(main, "rev-parse", "HEAD"), mainHead);
      if (conflict) {
        assert.equal((await f.service.state("tree")).status, "paused");
        assert.equal(await git(source, "diff", "--name-only", "--diff-filter=U"), "shared.txt");
        const calls = f.calls.length; await f.service.tick(); assert.equal(f.calls.length, calls);
      } else {
        await git(source, "merge-base", "--is-ancestor", mainHead, "HEAD");
        assert.equal(await git(source, "status", "--porcelain"), "");
        assert.equal((await f.service.state("tree")).status, "aligned");
        assert.equal(await git(source, "log", "-1", "--format=%s"), "feature");
      }
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
}

 test("dirty files use the shared sync path without invalidating the opt-in", async () => {
  const f=fixture(); f.source.dirty=true; f.main.dirty=true;
  await f.enable(); await f.service.tick();
  assert.equal(f.calls.filter(call=>call[0]==="confirm").length,1);
 });
