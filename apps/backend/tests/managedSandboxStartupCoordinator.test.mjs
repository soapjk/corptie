import {projectWorkspaceTestStore} from "./helpers/projectWorkspaceTestStore.mjs";
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ManagedSandboxStartupCoordinator } from "../src/application/managedSandboxStartupCoordinator.mjs";
import { ProjectApplicationService } from "../src/application/projectApplicationService.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";

for (const dispatchInitialTurn of [true, false]) test(`managed Sandbox persists its execution space before initial dispatch (dispatch=${dispatchInitialTurn})`, {timeout:15000}, async () => {
  const directory = await mkdtemp(join(tmpdir(), "corptie-managed-sandbox-"));
  const source = join(directory, "source");
  const dataRoot = join(directory, "data");
  const store = new CorptieStore({
    dbPath: join(dataRoot, "db.sqlite"), configPath: join(dataRoot, "config.json")
  });
  try {
    await store.initialize();
    await import("node:fs/promises").then(({ mkdir }) => mkdir(source, { recursive: true }));
    await mkdir(join(source, ".git"));
    await writeFile(join(source, "AGENTS.md"), "test instructions");
    await writeFile(join(source, "brief.md"), "original");
    const projectService = new ProjectApplicationService({ store:projectWorkspaceTestStore(store) });
    const agent = store.createAgent({ id: "agent:worker", name: "Worker", role: "independentContributor" });
    store.createWorkspace({ workspaceId: "workspace:plain", kind: "linkedLocal", ownership: "userManaged", rootPath: source });
    const project = (await projectService.createProject({
      id: "work:plain", name: "Plain", workspaceId: "workspace:plain",
      contributorAgentIds: [agent.agentId]
    }));
    const task = (await projectService.createTask({
      id: "task:plain", projectId: project.id, title: "Write_docs", mainAgentId: agent.agentId
    }));
    store.createSession({ id: "session:source", provider: "codex-app-server", title: "Project discussion",
      sessionKind: "projectChat", projectId: project.id, agentId: agent.agentId, cwd: source });
    store.createLogicalSessionRoute({ logicalSessionId: "logical:source", legacySessionId: "session:source",
      providerId: "codex-app-server", providerSessionId: "sandbox-source", providerThreadId: "sandbox-source",
      boundCwd: source, sessionName: "Project discussion" });
    let createdCwd = null;
    const sessionStarted = Promise.withResolvers();
    const port = projectWorkspaceTestStore(store);
    let filesReady = false;
    let dispatches = 0;
    const startupStore = Object.create(port);
    Object.defineProperty(startupStore, "recordManagedSandboxPrepared", {value: async (...args) => {
      // A serial implementation cannot finish this barrier.
      await sessionStarted.promise;
      const result = await port.recordManagedSandboxPrepared(...args);
      filesReady = true;
      return result;
    }});
    const providerProjectSessionPort = {
      async createSession(input) {
        createdCwd = input.workspace.canonicalWorktreePath;
        assert.equal(await readFile(join(createdCwd, "AGENTS.md"), "utf8"), "test instructions");
        sessionStarted.resolve();
        store.createSession({
          id: "codex:sandbox", title: "Write docs", provider: "codex-app-server",
          agentId: agent.agentId, sessionKind: "worker", projectId: project.id,
          taskId: task.id, cwd: createdCwd, external: {
            provider: "codex-app-server", threadId: "sandbox-thread", cwd: createdCwd
          }, deferTaskProjection: true
        });
        store.createLogicalSessionRoute({
          logicalSessionId: "logical:sandbox", legacySessionId: "codex:sandbox",
          providerThreadId: "sandbox-thread", providerSessionId: "sandbox-thread",
          providerId: "codex-app-server", boundCwd: createdCwd, sessionName: "Write docs"
        });
        return store.getSession("codex:sandbox");
      },
      async activateSession(input) {
        if (input.dispatchInitialTurn) {
          dispatches++;
          assert.equal(store.getTask(task.id).current_session_id, "codex:sandbox");
          assert.equal(input.initialPrompt, "Start here");
        }
        assert.equal(filesReady, true);
        await assert.rejects(access(join(createdCwd, ".git")), {code:"ENOENT"});
        return {
          providerResourceId: "sandbox-thread",
          toolContractHash: "a".repeat(64),
          instructionSourcesHash: "b".repeat(64)
        };
      },
      async compensateSession() {}
    };
    const coordinator = new ManagedSandboxStartupCoordinator({
      store:startupStore, providerProjectSessionPort, root: join(dataRoot, "execution-spaces")
    });
    const command = {
      taskId: task.id, assigneeAgentId: agent.agentId, expectedTaskVersion: task.resource_version,
      providerId: "codex-app-server", idempotencyKey: "plain-start",
      sourceSessionId: "logical:source", dispatchInitialTurn, ...(dispatchInitialTurn ? { initialPrompt: "Start here" } : {})
    };
    const authorization = {
      providerId: "codex-app-server", projectId: project.id, workspaceId: "workspace:plain",
      workspaceRootPath: source, workspaceUpdatedAt: store.getWorkspace("workspace:plain").updatedAt,
      executionStrategy: "managedSandbox"
    };

    const started = await coordinator.start(command, authorization);

    assert.equal(started.status, "ready");
    assert.equal(started.receipt.executionStrategy, "managedSandbox");
    assert.notEqual(createdCwd, source);
    assert.equal(await readFile(join(createdCwd, "brief.md"), "utf8"), "original");
    await writeFile(join(createdCwd, "brief.md"), "sandbox change");
    assert.equal(await readFile(join(source, "brief.md"), "utf8"), "original");
    const execution = store.selectOne("SELECT * FROM execution_spaces WHERE task_id=?", [task.id]);
    assert.equal(execution.status, "ready");
    assert.equal(execution.strategy, "managedSandbox");
    assert.equal(store.getTask(task.id).current_session_id, "codex:sandbox");
    assert.equal((await coordinator.start(command, authorization)).idempotentReplay, true);
    assert.equal(dispatches, dispatchInitialTurn ? 1 : 0);
    assert.equal(started.turnDispatch.status, dispatchInitialTurn ? "accepted" : "deferred");
    store.markTaskDeletion(task.id, "deleting", null);
    await coordinator.cleanupForTaskDeletion(task.id);
    await assert.rejects(access(createdCwd));
    assert.equal(await readFile(join(source, "brief.md"), "utf8"), "original");
    assert.equal(store.selectOne("SELECT status FROM execution_spaces WHERE task_id=?", [task.id]).status, "released");
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
