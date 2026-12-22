import test from "node:test";
import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { CollaborationCore } from "../src/collaboration/collaborationCore.mjs";
import { ProjectApplicationService } from "../src/application/projectApplicationService.mjs";
import { WorktreeStartupPreparer } from "../src/application/worktreeStartupPreparer.mjs";
import { ProjectSessionStartupCoordinator } from "../src/application/projectSessionStartupCoordinator.mjs";
import { ProjectSessionStartApplicationService } from "../src/application/projectSessionStartApplicationService.mjs";
import { createSessionCollaborationComposition } from "../src/application/sessionCollaborationComposition.mjs";
import { TaskCoordinationService } from "../src/application/taskCoordinationService.mjs";
import { AsyncSessionMailboxService } from "../src/application/asyncCoordinationServices.mjs";
import { projectWorkspaceTestStore } from "./helpers/projectWorkspaceTestStore.mjs";
import { GitWorkspaceManager } from "../src/runtime/gitWorkspaceManager.mjs";
import { createGitWorkspaceSnapshot } from "../src/utils/gitWorktreeInventory.mjs";

const execFile = promisify(execFileCallback);
const tick = () => new Promise(resolve => setImmediate(resolve));
async function git(path, ...args) {
  return (await execFile("git", ["-C", path, ...args], { encoding: "utf8" })).stdout.trim();
}

// Real Git, Store, startup authority, collaboration, dispatch and mailbox.
// Only the external Provider transport is replaced with its neutral contract.
async function fixture(t, providerId = "codex-app-server") {
  const directory = await mkdtemp(join(tmpdir(), "corptie-child-recovery-"));
  const main = join(directory, "main");
  await execFile("git", ["init", "-b", "main", main]);
  await git(main, "config", "user.name", "Corptie Tests");
  await git(main, "config", "user.email", "tests@corptie.local");
  await git(main, "commit", "--allow-empty", "-m", "initial");
  const store = new CorptieStore({ dbPath: join(directory, "state.sqlite"), configPath: join(directory, "config.json"), manageProcessEnvironment: false });
  await store.initialize({ resolveDataPath: false });
  store.testDefaultProviderId = providerId;
  let dispatch, application;
  t.after(async () => {
    await tick(); await Promise.all(dispatch?.running.values() ?? []); await tick();
    await store.close(); await rm(directory, { recursive: true, force: true });
  });
  const snapshot = await createGitWorkspaceSnapshot(main);
  store.upsertGitWorkspaceSnapshot(snapshot);
  const repositoryId = snapshot.repository.id;
  const port = projectWorkspaceTestStore(store);
  const core = new CollaborationCore(store), projectService = new ProjectApplicationService({ store:port });
  const role = store.createAgent({ name: "Worker", role: "independentContributor" });
  const project = await projectService.createProject({ name: "Recovery", contributorAgentIds: [role.agentId],
    workspaceId: store.getGitRepository(repositoryId).workspaceId });
  const parent = store.createWorkerSession({ projectId: project.id, title: "Parent", mainAgentId: role.agentId });
  let sessions = 0;
  const open = (name, workerSessionId, workspace) => {
    const cwd = workspace?.canonicalWorktreePath ?? main;
    const id = workerSessionId ?? `provider:${name}`;
    const projection = { id, title: name, agentId: role.agentId, provider: providerId, projectId: project.id,
      workerSessionId, sessionKind: workerSessionId ? "worker" : "projectChat", cwd, status: "idle" };
    if (workerSessionId) {
      assert.equal(store.getSession(id).awaitingStartupBinding, true);
      store.upsertSession(projection, { allowCreate: false });
    } else store.createSession(projection);
    store.createLogicalSessionRoute({ logicalSessionId: workerSessionId ?? `logical:${name}`, legacySessionId: id,
      sessionKind: workerSessionId ? "worker" : "projectChat", projectId: project.id,
      worktreeId: workspace?.worktreeId, repositoryId: workspace?.repositoryId,
      providerThreadId: name, providerSessionId: `provider:${name}`, providerId, boundCwd: cwd, sessionName: name });
    core.bindSession({ agentId: role.agentId, sessionId: id });
    return store.getSession(id);
  };
  open("source", null);
  const manager = new GitWorkspaceManager({ store:port, transitions: {}, taskWorktreesRoot: join(directory, "trees") });
  const preparer = new WorktreeStartupPreparer({ store:port,
    ensureWorkspace: ({ task }) => manager.ensureWorkerSessionWorktreeForRepository({ workerSessionId: task.id, repositoryId, workingDirectory: main }) });
  const startup = new ProjectSessionStartupCoordinator({ store:port,
    authorizeStart: command => application.authorize(command),
    prepareWorktree: input => preparer.prepare(input),
    inspectWorktree: input => preparer.inspect(input),
    onChanged: (type, payload) => dispatch?.onRuntimeEvent(type, payload),
    providerProjectSessionPort: {
      createSession: async ({ workerSessionId, workspace }) => open(`worker${++sessions}`, workerSessionId, workspace),
      bindWorkspace: async binding => ({ providerBindingId: binding.providerBindingId,
        bindingGeneration: binding.bindingGeneration, providerResourceId: `resource:${binding.providerBindingId}`,
        canonicalWorkingDirectory: binding.workingDirectory, trustedContextHash: binding.trustedContextHash,
        acceptedAt: new Date().toISOString() }),
      inspectBinding: async () => { throw Object.assign(new Error("not bound"), { code: "START_PROVIDER_BINDING_NOT_FOUND" }); },
      activateSession: async input => {
        assert.equal(input.dispatchInitialTurn, false, "Only the original mailbox may send the instruction");
        return { providerResourceId: `resource:${input.providerBindingId}`, canonicalWorkingDirectory: input.workingDirectory,
          toolContractHash: "c".repeat(64), instructionSourcesHash: "d".repeat(64) };
      },
      compensateSession: async () => {}
    }
  });
  application = new ProjectSessionStartApplicationService({ store:port, coordinator: startup, providerRegistry: { supports: () => true } });
  const parentStart = await application.start({ workerSessionId: parent.id, assigneeAgentId: role.agentId,
    providerId, sourceSessionId: "logical:source",
    idempotencyKey: "parent", dispatchInitialTurn: false });
  assert.equal(parentStart.status, "ready",JSON.stringify(parentStart.error ?? parentStart.status));
  const parentLogical = store.getLogicalSessionByLegacySessionId(parentStart.session.id);
  const metadata = { sessionId: parentStart.session.id, providerBindingId: parentLogical.activeBinding.bindingId };
  const parentTree = store.getGitWorktree(store.getWorkerSessionDeliveryBinding(parent.id).worktree_id);
  store.db.run("DELETE FROM session_delivery_worktrees WHERE worker_session_id=?", [parent.id]);
  const collaboration = createSessionCollaborationComposition({ store:port, projectService, collaborationCore: core,
    defaultProviderId: providerId, getProjectSessionStartApplicationService: () => application });
  const mailbox = new AsyncSessionMailboxService({ store:port });
  const restoreDispatch = () => {
    dispatch = new TaskCoordinationService({ store:port, collaboration, mailbox });
    collaboration.taskCoordinationService = dispatch;
    return dispatch;
  };
  restoreDispatch();
  const item = { action: "create", idempotencyKey: "child", text: "Perform the original instruction once",
    creation: { title: "Child", roleId: role.agentId } };
  const accept = (changes = {}) => dispatch.acceptDispatch(metadata, { items: [{...item,...changes}] });
  const retry = id => dispatch.retryDispatch(metadata, id);
  return { store, project, parent, parentTree, role, main, manager, preparer, startup, application, metadata,
    collaboration, mailbox, repositoryId, accept, retry, restoreDispatch, dispatch };
}

