import assert from "node:assert/strict";
import test from "node:test";

import { RepositoryApplicationService, RepositoryNotFoundError } from "../src/application/repositoryApplicationService.mjs";

function fixture() {
  const calls = [];
  const service = new RepositoryApplicationService({
    resolveRepository: (repositoryId) => repositoryId === "repository:one"
      ? { id: repositoryId, mainPath: "/repo/main", mainWorkspaceId: "worktree:main", workspaceCount: 2, pendingWorkspaceCount: 1 }
      : null,
    inspectWorkspaces: async (repository) => {
      calls.push(["workspaces", repository.id]);
      return {
        mainWorktreeId: "worktree:main",
        mainPath: repository.mainPath,
        mainBranch: "main",
        pendingWorktreeCount: 1,
        worktrees: [
          { worktreeId: "worktree:main", availability: "available" },
          { worktreeId: "worktree:feature", availability: "available" }
        ]
      };
    },
    inspectWorkspacePushStatus: async (_project, workspace) => {
      calls.push(["pushStatus", workspace.worktreeId]);
      return {
        available: true,
        pending: workspace.worktreeId === "worktree:main",
        unpushedCommitCount: workspace.worktreeId === "worktree:main" ? 2 : 0
      };
    },
    inspectDevelopmentService: async (repository) => {
      calls.push(["service", repository.id]);
      return { service: { state: "running" } };
    },
    performDevelopmentServiceAction: async (repository, action, input) => {
      calls.push(["action", repository.id, action, input]);
      return { ok: true };
    },
    performWorkspaceAction: async (repository, workspaceId, action, input) => {
      calls.push(["workspaceAction", repository.id, workspaceId, action, input]);
      return { committed: true };
    }
  });
  return { calls, service };
}

test("Repository APIs operate without constructing an Agent Session", async () => {
  const { calls, service } = fixture();
  const repository = await service.readRepository("repository:one");
  const workspaces = await service.listWorkspaces("repository:one", {
    activeWorkspaceId: "worktree:feature"
  });
  const development = await service.runDevelopmentServiceAction("repository:one", "restart", { profileId: "dev" });
  const workspace = await service.runWorkspaceAction("repository:one", "worktree:feature", "commit", { commitMessage: "Save" });
  const preparation = await service.runWorkspaceAction("repository:one", "worktree:feature", "commit-prepare", {});

  assert.equal(repository.repository.pendingWorkspaceCount, 1);
  assert.equal(workspaces.inventory.worktrees.length, 2);
  assert.equal(workspaces.inventory.worktrees[0].gitHubPush.pending, true);
  assert.equal(workspaces.inventory.worktrees[1].gitHubPush.pending, false);
  assert.equal(development.service.state, "running");
  assert.equal(workspace.result.committed, true);
  assert.equal(preparation.action, "commit-prepare");
  assert.deepEqual(calls, [
    ["workspaces", "repository:one"],
    ["service", "repository:one"],
    ["pushStatus", "worktree:main"],
    ["pushStatus", "worktree:feature"],
    ["action", "repository:one", "restart", { profileId: "dev" }],
    ["service", "repository:one"],
    ["workspaceAction", "repository:one", "worktree:feature", "commit", { commitMessage: "Save" }],
    ["workspaces", "repository:one"],
    ["workspaceAction", "repository:one", "worktree:feature", "commit-prepare", {}],
    ["workspaces", "repository:one"]
  ]);
});

test("unknown Repository ids fail before a product operation runs", async () => {
  const { service } = fixture();
  await assert.rejects(
    () => service.readRepository("missing"),
    (error) => error instanceof RepositoryNotFoundError && error.code === "REPOSITORY_NOT_FOUND"
  );
});

test("workspace listing inspects only main and the active workspace for push status", async () => {
  const { calls, service } = fixture();
  const workspaces = await service.listWorkspaces("repository:one");

  assert.equal(workspaces.inventory.worktrees[0].gitHubPush.pending, true);
  assert.equal(workspaces.inventory.worktrees[1].gitHubPush, null);
  assert.deepEqual(
    calls.filter(([kind]) => kind === "pushStatus"),
    [["pushStatus", "worktree:main"]]
  );
});

test("workspace status without an active binding never falls back to a full management scan", async () => {
  const { service } = fixture();
  service.inspectWorkspaces = async (_project, options) => {
    assert.equal(options.inspectionLevel, "session");
    return { mainWorktreeId: "worktree:main", worktrees: [] };
  };
  await service.listWorkspaces("repository:one");
});
