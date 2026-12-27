import {projectWorkspaceTestStore} from "./helpers/projectWorkspaceTestStore.mjs";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  RepositoryWorktreeIntegrationService,
  conflictFilesFromError,
  integrationCounts,
  presentRepositoryIntegrationRun
} from "../src/application/repositoryWorktreeIntegrationService.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";

function fixture() {
  const project = {
    id: "work:1",
    name: "Project",
    workspaceId: "workspace:1",
  };
  const tasks = [
    {
      id: "session:worker-1", project_id: project.id, title: "First",
      legacy_session_id: "session:1", execution_status: "completed", status: "in_progress",
      updated_at: "2026-08-18T01:00:00.000Z"
    },
    {
      id: "session:worker-2", project_id: project.id, title: "Second",
      legacy_session_id: "session:2", execution_status: "completed", status: "in_progress",
      updated_at: "2026-08-18T02:00:00.000Z"
    }
  ];
  const sessions = new Map([
    ["session:1", { id: "session:1", projectId:project.id, workerSessionId: "session:worker-1", status: "complete" }],
    ["session:2", { id: "session:2", projectId:project.id, workerSessionId: "session:worker-2", status: "complete" }]
  ]);
  const runs = new Map();
  const store = {
    readIntegrationProjectChatAuthority: async id => { assert.equal(id, project.id); return "logical:project-chat"; },
    getProject: (id) => id === project.id ? project : null,
    getGitRepositoryForWorkspace: (id) => id === project.workspaceId ? { id: "repository:1" } : null,
    listWorkerSessionsByProject: (id) => id === project.id ? tasks : [],
    getSession: (id) => sessions.get(id) ?? null,
    getLogicalSessionByLegacySessionId: (id) => sessions.has(id)
      ? { logicalSessionId: sessions.get(id).workerSessionId, legacySessionId:id, archived: false, activeBinding: { state: "active" } }
      : null,
    listAgents: () => [store.getAgent("agent:1")],
    getAgent: (id) => id === "agent:1"
      ? { agentId: id, name: "Integrator", status: "available", provider: "codex", role: "independentContributor" }
      : null,
    getWorkerSession: (id) => tasks.find((item) => item.id === id) ?? null,
    createRepositoryIntegrationRun(input) {
      const run = {
        id: "integration:1", repositoryId: input.repositoryId, projectId: input.projectId,
        status: "running", mainHeadBefore: input.mainHeadBefore, mainHeadAfter: null,
        conflictWorkerSessionId: null, conflictSessionId: null,
        integrationWorktreeId: null, integrationWorktreePath: null, integrationBranch: null,
        items: input.items.map((item) => ({
          runId: "integration:1", ...item, status: "pending", conflictFiles: [],
          mergedMainHead: null, error: null
        }))
      };
      runs.set(run.id, run);
      return structuredClone(run);
    },
    getRepositoryIntegrationRun(id) {
      const run = runs.get(id);
      return run ? structuredClone(run) : null;
    },
    getLatestRepositoryIntegrationRun() {
      return runs.size > 0 ? structuredClone([...runs.values()].at(-1)) : null;
    },
    updateRepositoryIntegrationItem(runId, worktreeId, patch) {
      const run = runs.get(runId);
      const item = run.items.find((entry) => entry.worktreeId === worktreeId);
      Object.assign(item, patch);
      return structuredClone(item);
    },
    updateRepositoryIntegrationRun(id, patch) {
      const run = runs.get(id);
      Object.assign(run, patch);
      return structuredClone(run);
    }
  };
  const state = {
    mainHeadOid: "main:1",
    worktrees: [
      { worktreeId: "main", isMain: true, availability: "available", headOid: "main:1" },
      {
        worktreeId: "wt:1", isMain: false, availability: "available", dirty: false,
        mergedIntoMain: false, branchName: "feature/one", headOid: "head:1",
        sessions: [{ sessionId: "session:1" }]
      },
      {
        worktreeId: "wt:2", isMain: false, availability: "available", dirty: false,
        mergedIntoMain: false, branchName: "feature/two", headOid: "head:2",
        sessions: [{ sessionId: "session:2" }]
      }
    ]
  };
  const inspection = () => ({
    repositoryId: "repository:1",
    mainPath: "/repo",
    mainHeadOid: state.mainHeadOid,
    worktrees: structuredClone(state.worktrees)
  });
  return { store, state, inspection, tasks, sessions };
}

