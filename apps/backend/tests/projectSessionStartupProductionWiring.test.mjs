import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ProjectSessionStartApplicationService } from "../src/application/projectSessionStartApplicationService.mjs";
import { ProjectSessionStartupCoordinator } from "../src/application/projectSessionStartupCoordinator.mjs";
import { ProjectApplicationService } from "../src/application/projectApplicationService.mjs";
import { SessionCollaborationService } from "../src/application/sessionCollaborationService.mjs";
import { AsyncCollaborationCore } from "../src/application/asyncCoordinationServices.mjs";
import { handleCollaborationHttpRequest } from "../src/collaboration/collaborationHttpApi.mjs";
import {
  callCollaborationDynamicTool
} from "../src/collaboration/collaborationDynamicTools.mjs";
import { CollaborationHttpClient } from "../src/mcp/collaborationHttpClient.mjs";
import { projectWorkspaceTestStore } from "./helpers/projectWorkspaceTestStore.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";

const COMMIT = "a".repeat(40);
const TREE = "b".repeat(40);

for (const kind of ["projectChat", "worker", "child"]) {
  test(`Dynamic Tool and real HTTP create one independent Worker Session from ${kind}`, () => createIndependent(kind));
}

async function createIndependent(sourceKind) {
  const directory = await mkdtemp(join(tmpdir(), "corptie-start-production-wiring-"));
  const store = new CorptieStore({
    dbPath: join(directory, "db.sqlite"), configPath: join(directory, "config.json")
  });
  let server;
  try {
    await store.initialize({ resolveDataPath: false });
    store.testDefaultProviderId = "test-provider";
    const port = projectWorkspaceTestStore(store);
    const core = new AsyncCollaborationCore({ store: port });
    const projectService = new ProjectApplicationService({ store: port });
    const agent = store.createAgent({
      id: "agent:worker", name: "Worker", role: "independentContributor"
    });
    const now = new Date().toISOString();
    const worktreePath = join(directory, "worktree");
    store.createWorkspace({
      workspaceId: "workspace:one", kind: "linkedLocal", ownership: "userManaged", rootPath: directory
    });
    store.db.run(
      "INSERT INTO git_repositories (repository_id, workspace_id, common_git_dir, discovered_at, last_validated_at) VALUES (?, ?, ?, ?, ?)",
      ["repository:one", "workspace:one", join(directory, ".git"), now, now]
    );
    store.db.run(
      `INSERT INTO git_worktrees (worktree_id, repository_id, path, canonical_path, git_dir,
       is_main, availability, head_oid, branch_ref, branch_name, detached, inventory_version,
       observed_at, raw_json) VALUES ('worktree:one','repository:one',?,?,?,0,'available',?,
       'refs/heads/task/one','task/one',0,'inventory:one',?,'{}')`,
      [worktreePath, worktreePath, join(directory, ".git", "worktrees", "one"), COMMIT, now]
    );
    const project = await projectService.createProject({
      id: "work:one", name: "Project",
      workspaceId: "workspace:one"
    });
    const openSource = async (name, sessionKind, parent = null) => {
      const logicalSessionId = `session:${name}`;
      const sessionId = sessionKind === "worker" ? logicalSessionId : `provider:${name}`;
      if (sessionKind === "worker") store.createWorkerSession({ id: logicalSessionId,
        title: name, projectId: project.id, mainAgentId: agent.agentId, parentWorkerSessionId: parent?.id },
        {}, { expectedParentResourceVersion: parent?.ownership_revision });
      store.createSession({ id: sessionId, title: name, provider: "test-provider", agentId: agent.agentId,
        sessionKind, projectId: project.id, workerSessionId: sessionKind === "worker" ? logicalSessionId : null,
        cwd: directory });
      store.createLogicalSessionRoute({ logicalSessionId, legacySessionId: sessionId,
        providerThreadId: `thread:${name}`, providerSessionId: `provider:${name}`,
        providerId: "test-provider", boundCwd: directory, sessionName: name, projectId: project.id, sessionKind });
      await core.bindSession({ agentId: agent.agentId, sessionId });
      return sessionId;
    };
    if (sourceKind !== "projectChat") await openSource("other", "worker");
    const sourceId = await openSource("source", sourceKind === "projectChat" ? "projectChat" : "worker",
      sourceKind === "child" ? store.getWorkerSession("session:other") : null);
    const sourceLogical = store.getLogicalSession("session:source");
    const creationMessage = store.createUserMessageDelivery({
      deliveryId: "delivery:create-task",
      messageId: "message:create-task",
      sessionId: sourceId,
      binding: sourceLogical.activeBinding,
      agentId: agent.agentId,
      text: "请创建一个新的 Task 来完成这项工作",
      source: { type: "desktop" }
    });
    store.updateMessageDelivery(creationMessage.delivery.deliveryId, {
      status: "accepted", providerTurnId: "turn:create-task",
      providerAcknowledgedAt: new Date().toISOString()
    });
    const creationEvent = store.getSessionEvent("user-message:message:create-task");
    store.upsertSessionTurn({ sessionId: sourceId, ...sourceLogical.activeBinding,
      turnId: "turn:create-task", executionStatus: "running", startedAt: now });
    let applicationService;
    let workerProjectionId;
    const calls = { create: 0, bind: 0, activate: 0 };
    const coordinator = new ProjectSessionStartupCoordinator({
      store: port,
      authorizeStart: (command) => applicationService.authorize(command),
      prepareWorktree: async ({ startupOperationId }) => ({
        repositoryId: "repository:one", worktreeId: "worktree:one",
        canonicalWorktreePath: worktreePath,
        headIdentity: { kind: "branch", branch: "task/one" },
        sourceCommitOid: COMMIT, sourceTreeOid: TREE, baseRef: "main",
        repositoryInventoryVersion: "inventory:one", workspaceResourceVersion: 1,
        createdByStartupOperationId: startupOperationId, reused: false
      }),
      inspectWorktree: async ({ allocation }) => allocation,
      providerProjectSessionPort: {
        createSession: async ({ workerSessionId, assigneeAgentId, providerId, workspace, reservedSessionId, taskTitle }) => {
          calls.create += 1;
          assert.ok(reservedSessionId);
          workerProjectionId = reservedSessionId;
          assert.equal(workerSessionId, reservedSessionId);
          store.upsertSession({
            id: reservedSessionId, title: taskTitle, status: "completed", provider: providerId,
            agentId: assigneeAgentId, sessionKind: "worker", projectId: project.id,
            workerSessionId, cwd: workspace.canonicalWorktreePath, deferWorkerSessionProjection: true
          });
          store.createLogicalSessionRoute({
            logicalSessionId: workerSessionId, legacySessionId: reservedSessionId,
            providerThreadId: "thread:worker", providerSessionId: "provider:worker",
            providerId, boundCwd: workspace.canonicalWorktreePath, sessionName: taskTitle,
            sessionKind: "worker", projectId: project.id
          });
          await core.bindSession({ agentId: assigneeAgentId, sessionId: reservedSessionId });
          return store.getSession(reservedSessionId);
        },
        inspectBinding: async () => {
          throw Object.assign(new Error("not bound"), { code: "START_PROVIDER_BINDING_NOT_FOUND" });
        },
        bindWorkspace: async (input) => {
          calls.bind += 1;
          return {
            providerBindingId: input.providerBindingId,
            bindingGeneration: input.bindingGeneration,
            providerResourceId: "provider:worker",
            canonicalWorkingDirectory: input.workingDirectory,
            trustedContextHash: input.trustedContextHash, acceptedAt:new Date().toISOString()
          };
        },
        activateSession: async (activation) => {
          if (activation.dispatchInitialTurn !== true) return {
            providerResourceId: "provider:worker",
            canonicalWorkingDirectory: activation.workingDirectory,
            toolContractHash: "c".repeat(64), instructionSourcesHash: "d".repeat(64)
          };
          const { receipt } = activation;
          calls.activate += 1;
          assert.equal(store.selectOne(
            "SELECT state FROM project_session_startup_operations WHERE startup_operation_id=?",
            [receipt.startupOperationId]
          ).state, "ready");
          store.appendSessionEvent({
            eventId: "event:initial-turn", sessionId: workerProjectionId, type: "SessionUserMessageCreated",
            producer: "corptie", surface: true, payload: { text: "Initial Turn" }
          });
        },
        compensateSession: async () => {}
      },
      compensateWorktree: async () => ({ removed: true })
    });
    const providerRegistry = { supports: () => true };
    applicationService = new ProjectSessionStartApplicationService({
      store: port, coordinator, providerRegistry, resolveProviderId: (value) => value
    });
    let startupCommand;
    const start = applicationService.start.bind(applicationService);
    applicationService.start = async command => {
      startupCommand = command;
      if (sourceKind !== "projectChat") {
        for (const change of [{ sourceSessionId: "session:other" }, { idempotencyKey: "task-create:other" },
          { model: "changed" }, { dispatchInitialTurn: true }]) {
          await assert.rejects(applicationService.authorize({ ...command, ...change }), { code: "TASK_OUTSIDE_PROJECT" });
        }
      }
      return start(command);
    };
    const collaborationService = new SessionCollaborationService({
      store: port, projectService, collaborationCore: core,
      projectSessionStartApplicationService: applicationService,
      defaultProviderId: "test-provider"
    });

    server = http.createServer((request, response) => {
      const url = new URL(request.url, "http://127.0.0.1");
      if (!handleCollaborationHttpRequest({
        request, response, url, core, sessionCollaborationService: collaborationService
      })) {
        response.writeHead(404); response.end();
      }
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const client = new CollaborationHttpClient({
      baseUrl: `http://127.0.0.1:${address.port}`,
      roleId: agent.agentId,
      sessionScope: { sessionId: "session:source", projectId: project.id, providerBindingId: sourceLogical.activeBinding.bindingId }
    });
    const started = await callCollaborationDynamicTool(client, "corptie_collaboration_tasks_create", {
      title: "ProductionWiring",
      agent_id: agent.agentId,
      provider_id: "test-provider",
      idempotency_key: "create:one"
    });

    assert.equal(started.executionStatus, "idle");
    assert.equal(started.session.sessionId, started.task.id);
    assert.deepEqual(calls, { create: 1, bind: 1, activate: 0 });
    const task = store.getWorkerSession(started.task.id);
    assert.equal(task.role_id, agent.agentId);
    assert.equal(task.parent_logical_session_id, null);
    assert.equal(task.creation_state, "ready");
    const origin = store.getWorkerSessionCreationOrigin(task.id);
    assert.equal(origin.creatorSessionId, sourceLogical.logicalSessionId);
    assert.equal(origin.creationContextMessageId, creationEvent.eventId);
    if (sourceKind !== "projectChat") {
      await assert.rejects(applicationService.authorize(startupCommand), { code: "TASK_OUTSIDE_PROJECT" });
    }
    const worker = store.getLogicalSession(started.task.id);
    assert.equal(worker.legacySessionId, workerProjectionId);
    assert.equal(task.legacy_session_id, worker.legacySessionId);
    assert.equal(worker.activeBinding.providerSessionId, "provider:worker");
    assert.equal(task.lifecycle_state, "in_progress");
    assert.equal(task.execution_status, "idle");
    assert.equal(store.listSessionEvents(task.legacy_session_id).some(
      (event) => event.payload?.text === "Initial Turn"
    ), false);

    await callCollaborationDynamicTool(client, "corptie_collaboration_tasks_create", {
      title: "ProductionWiring",
      agent_id: agent.agentId,
      provider_id: "test-provider",
      idempotency_key: "create:one"
    });
    assert.deepEqual(calls, { create: 1, bind: 1, activate: 0 });
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
}
