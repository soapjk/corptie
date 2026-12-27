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
    for (const field of ["idealState", "priority", "targetDate", "workspaceIds", "relatedProjectIds", "contributorAgentIds", "primaryAgentId"]) {
      await assert.rejects(
        () => f.service.createProject({
          name: "Legacy payload",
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

test("automation saves independently of TaskSession roles", async () => {
  const f = await fixture();
  try {
    const project = await f.service.createProject({ name: "Scoped" });
    const other = f.store.createAgent({ name: "Other" });
    for (const agent of [f.contributor, other]) {
      await f.service.createWorkerSession({ projectId: project.id, title: agent.name, mainAgentId: agent.agentId });
    }
    const settings = { autoAdvanceSessions: true, autoCleanupSessions: true, revision: 0 };
    const updated = await f.service.updateProject(project.id, {}, settings);
    assert.deepEqual(updated.sessionAutomation, { ...settings, revision: 1 });
    for (const field of ["contributorAgentIds", "primaryAgentId"]) {
      await assert.rejects(f.service.updateProject(project.id, { [field]: null }),
        { code: "UNKNOWN_PATCH_FIELD", field });
    }
    assert.deepEqual(await f.service.getProject(project.id), updated);
    assert.deepEqual(f.store.auditProjectWorkerSessionAssociations(), []);
    await assert.rejects(f.service.createWorkerSession({ projectId: project.id, title: "Missing", mainAgentId: "gone" }),
      { code: "AGENT_NOT_FOUND" });
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});