test("integration run presenter supplies the complete client wire contract", () => {
  const presented = presentRepositoryIntegrationRun({
    id: "integration:1",
    items: [
      { workerSessionId: "session:worker-1", status: "integrated" },
      { workerSessionId: "session:worker-missing", status: "conflict" }
    ]
  }, {
    resolveTask: (id) => id === "session:worker-1" ? { title: "Resolved title" } : null
  });

  assert.deepEqual(presented.counts, {
    total: 2,
    integrated: 1,
    conflicts: 1,
    failed: 0,
    pending: 0
  });
  assert.deepEqual(
    presented.items.map((item) => item.taskTitle),
    ["Resolved title", "session:worker-missing"]
  );
});

test("status exposes completed Project Worktrees and available host Roles", async () => {
  const { store, inspection } = fixture();
  const service = new RepositoryWorktreeIntegrationService({
    store:projectWorkspaceTestStore(store),
    inspectRepository: async () => inspection(),
    mergeWorktree: async () => ({ mainHead: "unused" }),
    createConflictWorkspace: async () => ({}),
    createAndLaunchConflictTask: async () => ({})
  });

  const status = await service.status("repository:1", "work:1");

  assert.deepEqual(status.eligibleWorktrees.map((item) => item.worktreeId), ["wt:1", "wt:2"]);
  assert.deepEqual(status.eligibleAgents.map((agent) => agent.agentId), ["agent:1"]);
});

test("one-click integration filters other owners and children, and retires an old project run after rebind", async () => {
  const { store, state, inspection, tasks } = fixture();
  const binding = { projectId: "work:1", repositoryId: "repository:1", worktreeId: "wt:release",
    branchName: "release", revision: 1, status: "ready" };
  const target = { worktreeId: binding.worktreeId, branchName: binding.branchName, path: "/release",
    headOid: "release:1", isMain: false, availability: "available", sessions: [] };
  state.worktrees.push(target, { ...state.worktrees[1], worktreeId: "foreign", branchName: "other" });
  tasks[1].parent_logical_session_id = tasks[0].id;
  const persisted = new Map();
  Object.assign(store, {
    getProjectGitBinding: () => binding,
    getWorktreeProjectId: id => id === "foreign" ? "work:other" : binding.projectId,
    setRuntimeState: (key, value) => persisted.set(key, structuredClone(value)),
    getRuntimeState: key => persisted.get(key),
    getGitRepositoryForWorkspace: () => null
  });
  const attempts = [];
  const service = new RepositoryWorktreeIntegrationService({
    store: projectWorkspaceTestStore(store),
    inspectRepository: async (_id, options) => {
      assert.deepEqual(options.projectGitBinding, binding);
      return { ...inspection(), mainWorktreeId: target.worktreeId, mainPath: target.path, mainHeadOid: target.headOid };
    },
    mergeWorktree: async input => {
      attempts.push(input);
      target.headOid = "release:2";
      state.worktrees[1].mergedIntoMain = true;
      return { mainHead: target.headOid };
    },
    createConflictWorkspace: async () => ({}),
    createAndLaunchConflictTask: async () => ({})
  });
  const result = await service.integrateCompleted(binding.repositoryId, binding.projectId);
  assert.deepEqual(attempts, [{ repositoryId: binding.repositoryId, mainPath: "/release",
    worktreeId: "wt:1", projectGitBinding: binding }]);
  assert.equal(result.latestRun.mainHeadAfter, "release:2");
  binding.revision++;
  const updated = await service.status(binding.repositoryId, binding.projectId);
  assert.equal(updated.latestRun, null);
});

