import {projectWorkspaceTestStore} from "./helpers/projectWorkspaceTestStore.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { WorkerSessionWorkspaceService } from "../src/application/taskWorkspaceService.mjs";

function createService(overrides = {}) {
  const calls = [];
  const service = new WorkerSessionWorkspaceService({
    store: projectWorkspaceTestStore({
      getWorkerSessionWorkspaceContext() {
        return overrides.workspaceContext === null
          ? { workspace: null, repository: null }
          : overrides.workspaceContext ?? {
            workspace: { workspaceId: "workspace:one" },
            repository: { id: "repository:one" }
          };
      },
      getLogicalSessionByLegacySessionId(sessionId) {
        calls.push(["route", sessionId]);
        return overrides.route ?? null;
      }
    }),
    requireRepository: async (repositoryId) => {
      calls.push(["project", repositoryId]);
      return { id: repositoryId, mainPath: "/repo" };
    },
    inspectRepository: async (...args) => {
      calls.push(["inspect", ...args]);
      return overrides.inspection ?? { worktrees: [] };
    },
    ensureWorktree: async (input) => {
      calls.push(["ensure", input]);
      return overrides.ensured ?? {
        worktreeId: "worktree:new",
        path: "/repo-task-one",
        branchName: "task/one",
        headOid: "abc",
        reused: false
      };
    },
    restoreMissingWorktree: async (input) => {
      calls.push(["restore", input]);
      return overrides.restored;
    },
    accessWorkspace: async (path) => {
      calls.push(["access", path]);
      if (overrides.accessError) throw overrides.accessError;
    }
  });
  return { service, calls };
}

const task = {
  id: "logical:one"
};

test("project maintenance checkout seeds new Tasks, while a routed Task keeps its existing checkout", async () => {
  const binding = { repositoryId: "repository:one", projectId: "project:two", worktreeId: "wt:release",
    revision: 1, branchName: "release", status: "ready" };
  const scopedWorkerSession = { ...task, project_id: binding.projectId };
  const existing = { worktreeId: "wt:existing", path: "/existing", branchName: "task/one",
    availability: "available", isMain: false, dirty: true, headOid: "abc" };
  const { service, calls } = createService({ workspaceContext: { workspace: { workspaceId: "workspace:linked" }, repository: null },
    route: { activeWorkspaceId: existing.worktreeId },
    inspection: { worktrees: [existing] } });
  Object.assign(service.store, {
    getProjectGitBinding: () => binding,
    getGitWorktree: id => ({ worktreeId: id, canonicalPath: "/" + id, path: "/alias" }),
    getWorktreeProjectId: () => binding.projectId,
    listProjectGitBindings: () => [binding]
  });
  const onDirectoryReady = () => assert.fail("Only the Git checkout may signal a reserved directory");
  await service.ensure({ task: scopedWorkerSession, onDirectoryReady });
  assert.deepEqual(calls, [["access", "/wt:release"], ["ensure", { repositoryId: binding.repositoryId,
    projectId: binding.projectId, projectGitBinding: binding, workingDirectory: "/wt:release", workerSessionId: task.id,
    onDirectoryReady }]]);
  Object.assign(binding, { worktreeId: "wt:next", branchName: "next", revision: 2 });
  const result = await service.ensure({ task: scopedWorkerSession, session: { id: "session:one" } });
  assert.equal(result.path, "/existing");
  assert.equal(result.requiresSessionTransition, false);
  assert.deepEqual(calls.slice(2).map(([name]) => name), ["access", "route", "inspect"]);
  assert.equal(calls.at(-1)[1], "/wt:next");
  binding.status = "unavailable";
  await assert.rejects(service.ensure({ task: scopedWorkerSession }), { code: "PROJECT_GIT_BINDING_UNAVAILABLE" });
  assert.equal(calls.length, 5);
});

test("first execution skips management inspection and directly ensures the deterministic Worktree", async () => {
  const { service, calls } = createService();
  const result = await service.ensure({ task });

  assert.equal(result.worktreeId, "worktree:new");
  assert.equal(result.requiresSessionTransition, false);
  assert.deepEqual(calls.map(([name]) => name), ["project", "access", "ensure"]);
  assert.deepEqual(calls[2][1], {
    repositoryId: "repository:one",
    workingDirectory: "/repo",
    workerSessionId: "logical:one"
  });
});

