import {projectWorkspaceTestStore} from "./helpers/projectWorkspaceTestStore.mjs";
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ManagedSandboxStartupCoordinator } from "../src/application/managedSandboxStartupCoordinator.mjs";
import { TaskDeletionService } from "../src/application/taskDeletionService.mjs";
import { createTaskWorktreeOperations } from "../src/application/taskWorktreeOperations.mjs";
import { ProjectApplicationService } from "../src/application/projectApplicationService.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { retireSessionProjection } from "../src/store/sessionErasure.mjs";

for (const { dispatchInitialTurn, refuse } of [
  { dispatchInitialTurn: true }, { dispatchInitialTurn: false }, { dispatchInitialTurn: false, refuse: true }
]) test(refuse ? "discard an unbound failed sandbox without changing its source directory"
  : `managed Sandbox persists its execution space before initial dispatch (dispatch=${dispatchInitialTurn})`, {timeout:15000}, async () => {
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
    }));
    const previous = store.createAgent({ id: "agent:previous", name: "Previous" });
    store.db.run("INSERT INTO project_session_role_history(project_id, role_id) VALUES (?, ?)",
      [project.id, previous.agentId]);
    const task = (await projectService.createWorkerSession({
      id: "session:plain", projectId: project.id, title: "Write_docs", mainAgentId: agent.agentId
    }, dispatchInitialTurn ? {} : { creationPending: true, creationOrigin: { originType: "direct_user", operationId: "session:plain" } }));
    store.createSession({ id: "session:source", provider: "codex-app-server", title: "Project discussion",
      sessionKind: "projectChat", projectId: project.id, agentId: agent.agentId, cwd: source });
    store.createLogicalSessionRoute({ logicalSessionId: "logical:source", legacySessionId: "session:source",
      providerId: "codex-app-server", providerSessionId: "sandbox-source", providerThreadId: "sandbox-source",
      sessionKind: "projectChat", projectId: project.id, boundCwd: source, sessionName: "Project discussion" });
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
        if (refuse) throw new Error("provider refused");
        assert.equal(input.reservedSessionId, task.id);
        store.upsertSession({
          id: task.id, status: "idle", title: "Write docs", provider: "codex-app-server",
          agentId: agent.agentId, sessionKind: "worker", projectId: project.id,
          workerSessionId: task.id, cwd: createdCwd, external: {
            provider: "codex-app-server", threadId: "sandbox-thread", cwd: createdCwd
          }, deferWorkerSessionProjection: true
        });
        store.createLogicalSessionRoute({
          logicalSessionId: task.id, legacySessionId: task.id,
          providerThreadId: "sandbox-thread", providerSessionId: "sandbox-thread",
          sessionKind: "worker", projectId: project.id, providerId: "codex-app-server", boundCwd: createdCwd, sessionName: "Write docs"
        });
        return store.getSession(task.id);
      },
      async activateSession(input) {
        if (input.dispatchInitialTurn) {
          dispatches++;
          assert.equal(store.getWorkerSession(task.id).legacy_session_id, task.id);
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
      workerSessionId: task.id, assigneeAgentId: agent.agentId,
      providerId: "codex-app-server", idempotencyKey: "plain-start",
      sourceSessionId: "logical:source", dispatchInitialTurn, ...(dispatchInitialTurn ? { initialPrompt: "Start here" } : {})
    };
    const authorization = {
      providerId: "codex-app-server", projectId: project.id, workspaceId: "workspace:plain",
      workspaceRootPath: source, workspaceUpdatedAt: store.getWorkspace("workspace:plain").updatedAt,
      executionStrategy: "managedSandbox"
    };

    if (refuse) {
      await assert.rejects(coordinator.start(command, authorization), /provider refused/);
      assert.equal(store.getProjectForSessionCreation(project.id).lastRoleId, previous.agentId);
      const status = await port.readDesktopCreationOperation(task.id);
      assert.equal(status.canDiscard, true, JSON.stringify(status));
      const { inspectWorkerSessionWorktree } = createTaskWorktreeOperations({ store: port });
      const deletion = new TaskDeletionService({
        store: port, inspectWorktree: inspectWorkerSessionWorktree,
        authorize: ({ actor, task }) => port.readWorkerSessionDeletionAuthorization(actor, task.id),
        removeWorktree: async () => assert.fail("no Git access"),
        deleteSession: async () => assert.fail("no Provider session"),
        handleArtifacts: async ({ artifacts }) => assert.deepEqual(artifacts, []),
        cleanupExecutionSpaces: (id, operationId) => coordinator.cleanupForWorkerSessionDeletion(id, operationId)
      });
      const result = await deletion.deleteFailedStartupSession(status.reservedSessionId,
        { type: "user", id: "user:local-macos" }, status);
      assert.equal(result.deleted, true);
      assert.deepEqual(store.listSessionsByWorkerSession(task.id), []);
      assert.equal(store.selectOne("SELECT 1 FROM sessions WHERE id=?", [status.reservedSessionId]), null);
      assert.equal(store.selectOne("SELECT 1 FROM execution_spaces WHERE reserved_session_id=?", [status.reservedSessionId]), null);
      await assert.rejects(access(createdCwd), {code: "ENOENT"});
      assert.equal(await readFile(join(source, "brief.md"), "utf8"), "original");
      return;
    }
    const started = await coordinator.start(command, authorization);

    assert.equal(started.status, "ready");
    assert.equal(store.getProjectForSessionCreation(project.id).lastRoleId, dispatchInitialTurn ? previous.agentId : agent.agentId);
    assert.equal(started.receipt.executionStrategy, "managedSandbox");
    assert.notEqual(createdCwd, source);
    assert.equal(await readFile(join(createdCwd, "brief.md"), "utf8"), "original");
    await writeFile(join(createdCwd, "brief.md"), "sandbox change");
    assert.equal(await readFile(join(source, "brief.md"), "utf8"), "original");
    const execution = store.selectOne("SELECT * FROM execution_spaces WHERE worker_session_id=?", [task.id]);
    assert.equal(execution.status, "ready");
    assert.equal(execution.strategy, "managedSandbox");
    assert.equal(store.getWorkerSession(task.id).legacy_session_id, task.id);
    assert.equal((await coordinator.start(command, authorization)).idempotentReplay, true);
    assert.equal(dispatches, dispatchInitialTurn ? 1 : 0);
    assert.equal(started.turnDispatch.status, dispatchInitialTurn ? "accepted" : "deferred");
    store.db.run("UPDATE execution_spaces SET receipt_json=json_set(receipt_json,'$.providerResourceId','other') WHERE execution_space_id=?",
      [execution.execution_space_id]);
    await assert.rejects(coordinator.start(command, authorization), { code: "START_READY_COMMIT_CONFLICT" });
    store.db.run("UPDATE execution_spaces SET receipt_json=? WHERE execution_space_id=?", [execution.receipt_json, execution.execution_space_id]);
    assert.equal(dispatches, dispatchInitialTurn ? 1 : 0);
    const { inspectWorkerSessionWorktree } = createTaskWorktreeOperations({
      store: port, gitWorkspaces: {inspectWorkerSessionDeletionRecovery: async () => null}
    });
    const deletion = new TaskDeletionService({
      store: port, inspectWorktree: inspectWorkerSessionWorktree,
      authorize: ({ actor, task }) => port.readWorkerSessionDeletionAuthorization(actor, task.id),
      removeWorktree: async () => assert.fail("no Git access"),
      handleArtifacts: async ({ artifacts }) => assert.deepEqual(artifacts, []),
      deleteSession: async id => {
        assert.equal(id, task.id);
        store.deleteSession(id);
        retireSessionProjection(store.db, id, { erasing: true });
      },
      cleanupExecutionSpaces: async (id, operationId) => {
        assert.equal((await port.getWorkerSession(id)).deletion_status, "deleting");
        const denied = {code: "TASK_DELETE_FORBIDDEN"};
        await assert.rejects(coordinator.cleanupForWorkerSessionDeletion(id, "wrong"), denied);
        await assert.rejects(coordinator.cleanupForWorkerSessionDeletion("logical:source", operationId), denied);
        const context = {root: coordinator.root, now: new Date().toISOString()};
        await assert.rejects(port.releaseManagedSandboxStartup(context, execution.execution_space_id, id, "wrong"), denied);
        const changePath = path => store.db.run("UPDATE execution_spaces SET root_path=? WHERE execution_space_id=?",
          [path, execution.execution_space_id]);
        changePath(join(coordinator.root, "other"));
        await assert.rejects(coordinator.cleanupForWorkerSessionDeletion(id, operationId), {code: "EXECUTION_SPACE_PATH_INVALID"});
        changePath(execution.root_path);
        assert.equal(await readFile(join(createdCwd, "brief.md"), "utf8"), "sandbox change");
        await coordinator.cleanupForWorkerSessionDeletion(id, operationId);
      }
    });
    const { operation } = await deletion.request(task.id, {idempotencyKey:"delete-sandbox"}, {type:"user",id:"user:local-macos"});
    await deletion.inFlight.get(operation.operationId);
    const settled = await deletion.getOperation(operation.operationId);
    assert.equal(settled.state, "succeeded", settled.errorMessage);
    await assert.rejects(coordinator.cleanupForWorkerSessionDeletion(task.id, operation.operationId), {code:"TASK_DELETE_FORBIDDEN"});
    await assert.rejects(access(createdCwd));
    assert.equal(await readFile(join(source, "brief.md"), "utf8"), "original");
    const released = store.selectOne("SELECT status,released_at FROM execution_spaces WHERE worker_session_id=?", [task.id]);
    assert.equal(released.status, "released");
    assert.ok(released.released_at);
    assert.ok(store.getSession("session:source"));
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