test("one-click integration serially merges clean Worktrees and records conflicts without stopping", async () => {
  const { store, state, inspection } = fixture();
  const attempts = [];
  const service = new RepositoryWorktreeIntegrationService({
    store:projectWorkspaceTestStore(store),
    inspectRepository: async () => inspection(),
    mergeWorktree: async ({ worktreeId }) => {
      attempts.push(worktreeId);
      if (worktreeId === "wt:1") {
        state.mainHeadOid = "main:2";
        state.worktrees.find((item) => item.worktreeId === worktreeId).mergedIntoMain = true;
        return { mainHead: state.mainHeadOid };
      }
      throw new Error([
        "Could not merge the worktree into main:",
        "CONFLICT (content): Merge conflict in apps/backend/src/server.mjs",
        "Automatic merge failed"
      ].join("\n"));
    },
    createConflictWorkspace: async () => ({}),
    createAndLaunchConflictTask: async () => ({})
  });

  const result = await service.integrateCompleted("repository:1", "work:1");

  assert.deepEqual(attempts, ["wt:1", "wt:2"]);
  assert.equal(result.latestRun.status, "conflicts_detected");
  assert.deepEqual(result.latestRun.counts, {
    total: 2, integrated: 1, conflicts: 1, failed: 0, pending: 0
  });
  assert.deepEqual(
    result.latestRun.items.find((item) => item.worktreeId === "wt:2").conflictFiles,
    ["apps/backend/src/server.mjs"]
  );
  await assert.rejects(
    () => service.integrateCompleted("repository:1", "work:1"),
    (error) => error?.code === "UNRESOLVED_INTEGRATION_CONFLICTS"
  );
});

test("one-click integration completes every eligible Worktree and updates the final main head", async () => {
  const { store, state, inspection } = fixture();
  const attempts = [];
  const service = new RepositoryWorktreeIntegrationService({
    store:projectWorkspaceTestStore(store),
    inspectRepository: async () => inspection(),
    mergeWorktree: async ({ worktreeId }) => {
      attempts.push(worktreeId);
      state.mainHeadOid = `main:${attempts.length + 1}`;
      state.worktrees.find((item) => item.worktreeId === worktreeId).mergedIntoMain = true;
      return { mainHead: state.mainHeadOid };
    },
    createConflictWorkspace: async () => ({}),
    createAndLaunchConflictTask: async () => ({})
  });

  const result = await service.integrateCompleted("repository:1", "work:1");

  assert.deepEqual(attempts, ["wt:1", "wt:2"]);
  assert.equal(result.latestRun.status, "integrated");
  assert.equal(result.latestRun.mainHeadAfter, "main:3");
  assert.deepEqual(result.latestRun.counts, {
    total: 2, integrated: 2, conflicts: 0, failed: 0, pending: 0
  });
  assert.deepEqual(result.eligibleWorktrees, []);
});

test("one-click integration rejects a concurrent duplicate while the first run continues", async () => {
  const { store, state, inspection } = fixture();
  let releaseFirstMerge;
  const firstMergeStarted = new Promise((resolve) => { releaseFirstMerge = resolve; });
  let unblockFirstMerge;
  const firstMergeBlocked = new Promise((resolve) => { unblockFirstMerge = resolve; });
  const service = new RepositoryWorktreeIntegrationService({
    store:projectWorkspaceTestStore(store),
    inspectRepository: async () => inspection(),
    mergeWorktree: async ({ worktreeId }) => {
      if (worktreeId === "wt:1") {
        releaseFirstMerge();
        await firstMergeBlocked;
      }
      state.worktrees.find((item) => item.worktreeId === worktreeId).mergedIntoMain = true;
      state.mainHeadOid = worktreeId === "wt:1" ? "main:2" : "main:3";
      return { mainHead: state.mainHeadOid };
    },
    createConflictWorkspace: async () => ({}),
    createAndLaunchConflictTask: async () => ({})
  });

  const first = service.integrateCompleted("repository:1", "work:1");
  await firstMergeStarted;
  await assert.rejects(
    () => service.integrateCompleted("repository:1", "work:1"),
    (error) => error?.code === "INTEGRATION_ALREADY_RUNNING" && error?.statusCode === 409
  );
  unblockFirstMerge();

  const result = await first;
  assert.equal(result.latestRun.status, "integrated");
  assert.equal(result.latestRun.counts.integrated, 2);
});

test("conflict parser and counters keep Git conflicts separate from other failures", () => {
  assert.deepEqual(conflictFilesFromError(new Error(
    "CONFLICT (content): Merge conflict in a.mjs\nCONFLICT (add/add): Merge conflict in b.swift"
  )), ["a.mjs", "b.swift"]);
  assert.deepEqual(integrationCounts([
    { status: "integrated" }, { status: "already_integrated" },
    { status: "conflict" }, { status: "failed" }, { status: "pending" }
  ]), { total: 5, integrated: 2, conflicts: 1, failed: 1, pending: 1 });
});