test("legacy parent adoption is shared by concurrent child creations without scanning or freezing Git", async t => {
  const f = await fixture(t);
  await writeFile(join(f.parentTree.path, "uncommitted.txt"), "leave parent untouched");
  const parentHead = await git(f.parentTree.path, "rev-parse", "HEAD");
  const revision = f.store.getWorkerSession(f.parent.id).hierarchy_revision;
  const children = ["First", "Second"].map(title => f.store.createWorkerSession({ projectId: f.project.id, title,
    parentWorkerSessionId: f.parent.id, mainAgentId: f.role.agentId }));
  const beforeBindRevision = f.store.getWorkerSession(f.parent.id).hierarchy_revision;
  f.manager.createSnapshot = () => assert.fail("Child startup must not scan repository inventory");
  const results = await Promise.all(children.map(child => f.manager.ensureWorkerSessionWorktreeForRepository({ workerSessionId: child.id })));
  assert.equal(f.store.getWorkerSessionDeliveryBinding(f.parent.id).worktree_id, f.parentTree.worktreeId);
  assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM session_delivery_worktrees WHERE worker_session_id=?", [f.parent.id]).n, 1);
  assert.equal(f.store.getWorkerSession(f.parent.id).hierarchy_revision, beforeBindRevision + 1);
  assert.ok(beforeBindRevision >= revision);
  assert.notEqual(results[0].path, results[1].path);
  const committed = await git(f.parentTree.path, "rev-parse", "HEAD");
  assert.equal(await git(f.parentTree.path,"rev-parse","HEAD^"),parentHead);
  for (const result of results) {
    assert.equal(result.baseContext.baseCommitOid, committed);
    assert.equal(await git(result.path, "show", "HEAD:uncommitted.txt"), "leave parent untouched");
  }
  assert.equal(await git(f.parentTree.path, "status", "--porcelain"), "");
});

