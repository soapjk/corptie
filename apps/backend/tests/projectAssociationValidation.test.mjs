import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ProjectApplicationService } from "../src/application/projectApplicationService.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { projectWorkspaceTestStore } from "./helpers/projectWorkspaceTestStore.mjs";

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "corptie-association-validation-"));
  const store = new CorptieStore({ dbPath: join(directory, "corptie.sqlite"), configPath: join(directory, "settings.json") });
  await store.initialize();
  const contributor = store.createAgent({ id: "agent:contributor", name: "Contributor", role: "independentContributor" });
  return { directory, store, contributor, service: new ProjectApplicationService({ store: projectWorkspaceTestStore(store) }) };
}

function registerRepository(store, repositoryId) {
  const observedAt = "2026-08-17T00:00:00.000Z";
  store.upsertGitWorkspaceSnapshot({
    repository: { id: repositoryId, commonGitDirCanonicalPath: `/tmp/${repositoryId}/.git`, discoveredAt: observedAt, lastValidatedAt: observedAt },
    worktrees: [{
      worktreeId: `worktree:${repositoryId}`, repositoryId, path: `/tmp/${repositoryId}`,
      canonicalPath: `/tmp/${repositoryId}`, gitDirCanonicalPath: `/tmp/${repositoryId}/.git`,
      isMain: true, availability: "available", headOid: "b".repeat(40), branchRef: "refs/heads/main",
      branchName: "main", isDetached: false, isLocked: false, lockReason: null,
      isPrunable: false, pruneReason: null, inventoryVersion: "inventory:validation", observedAt
    }],
    inventoryVersion: "inventory:validation", observedAt
  });
  return store.getGitRepository(repositoryId);
}

test("Project input exposes only the clean Project schema", async () => {
  const f = await fixture();
  try {
    for (const field of ["idealState", "priority", "targetDate", "workspaceIds", "relatedProjectIds"]) {
      await assert.rejects(
        () => f.service.createProject({
          name: "Legacy payload", contributorAgentIds: [f.contributor.agentId],
          [field]: field.endsWith("Ids") ? [] : "legacy"
        }),
        { code: "UNKNOWN_FIELD", field }
      );
    }
    assert.equal(f.store.listProjects().length, 0);
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("Git repository is an optional capability of a Workspace", async () => {
  const f = await fixture();
  try {
    const repository = registerRepository(f.store, "repository:scope");
    assert.ok(repository.workspaceId);
    assert.equal(f.store.getWorkspace(repository.workspaceId).kind, "linkedLocal");
    const project = await f.service.createProject({
      name: "Software_Project", profile: "software", workspaceId: repository.workspaceId,
      contributorAgentIds: [f.contributor.agentId]
    });
    const task = await f.service.createWorkerSession({
      projectId: project.id, title: "Valid_task",
      mainAgentId: f.contributor.agentId
    });
    assert.equal("main_workspace_id" in task, false);
    assert.equal(f.store.getWorkerSessionWorkspaceContext(task).repository.id, repository.id);
    await assert.rejects(
      () => f.service.createWorkerSession({ projectId: project.id, title: "Foreign_repository", mainWorkspaceId: "repository:other" }),
      { code: "UNKNOWN_FIELD", field: "mainWorkspaceId" }
    );
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("Project contributor associations remain available and in scope", async () => {
  const f = await fixture();
  try {
    const assistant = f.store.createAgent({ name: "Assistant", role: "assistant" });
    const legacyRoleProject = await f.service.createProject({
      name: "Legacy_role_contributor", contributorAgentIds: [assistant.agentId]
    });
    assert.deepEqual(legacyRoleProject.contributorAgentIds, [assistant.agentId]);
    const project = await f.service.createProject({ name: "Scoped", contributorAgentIds: [f.contributor.agentId] });
    await f.service.createWorkerSession({ projectId: project.id, title: "Owned_task", mainAgentId: f.contributor.agentId });
    await assert.rejects(
      () => f.service.updateProject(project.id, { contributorAgentIds: [] },
        { autoAdvanceSessions:true, autoCleanupSessions:true, revision:0 }),
      { code: "PROJECT_SCOPE_CONFLICT", field: "contributorAgentIds" }
    );
    assert.deepEqual((await f.service.getProject(project.id)).sessionAutomation, project.sessionAutomation);
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});