test("conflict resolution creates one Project Task in a dedicated Integration Worktree and reuses it", async () => {
  const { store, state, inspection, tasks, sessions } = fixture();
  let workspaceCreations = 0;
  let launches = 0;
  let launchInput = null;
  const service = new RepositoryWorktreeIntegrationService({
    store:projectWorkspaceTestStore(store),
    inspectRepository: async () => inspection(),
    mergeWorktree: async () => {
      throw new Error("CONFLICT (content): Merge conflict in shared.swift");
    },
    createConflictWorkspace: async () => {
      workspaceCreations += 1;
      return {
        worktreeId: "wt:integration",
        path: "/repo-integration",
        branchName: "integration/one"
      };
    },
    createAndLaunchConflictTask: async (input) => {
      launches += 1;
      launchInput = input;
      const task = {
        id: "session:worker-resolution",
        project_id: "work:1",
        legacy_session_id:"session:resolution", processing_job_id:input.integrationRunId,
        processing_source:"worktree_management", active_workspace_id:input.workspace.worktreeId,
        title: input.title
      };
      const session = {
        id: "session:resolution",projectId:task.project_id,
        workerSessionId: task.id,
        status: "running"
      };
      tasks.push(task);
      sessions.set(session.id, session);
      return { task, session };
    }
  });
  const integrated = await service.integrateCompleted("repository:1", "work:1");

  const created = await service.createConflictWorkerSession(
    "repository:1",
    "work:1",
    integrated.latestRun.id,
    { agentId: "agent:1" }
  );
  const reused = await service.createConflictWorkerSession(
    "repository:1",
    "work:1",
    integrated.latestRun.id,
    { agentId: "agent:1" }
  );

  assert.equal(workspaceCreations, 1);
  assert.equal(launches, 1);
  assert.equal(created.reused, false);
  assert.equal(reused.reused, true);
  assert.equal(created.run.status, "conflict_resolution_running");
  assert.equal(created.run.integrationWorktreePath, "/repo-integration");
  assert.equal(created.run.conflictWorkerSessionId, "session:worker-resolution");
  assert.equal(launchInput.project.id, "work:1");
  assert.equal(launchInput.agent.agentId, "agent:1");
  assert.equal(launchInput.workspace.path, "/repo-integration");
  assert.match(launchInput.prompt, /不得推送远端/);
  assert.deepEqual(
    launchInput.prompt.match(/feature\/(one|two)/g),
    ["feature/one", "feature/two"]
  );
  assert.equal(state.mainHeadOid, "main:1");

  state.mainHeadOid = "main:resolved";
  for (const worktree of state.worktrees.filter((item) => !item.isMain)) {
    worktree.mergedIntoMain = true;
  }
  const reconciled = await service.status("repository:1", "work:1");
  assert.equal(reconciled.latestRun.status, "integrated");
  assert.deepEqual(reconciled.latestRun.counts, {
    total: 2, integrated: 2, conflicts: 0, failed: 0, pending: 0
  });
});

test("Integration Runs and per-Worktree results persist in the Corptie store", async () => {
  const directory = await mkdtemp(join(os.tmpdir(), "corptie-integration-store-"));
  const store = new CorptieStore({ dbPath: join(directory, "corptie.sqlite") });
  try {
    await store.initialize();
    const run = store.createRepositoryIntegrationRun({
      repositoryId: "repository:1",
      projectId: "work:1",
      mainHeadBefore: "main:1",
      items: [{
        worktreeId: "wt:1",
        workerSessionId: "session:worker-1",
        branchName: "feature/one",
        sourceHeadOid: "head:1"
      }]
    });
    store.updateRepositoryIntegrationItem(run.id, "wt:1", {
      status: "conflict",
      conflictFiles: ["server.mjs"],
      error: "merge conflict"
    });
    store.updateRepositoryIntegrationRun(run.id, {
      status: "conflicts_detected",
      mainHeadAfter: "main:1",
      completedAt: "2026-08-18T03:00:00.000Z"
    });

    const saved = store.getLatestRepositoryIntegrationRun("repository:1", "work:1");
    assert.equal(saved.status, "conflicts_detected");
    assert.deepEqual(saved.items[0].conflictFiles, ["server.mjs"]);
    assert.equal(saved.items[0].error, "merge conflict");
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