for (const invalid of ["missing_proof", "ambiguous_proof", "unavailable_inventory"]) {
  test(`legacy adoption rejects ${invalid} before saving a binding or allocating a directory`, async t => {
    const f = await fixture(t);
    const child = f.store.createWorkerSession({ projectId: f.project.id, title: "Child", parentWorkerSessionId: f.parent.id });
    // The central Worker has its own connection. Seed the failure in this isolated
    // test database so the Worker reads the same missing or inconsistent proof.
    if (invalid === "missing_proof") f.store.db.run("DELETE FROM project_session_startup_receipts");
    if (invalid === "ambiguous_proof") {
      f.store.db.run("DROP INDEX idx_project_session_startup_ready_worker");
      for (const table of ["project_session_startup_operations","project_session_startup_receipts"]) {
        const proof = f.store.selectOne(`SELECT * FROM ${table} LIMIT 1`);
        const duplicate = { ...proof, startup_operation_id:"startup:duplicate" };
        if (table === "project_session_startup_operations") duplicate.idempotency_key = "duplicate";
        f.store.db.run(`INSERT INTO ${table} (${Object.keys(duplicate)}) VALUES (${Object.keys(duplicate).map(()=>"?")})`, Object.values(duplicate));
      }
    }
    if (invalid === "unavailable_inventory") f.store.db.run("UPDATE git_worktrees SET availability='missing' WHERE worktree_id=?", [f.parentTree.worktreeId]);
    f.manager.runGit = () => assert.fail("Unavailable parent must not allocate a child directory");
    await assert.rejects(f.manager.ensureWorkerSessionWorktreeForRepository({ workerSessionId: child.id }), error => {
      assert.equal(error.code, "PARENT_WORKTREE_REQUIRED");
      assert.doesNotMatch(error.message, /Cannot read properties/);
      return true;
    });
    assert.equal(f.store.getWorkerSessionDeliveryBinding(f.parent.id), null);
  });
}

for (const providerId of ["codex-app-server", "claude-sdk", "openclacky"]) {
  test(`${providerId}: original failed dispatch retries actual startup once and sends exactly one instruction`, async t => {
    const f = await fixture(t, providerId);
    const prepare = f.startup.prepareWorktree;
    f.startup.prepareWorktree = async () => { throw new TypeError("Cannot read properties of null (reading 'worktree_id')"); };
    const admission = await f.accept(), id = admission.dispatches[0].dispatchId;
    assert.match(admission.instruction, /尚不代表已开始执行/);
    await f.dispatch.runDispatch(id);
    assert.equal((await f.dispatch.get(id)).status, "failed");
    assert.equal((await f.dispatch.get(id)).target_worker_session_id, null);
    const child = f.store.selectOne("SELECT *,logical_session_id AS id FROM logical_sessions WHERE session_kind='worker' AND parent_logical_session_id=?", [f.parent.id]);
    const old = await f.application.workerSessionStartup({ workerSessionId: child.id, sourceSessionId: f.metadata.sessionId });
    assert.equal(old.canRetry, true, JSON.stringify(old));
    assert.equal(f.store.getSession(child.legacy_session_id).awaitingStartupBinding, true);
    assert.equal(child.active_thread_id, null);
    const progress = await f.dispatch.progress.refresh(admission.batchId);
    assert.equal(progress.items[0].state, "blocked");
    assert.match(progress.items[0].reason, /^创建失败，尚未执行/);
    assert.doesNotMatch(progress.items[0].reason, /Cannot read properties/);
    assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM session_mailbox_messages").n, 0);
    f.startup.prepareWorktree = prepare;
    for (let i = 0; i < 5; i++) await f.retry(id);
    await f.dispatch.runDispatch(id);
    const row = (await f.dispatch.get(id));
    assert.equal(row.status, "queued", row.error_message);
    assert.equal(row.target_worker_session_id, child.id);
    assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM logical_sessions WHERE session_kind='worker' AND parent_logical_session_id=?", [f.parent.id]).n, 1);
    const attempts = f.store.selectAll("SELECT * FROM project_session_startup_operations WHERE worker_session_id=? ORDER BY rowid", [child.id]);
    assert.equal(attempts.length, 2);
    assert.equal(attempts[1].idempotency_key, `retry:${old.startupOperationId}`);
    assert.equal(attempts[1].state, "ready");
    assert.equal(attempts[1].provider_id, attempts[0].provider_id);
    assert.equal(attempts[0].reserved_session_id, child.legacy_session_id);
    assert.equal(attempts[1].reserved_session_id, child.legacy_session_id);
    assert.equal(f.store.getSession(child.legacy_session_id).awaitingStartupBinding, false);
    assert.equal(f.store.getLogicalSession(child.id).activeBinding.state, "active");
    assert.equal(f.store.getWorkerSessionDeliveryBinding(f.parent.id).worktree_id, f.parentTree.worktreeId);
    assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM session_mailbox_messages").n, 1);
    assert.equal(f.store.selectOne("SELECT body FROM session_mailbox_messages").body, "Perform the original instruction once");
    assert.equal((await f.accept()).dispatches[0].dispatchId, id, "Internal retry cursor must not change request identity");
    await assert.rejects(f.accept({text:"A different instruction"}),{code:"IDEMPOTENCY_CONFLICT"});
    await f.retry(id); await f.dispatch.recover(); await f.dispatch.runDispatch(id);
    assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM session_mailbox_messages").n, 1);
  });
}

