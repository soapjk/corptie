import { projectWorkspaceTestStore } from "./helpers/projectWorkspaceTestStore.mjs";
import { registerWorkspace } from "../src/application/gitRepositoryRegistrationService.mjs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ProjectApplicationService } from "../src/application/projectApplicationService.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "corptie-work-domain-"));
  const store = new CorptieStore({
    dbPath: join(directory, "corptie.sqlite"),
    configPath: join(directory, "settings.json")
  });
  await store.initialize();
  const agent = store.createAgent({
    id: "agent:worker",
    name: "Worker",
    role: "independentContributor"
  });
  return { directory, store, agent, service: new ProjectApplicationService({ store: projectWorkspaceTestStore(store) }) };
}

test("Work owns exactly one managed Workspace and requires a contributor", async () => {
  const f = await fixture();
  try {
    await assert.rejects(
      () => f.service.createProject({ name: "No_owner" }),
      { code: "PROJECT_CONTRIBUTOR_REQUIRED", field: "contributorAgentIds" }
    );

    const work = await f.service.createProject({
      name: "Quarterly_report",
      profile: "office",
      contributorAgentIds: [f.agent.agentId]
    });
    assert.match(work.workspaceId, /^workspace:/);
    assert.equal(work.profile, "office");
    assert.equal(work.status, "active");
    assert.equal(work.primaryAgentId, f.agent.agentId);
    assert.equal("workspaceIds" in work, false);
    assert.equal("targetDate" in work, false);

    const workspace = f.store.getWorkspace(work.workspaceId);
    assert.deepEqual(f.store.listProjectContributors(work.id).map((item) => ({
      agentId: item.agentId,
      isPrimary: item.isPrimary
    })), [{ agentId: f.agent.agentId, isPrimary: true }]);
    assert.equal(
      f.store.selectAll("PRAGMA table_info(projects)").some((column) => column.name === "contributor_agent_ids_json"),
      false
    );
    assert.equal(
      f.store.selectAll("PRAGMA table_info(tasks)").some((column) => column.name === "main_workspace_id"),
      false
    );
    assert.deepEqual(
      { kind: workspace.kind, ownership: workspace.ownership, status: workspace.status },
      { kind: "managedLocal", ownership: "corptieManaged", status: "pending" }
    );
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});

test("Rebinding a Work from a plain folder to Git preserves Work identity and unique ownership", async () => {
  const f = await fixture();
  try {
    const workspace = f.store.createWorkspace({
      workspaceId: "workspace:linked",
      kind: "linkedLocal",
      ownership: "userManaged",
      rootPath: f.directory
    });
    const work = await f.service.createProject({
      name: "Linked_work",
      workspaceId: workspace.workspaceId,
      contributorAgentIds: [f.agent.agentId]
    });
    assert.equal(work.workspaceId, workspace.workspaceId);
    await assert.rejects(
      () => f.service.createProject({
        name: "Second_owner",
        workspaceId: workspace.workspaceId,
        contributorAgentIds: [f.agent.agentId]
      }),
      { code: "WORKSPACE_ALREADY_BOUND", field: "workspaceId" }
    );
    await assert.rejects(
      () => f.service.updateProject(work.id, { workspaceId: "workspace:other" }),
      { code: "WORKSPACE_NOT_FOUND", field: "workspaceId" }
    );
    const target = join(f.directory, "new-repository");
    await mkdir(target);
    const registered = await registerWorkspace({ dirPath: target, initializeGit: true, store: projectWorkspaceTestStore(f.store) });
    const other = await f.service.createProject({ name: "Other", contributorAgentIds: [f.agent.agentId] });
    const task = f.store.createWorkerSession({ projectId: work.id, title: "Pending", mainAgentId: f.agent.agentId });
    f.store.db.run(
      `INSERT INTO execution_spaces (execution_space_id, project_id, worker_session_id, workspace_id, strategy, status,
        idempotency_key, request_fingerprint, created_at, updated_at)
       VALUES ('sandbox-test', ?, ?, ?, 'managedSandbox', 'running', 'test', 'test', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
      [work.id, task.id, workspace.workspaceId]
    );
    await assert.rejects(f.service.updateProject(work.id, { workspaceId: registered.workspace.workspaceId }),
      { code: "PROJECT_SCOPE_CONFLICT" });
    assert.equal(f.store.getProject(work.id).workspaceId, workspace.workspaceId);
    f.store.db.run("UPDATE execution_spaces SET status='released' WHERE execution_space_id='sandbox-test'");
    const changed = await f.service.updateProject(work.id, { workspaceId: registered.workspace.workspaceId });
    assert.equal(changed.id, work.id);
    assert.equal(f.store.getWorkerSessionWorkspaceContext(task).repository.id, registered.repository.id);
    await assert.rejects(f.service.updateProject(other.id, { workspaceId: changed.workspaceId }),
      { code: "WORKSPACE_ALREADY_BOUND" });
    assert.equal((await f.service.updateProject(other.id, { workspaceId: workspace.workspaceId })).workspaceId, workspace.workspaceId);
  } finally {
    await f.store.close();
    await rm(f.directory, { recursive: true, force: true });
  }
});
