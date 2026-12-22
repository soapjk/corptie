import {projectWorkspaceTestStore} from "./helpers/projectWorkspaceTestStore.mjs";
import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { mkdtemp, rm, writeFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { WorktreeStartupPreparer } from "../src/application/worktreeStartupPreparer.mjs";
import { ProjectApplicationService } from "../src/application/projectApplicationService.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { createGitWorkspaceSnapshot } from "../src/utils/gitWorktreeInventory.mjs";

const execFile = promisify(execFileCallback);

async function git(cwd, ...args) {
  return (await execFile("git", ["-C", cwd, ...args], { encoding: "utf8" })).stdout.trim();
}

async function fixture({ detached = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "corptie-startup-worktree-"));
  const main = join(directory, "main");
  await execFile("git", ["init", "-b", "main", main]);
  await git(main, "config", "user.email", "tests@corptie.local");
  await git(main, "config", "user.name", "Corptie Tests");
  await writeFile(join(main, "tracked.txt"), "source\n");
  await git(main, "add", "tracked.txt");
  await git(main, "commit", "-m", "source");
  const other = join(directory, "other");
  await git(main, "worktree", "add", "-b", "other", other, "HEAD");
  await writeFile(join(other, "dirty.txt"), "preserve\n");
  const target = join(directory, "target");

  const store = new CorptieStore({ dbPath: join(directory, "db.sqlite"), configPath: join(directory, "config.json") });
  await store.initialize();
  let snapshot = await createGitWorkspaceSnapshot(main);
  store.upsertGitWorkspaceSnapshot(snapshot);
  const repositoryId = snapshot.repository.id;
  const agent = store.createAgent({ id: "agent:worker", name: "Worker", role: "independentContributor" });
  const projectService = new ProjectApplicationService({ store:projectWorkspaceTestStore(store) });
  const project = (await projectService.createProject({
    id: "work:one", name: "Project",
    workspaceId: store.getGitRepository(repositoryId).workspaceId,
    contributorAgentIds: [agent.agentId]
  }));
  const task = (await projectService.createWorkerSession({
    id: "session:one", projectId: project.id, title: "Prepare",
    mainAgentId: agent.agentId
  }));
  const preparer = new WorktreeStartupPreparer({
    store:projectWorkspaceTestStore(store),
    ensureWorkspace: async () => {
      await git(main, "worktree", "add", ...(detached ? ["--detach"] : ["-b", "task/one"]), target, "HEAD");
      snapshot = await createGitWorkspaceSnapshot(target);
      store.upsertGitWorkspaceSnapshot(snapshot);
      const created = snapshot.worktrees.find((item) =>
        item.branchName === "task/one" || (detached && item.isDetached && item.path.endsWith("/target"))
      );
      return {
        worktreeId: created.worktreeId, path: created.path, branchName: created.branchName,
        headOid: created.headOid, isDetached: created.isDetached, inventoryVersion: snapshot.inventoryVersion,
        reused: false
      };
    }
  });
  return { directory, main, other, target, store, preparer, repositoryId, task };
}

function seedAllocatedOperation(f, id, task = f.task) {
  const now = new Date().toISOString();
  f.store.db.run(`INSERT INTO project_session_startup_operations
    (startup_operation_id,project_id,worker_session_id,assignee_agent_id,provider_id,repository_id,
     source_session_id,idempotency_key,request_fingerprint,state,correlation_id,allocated_at,updated_at)
    VALUES(?,?,?,?,'codex-app-server',?,'session:preparation',?,?,'allocated',?,?,?)`,
    [id, task.project_id, task.id, "agent:worker",
      f.repositoryId, id, id, id, now, now]);
}

async function cleanup(f) {
  await f.store.close();
  await rm(f.directory, { recursive: true, force: true });
}

test("creates and verifies exact owned Worktree without changing another dirty Worktree", async () => {
  const f = await fixture();
  try {
    const before = { head: await git(f.other, "rev-parse", "HEAD"), status: await git(f.other, "status", "--porcelain=v1") };
    seedAllocatedOperation(f, "startup:one");
    const allocation = await f.preparer.prepare({
      startupOperationId: "startup:one", workerSessionId: f.task.id,
      repositoryId: f.repositoryId, idempotencyKey: "start:one", task: f.task
    });
    const after = { head: await git(f.other, "rev-parse", "HEAD"), status: await git(f.other, "status", "--porcelain=v1") };

    assert.deepEqual(after, before);
    assert.equal(allocation.createdByStartupOperationId, "startup:one");
    assert.equal(allocation.headIdentity.kind, "branch");
    assert.equal(allocation.headIdentity.branch, "task/one");
    assert.match(allocation.sourceCommitOid, /^[0-9a-f]{40}$/);
    assert.match(allocation.sourceTreeOid, /^[0-9a-f]{40}$/);
    assert.equal(f.store.getGitWorktree(allocation.worktreeId).dedicated, true);
    assert.equal(f.store.getGitWorktree(allocation.worktreeId).createdByStartupOperationId, "startup:one");

    const inspected = await f.preparer.inspect({
      operation: { startup_operation_id: "startup:one" }, allocation
    });
    assert.deepEqual(inspected, allocation);
  } finally { await cleanup(f); }
});