test("restart between retry admission and execution resumes the persisted attempt without another child", async t => {
  const f = await fixture(t), prepare = f.startup.prepareWorktree;
  f.startup.prepareWorktree = async () => { throw new Error("preparation unavailable"); };
  const id = (await f.accept()).dispatches[0].dispatchId;
  await f.dispatch.runDispatch(id);
  f.dispatch.runDispatch = async () => {};
  await f.retry(id);
  assert.ok(JSON.parse((await f.dispatch.get(id)).request_json).retryStartupOperationId);
  f.startup.prepareWorktree = prepare;
  const restored = f.restoreDispatch();
  await restored.recover(); await restored.runDispatch(id);
  assert.equal((await restored.get(id)).status, "queued", (await restored.get(id)).error_message);
  assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM logical_sessions WHERE session_kind='worker' AND parent_logical_session_id=?", [f.parent.id]).n, 1);
  assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM session_mailbox_messages").n, 1);
});

test("a restored parent resource permits an explicit retry of its actionable preparation failure", async t => {
  const f = await fixture(t);
  f.store.db.run("UPDATE git_worktrees SET availability='missing' WHERE worktree_id=?", [f.parentTree.worktreeId]);
  const id = (await f.accept()).dispatches[0].dispatchId;
  await f.dispatch.runDispatch(id);
  assert.equal((await f.dispatch.get(id)).error_code, "PARENT_WORKTREE_REQUIRED");
  const child = f.store.selectOne("SELECT logical_session_id AS id FROM logical_sessions WHERE session_kind='worker' AND parent_logical_session_id=?", [f.parent.id]);
  assert.equal((await f.application.workerSessionStartup({ workerSessionId: child.id, sourceSessionId: f.metadata.sessionId })).canRetry, true);
  f.store.db.run("UPDATE git_worktrees SET availability='available' WHERE worktree_id=?", [f.parentTree.worktreeId]);
  await f.retry(id); await f.dispatch.runDispatch(id);
  assert.equal((await f.dispatch.get(id)).status, "queued", (await f.dispatch.get(id)).error_message);
});

test("a failed successor is not silently retried by replay or recovery", async t => {
  const f = await fixture(t);
  f.startup.prepareWorktree = async () => { throw new Error("still unavailable"); };
  const id = (await f.accept()).dispatches[0].dispatchId;
  await f.dispatch.runDispatch(id);
  await f.retry(id); await f.dispatch.runDispatch(id);
  const child = f.store.selectOne("SELECT logical_session_id AS id FROM logical_sessions WHERE session_kind='worker' AND parent_logical_session_id=?", [f.parent.id]);
  const count = () => f.store.selectOne("SELECT COUNT(*) n FROM project_session_startup_operations WHERE worker_session_id=?", [child.id]).n;
  assert.equal(count(), 2);
  assert.equal((await f.dispatch.get(id)).status, "failed");
  // Simulate a crash before the failed successor was projected to the dispatch.
  await f.dispatch.update(id, { status: "preparing" });
  const restored = f.restoreDispatch();
  await restored.recover(); await restored.runDispatch(id);
  assert.equal((await restored.get(id)).status, "failed");
  assert.equal(count(), 2);
  assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM session_mailbox_messages").n, 0);
});