test("existing Session execution preserves route inspection and Worktree reuse semantics", async () => {
  const existing = {
    worktreeId: "worktree:existing",
    canonicalPath: "/canonical-existing",
    path: "/existing",
    branchName: "task/one",
    headOid: "def",
    availability: "available",
    isMain: false
  };
  const { service, calls } = createService({
    route: { activeWorkspaceId: existing.worktreeId, logicalSessionId: "logical:one" },
    inspection: { worktrees: [existing] }
  });
  const result = await service.ensure({ task, session: { id: "session:one" } });

  assert.deepEqual(result, {
    worktreeId: existing.worktreeId,
    path: existing.canonicalPath,
    branchName: existing.branchName,
    headOid: existing.headOid,
    reused: true,
    requiresSessionTransition: false
  });
  assert.deepEqual(calls.map(([name]) => name), ["project", "access", "route", "inspect"]);
});

test("a stale registered Worktree is rebuilt from its preserved task branch", async () => {
  const stale = {
    worktreeId: "worktree:stale",
    path: "/repo-task-one",
    branchName: "task/one",
    availability: "prunable",
    isMain: false
  };
  const { service, calls } = createService({
    route: { activeWorkspaceId: stale.worktreeId, logicalSessionId: "logical:one" },
    inspection: { worktrees: [stale] },
    restored: {
      restored: {
        worktreeId: "worktree:restored",
        canonicalPath: "/repo-task-one",
        path: "/repo-task-one",
        branchName: "task/one",
        headOid: "restored-head"
      }
    }
  });

  const result = await service.ensure({ task, session: { id: "session:one" } });

  assert.deepEqual(result, {
    worktreeId: "worktree:restored",
    path: "/repo-task-one",
    branchName: "task/one",
    headOid: "restored-head",
    reused: false,
    rebuilt: true,
    requiresSessionTransition: true
  });
  assert.deepEqual(calls.map(([name]) => name), ["project", "access", "route", "inspect", "restore"]);
  assert.deepEqual(calls.at(-1)[1], { logicalSessionId: "logical:one" });
});

test("a missing Worktree inventory record is recreated through the deterministic Task branch", async () => {
  const { service, calls } = createService({
    route: { activeWorkspaceId: "worktree:missing", logicalSessionId: "logical:one" },
    inspection: { worktrees: [] }
  });

  const result = await service.ensure({ task, session: { id: "session:one" } });

  assert.equal(result.worktreeId, "worktree:new");
  assert.equal(result.rebuilt, true);
  assert.equal(result.requiresSessionTransition, true);
  assert.deepEqual(calls.map(([name]) => name), ["project", "access", "route", "inspect", "ensure"]);
  assert.deepEqual(calls.at(-1)[1], {
    repositoryId: "repository:one",
    workingDirectory: "/repo",
    workerSessionId: "logical:one"
  });
});

test("Worktree rebuild failure is stable, actionable, and never falls back to a new branch", async () => {
  const stale = {
    worktreeId: "worktree:stale",
    path: "/repo-task-one",
    branchName: "task/one",
    availability: "prunable",
    isMain: false
  };
  const { service, calls } = createService({
    route: { activeWorkspaceId: stale.worktreeId, logicalSessionId: "logical:one" },
    inspection: { worktrees: [stale] }
  });
  service.restoreMissingWorktree = async () => {
    calls.push(["restore-failed"]);
    throw new Error("The original branch task/one no longer exists.");
  };

  await assert.rejects(
    service.ensure({ task, session: { id: "session:one" } }),
    (error) => error.code === "WORKTREE_REBUILD_FAILED"
      && error.statusCode === 409
      && /task\/one no longer exists/.test(error.message)
  );
  assert.equal(calls.some(([name]) => name === "ensure"), false);
});

test("missing Workspace remains an explicit 409 business error before Git access", async () => {
  const { service, calls } = createService({ workspaceContext: null });
  await assert.rejects(
    service.ensure({ task: { id: "logical:no-workspace" } }),
    (error) => error.code === "WORKSPACE_REQUIRED" && error.statusCode === 409
  );
  assert.deepEqual(calls, []);
});

test("stale and inaccessible Workspace bindings report distinct actionable errors", async () => {
  const stale = createService();
  stale.service.requireRepository = async () => {
    const error = new Error("missing");
    error.code = "REPOSITORY_NOT_FOUND";
    throw error;
  };
  await assert.rejects(
    stale.service.ensure({ task }),
    (error) => error.code === "WORKSPACE_BINDING_INVALID" && /重新绑定/.test(error.message)
  );

  const inaccessible = createService({ accessError: Object.assign(new Error("denied"), { code: "EACCES" }) });
  await assert.rejects(
    inaccessible.service.ensure({ task }),
    (error) => error.code === "WORKSPACE_UNAVAILABLE" && /磁盘挂载/.test(error.message)
  );
});