test("preserves detached HEAD identity as a full commit OID", async () => {
  const f = await fixture({ detached: true });
  try {
    seedAllocatedOperation(f, "startup:detached");
    const allocation = await f.preparer.prepare({
      startupOperationId: "startup:detached", workerSessionId: f.task.id,
      repositoryId: f.repositoryId, idempotencyKey: "start:detached", task: f.task
    });
    assert.deepEqual(allocation.headIdentity, { kind: "detached", commitOid: allocation.sourceCommitOid });
  } finally { await cleanup(f); }
});

test("refuses to claim a reused Worktree owned by another startup operation", async () => {
  const f = await fixture();
  try {
    seedAllocatedOperation(f, "startup:first");
    const first = await f.preparer.prepare({
      startupOperationId: "startup:first", workerSessionId: f.task.id,
      repositoryId: f.repositoryId, idempotencyKey: "start:first", task: f.task
    });
    const second = new WorktreeStartupPreparer({
      store: projectWorkspaceTestStore(f.store),
      ensureWorkspace: async () => ({
        worktreeId: first.worktreeId, path: first.canonicalWorktreePath,
        branchName: "task/one", headOid: first.sourceCommitOid, reused: true
      })
    });
    f.store.db.run("UPDATE project_session_startup_operations SET state='failed_compensated' WHERE startup_operation_id='startup:first'");
    seedAllocatedOperation(f, "startup:second");
    await assert.rejects(() => second.prepare({
      startupOperationId: "startup:second", workerSessionId: f.task.id,
      repositoryId: f.repositoryId, idempotencyKey: "start:second", task: f.task
    }), { code: "START_WORKTREE_COLLISION" });
  } finally { await cleanup(f); }
});

test("revalidates a programmatically prepared Worktree owned by the startup operation", async () => {
  const f = await fixture();
  try {
    await git(f.main, "worktree", "add", "-b", "integration/one", f.target, "HEAD");
    const snapshot = await createGitWorkspaceSnapshot(f.target);
    f.store.upsertGitWorkspaceSnapshot(snapshot);
    const target = snapshot.worktrees.find((item) => item.branchName === "integration/one");
    f.store.db.run(
      `UPDATE git_worktrees SET dedicated=1, created_by_startup_operation_id=?
       WHERE worktree_id=? AND repository_id=?`,
      ["startup:integration", target.worktreeId, f.repositoryId]
    );
    const preparer = new WorktreeStartupPreparer({
      store: projectWorkspaceTestStore(f.store),
      ensureWorkspace: async () => assert.fail("operation-owned Store Worktree must be reused")
    });
    seedAllocatedOperation(f, "startup:integration");
    const allocation = await preparer.prepare({
      startupOperationId: "startup:integration", workerSessionId: f.task.id,
      repositoryId: f.repositoryId, idempotencyKey: "start:integration",
      task: f.store.getWorkerSession(f.task.id)
    });
    assert.equal(allocation.worktreeId, target.worktreeId);
    assert.equal(allocation.reused, true);
    assert.equal(f.store.getGitWorktree(target.worktreeId).createdByStartupOperationId, "startup:integration");
  } finally { await cleanup(f); }
});

test("child preparation returns the created directory without freezing or verifying it", async () => {
  const f = await fixture();
  try {
    const child = f.store.createWorkerSession({ projectId: f.task.project_id, title: "Child", parentWorkerSessionId: f.task.id });
    let creates = 0;
    const preparer = new WorktreeStartupPreparer({ store: projectWorkspaceTestStore(f.store),
      execGit: async () => assert.fail("No verification Git calls for child startup"),
      ensureWorkspace: async input => {
        creates++;
        assert.equal(input.task.id, child.id);
        const workspace = await f.preparer.ensureWorkspace(input);
        return { ...workspace, sourceTreeOid: await git(workspace.path, "rev-parse", "HEAD^{tree}") };
      } });
    preparer.hierarchy.freezeBaseForStartup = async () => assert.fail("Do not freeze the parent workspace");
    seedAllocatedOperation(f, "startup:child", child);
    const allocation = await preparer.prepare({ startupOperationId: "startup:child", workerSessionId: child.id,
      repositoryId: f.repositoryId });
    assert.equal(creates, 1);
    assert.equal(allocation.canonicalWorktreePath, await realpath(f.target));
    assert.equal(f.store.getGitWorktree(allocation.worktreeId).createdByStartupOperationId, "startup:child");
  } finally { await cleanup(f); }
});