test("recovery joins a running successor instead of starting its preparation twice", async t => {
  const f = await fixture(t), prepare = f.startup.prepareWorktree;
  f.startup.prepareWorktree = async () => { throw new Error("temporary failure"); };
  const id = (await f.accept()).dispatches[0].dispatchId;
  await f.dispatch.runDispatch(id);
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  let calls = 0;
  f.startup.prepareWorktree = async input => { calls++; entered(); await gate; return prepare(input); };
  await f.retry(id);
  const running = f.dispatch.runDispatch(id);
  let recovery;
  try {
    await Promise.race([started,running.then(()=>assert.fail("retry did not enter preparation"))]);
    const child = f.store.selectOne("SELECT logical_session_id AS id FROM logical_sessions WHERE session_kind='worker' AND parent_logical_session_id=?", [f.parent.id]);
    const retryId = JSON.parse((await f.dispatch.get(id)).request_json).retryStartupOperationId;
    recovery = f.application.resumeWorkerSessionStartup({ workerSessionId: child.id, sourceSessionId: f.metadata.sessionId, retryStartupOperationId: retryId });
  } finally { release(); }
  await Promise.all([running, recovery]);
  assert.equal(calls, 1);
  assert.equal((await f.dispatch.get(id)).status, "queued");
  assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM session_mailbox_messages").n, 1);
});

test("a newly created child's directory goes straight to startup without another inventory read", async () => {
  const task = { id: "session:child", parent_logical_session_id: "session:parent" };
  const workspace = { worktreeId: "tree:child", path: "/work/child", branchName: "task/child" };
  const claims = [];
  const preparer = new WorktreeStartupPreparer({ store: {
    claimWorktreeForStartup: async (...args) => claims.push(args)
  }, ensureWorkspace: async () => workspace });
  const allocation = await preparer.prepare({ task, workerSessionId: task.id, repositoryId: "repo", startupOperationId: "op" });
  assert.equal(allocation.canonicalWorktreePath, workspace.path);
  assert.deepEqual(claims, [["op", workspace.worktreeId, "repo", {includeInventory:false}]]);
});

test("empty child workspace output produces an actionable error rather than a null dereference", async () => {
  const child = { id: "session:child", parent_logical_session_id: "session:parent" };
  for (const output of [null, {}]) {
    const preparer = new WorktreeStartupPreparer({ store: {}, ensureWorkspace: async () => output });
    await assert.rejects(preparer.prepare({ task: child, workerSessionId: child.id, repositoryId: "repo",
      startupOperationId: "startup:empty" }), { code: "START_WORKTREE_INVENTORY_MISMATCH" });
  }
});

test("paused integration permits an independent child while Git locks and dirty snapshots remain protected",async t=>{
  const f=await fixture(t);
  const tree=f.parentTree;
  const head=await git(tree.path,"rev-parse","HEAD");
  const branch=await git(tree.path,"branch","--show-current");
  const details={dispatchRevision:2,plan:{targetWorktreeId:tree.worktreeId,writeWorktreeIds:[tree.worktreeId],items:[]},
    dispatchSafety:{verifiedRevision:2,safeWorktrees:[{worktreeId:tree.worktreeId,path:tree.path,branchName:branch,headOid:head}]}};
  f.store.createWorktreeIntegrationJob({id:"job:held",repositoryId:f.repositoryId,planFingerprint:"held",details});
  f.store.updateWorktreeIntegrationJob("job:held",{status:"paused",phase:"failed",details});
  const input={parentWorkerSessionId:f.parent.id,projectId:f.project.id};
  const lock=await git(tree.path,"rev-parse","--path-format=absolute","--git-path","index.lock");
  await writeFile(lock,"held");
  await assert.rejects(f.manager.prepareParentForChild(input),{code:"TASK_HIERARCHY_BUSY"});
  await rm(lock);
  const child=f.store.createWorkerSession({projectId:f.project.id,title:"Separate",parentWorkerSessionId:f.parent.id,mainAgentId:f.role.agentId});
  const result=await f.manager.ensureWorkerSessionWorktreeForRepository({workerSessionId:child.id});
  assert.equal(result.baseContext.baseCommitOid,head);
  assert.notEqual(result.path,tree.path);
  await writeFile(join(tree.path,"preserve.txt"),"uncommitted");
  await assert.rejects(f.manager.prepareParentForChild(input),{code:"TASK_HIERARCHY_BUSY"});
  assert.equal(await git(tree.path,"rev-parse","HEAD"),head);
  assert.match(await git(tree.path,"status","--porcelain"),/preserve.txt/);
});
