import { prepareLegacySchemaFixture } from "./helpers/legacySchemaFixture.mjs";
import { TaskDeletionService } from "../src/application/taskDeletionService.mjs";
import { createTaskWorktreeOperations } from "../src/application/taskWorktreeOperations.mjs";
import { deleteSessionWithOptionalMerge } from "../src/application/sessionDeletionOperation.mjs";
import {projectWorkspaceTestStore} from "./helpers/projectWorkspaceTestStore.mjs";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile, realpath } from "node:fs/promises";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { TaskWorktreeHierarchyService } from "../src/application/taskWorktreeHierarchyService.mjs";
import { WorktreeStartupPreparer } from "../src/application/worktreeStartupPreparer.mjs";
import { ProjectSessionStartApplicationService } from "../src/application/projectSessionStartApplicationService.mjs";
import { handleEntityHttpRequest } from "../src/application/entityHttpApi.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  ProjectSessionStartupCoordinator,
  startupContextHash
} from "../src/application/projectSessionStartupCoordinator.mjs";
import { CollaborationCore } from "../src/collaboration/collaborationCore.mjs";
import { ProjectApplicationService } from "../src/application/projectApplicationService.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";

const COMMIT = "a".repeat(40);
const TREE = "b".repeat(40);

async function failBeforeAllocation(f, providerId = "codex-app-server", permissions) {
  const store = projectWorkspaceTestStore(f.store);
  await store.markWorkerSessionCreationPending(f.task.id, {
    projectId: f.task.project_id, parentWorkerSessionId: null, agentId: f.task.role_id
  });
  const prepare = f.service.prepareWorktree;
  f.service.prepareWorktree = async () => { throw new Error("git rev-parse timed out"); };
  await assert.rejects(f.service.start({ ...input(), sourceSessionId: "user:paired-device:test",
    providerId, ...(permissions && { permissions }), dispatchInitialTurn: false }), { code: "START_WORKTREE_PREPARATION_FAILED" });
  f.service.prepareWorktree = prepare;
  const [session] = await store.listSessionsByWorkerSession(f.task.id);
  assert.equal(session.awaitingStartupBinding, true);
  assert.equal(session.status, "failed");
  assert.equal(session.logicalSessionId, f.task.id);
  assert.equal(session.id, f.task.id);
  const reservation = await store.readStartupReservation(session.id);
  assert.equal(reservation.workerSessionId, f.task.id);
  return { store, session, reservation };
}

function failedStartupDeletion(store) {
  const { inspectWorkerSessionWorktree } = createTaskWorktreeOperations({ store });
  const deletion = new TaskDeletionService({ store,
    authorize: ({ actor, task }) => store.readWorkerSessionDeletionAuthorization(actor, task.id),
    inspectWorktree: inspectWorkerSessionWorktree,
    removeWorktree: async () => assert.fail("No Git deletion"),
    deleteSession: async () => assert.fail("No Provider deletion"),
    handleArtifacts: async ({ artifacts, disposition }) => {
      assert.deepEqual(artifacts, []);
      assert.equal(disposition, "retain");
    }
  });
  const actor = { type: "user", id: "user:local-macos" };
  return { deletion, actor, remove: id => deletion.deleteFailedStartupSession(id, actor) };
}

test("deleting a failed reservation retires only the empty task without touching Git or a Provider", async () => {
  const f = await fixture();
  try {
    const { store, session } = await failBeforeAllocation(f);
    const { remove } = failedStartupDeletion(store);
    const inventory = f.store.getGitWorktree("worktree:one");
    assert.ok(inventory);
    const result = await deleteSessionWithOptionalMerge(session.id, {}, {
      sessionApplicationService: { deleteSession: async () => {
        throw Object.assign(new Error("not bound"), { code: "SESSION_NOT_READY" });
      } }, deleteFailedStartupSession: remove
    });
    assert.equal(result.deleted, true);
    assert.equal(result.providerDeleted, false);
    assert.equal(await store.getSession(session.id), null);
    assert.equal(await store.readStartupReservation(session.id), null);
    assert.ok(await store.getSession("provider:source"));
    assert.deepEqual(f.store.getGitWorktree("worktree:one"), inventory);
    assert.equal(f.store.selectOne("SELECT deletion_status FROM logical_sessions WHERE session_kind='worker' AND logical_session_id=?", [f.task.id]).deletion_status, "deleted");
    const operation = f.store.selectOne("SELECT state,input_json FROM session_deletion_operations WHERE worker_session_id=?", [f.task.id]);
    assert.equal(operation.state, "succeeded");
    assert.equal(JSON.parse(operation.input_json).deleteWorktree, false);
    assert.equal(f.store.selectOne("SELECT 1 FROM sessions WHERE id=?", [session.id]), null);
    assert.equal(f.store.selectOne("SELECT 1 FROM logical_sessions WHERE session_kind='worker' AND legacy_session_id=?", [session.id]), null);
    assert.equal(f.store.selectOne("SELECT 1 FROM project_session_startup_operations WHERE reserved_session_id=?", [session.id]), null);
  } finally { await cleanup(f); }
});

test("an interrupted reservation deletion resumes the same operation after the empty session is retired", async () => {
  const f = await fixture();
  try {
    const { store, session } = await failBeforeAllocation(f);
    const { deletion, actor, remove } = failedStartupDeletion(store);
    const finish = deletion.handleArtifacts;
    deletion.handleArtifacts = async () => { throw Object.assign(new Error("interrupted"), { code: "TEST_INTERRUPTED" }); };
    await assert.rejects(remove(session.id), { code: "TEST_INTERRUPTED" });
    assert.equal(await store.getSession(session.id), null);
    assert.equal(await store.readStartupReservation(session.id), null);
    const first = await store.readFailedWorkerSessionDeletion(f.task.id);
    deletion.handleArtifacts = finish;
    const { operation } = await deletion.request(f.task.id, {
      deleteWorktree: false, artifactDisposition: "retain"
    }, actor);
    assert.equal(operation.operationId, first.operation_id);
    await deletion.inFlight.get(operation.operationId);
    const result = await deletion.getOperation(operation.operationId);
    assert.equal(result.state, "succeeded");
    assert.equal(result.attempt, 2);
    assert.equal(result.input.reservation.sessionId, session.id);
    assert.equal(f.store.selectOne("SELECT 1 FROM sessions WHERE id=?", [session.id]), null);
    assert.ok(await store.getSession("provider:source"));
  } finally { await cleanup(f); }
});

test("startup deletion rechecks the reservation when the writer claims it", async () => {
  const f = await fixture();
  try {
    const { store, session, reservation } = await failBeforeAllocation(f);
    const { deletion, actor } = failedStartupDeletion(store);
    const plan = await deletion.inspect(f.task.id, actor);
    assert.equal(plan.status, "safe");
    assert.deepEqual(plan.inspection.reservation, reservation);
    const original = f.service.prepareWorktree;
    f.service.prepareWorktree = async args => {
      await assert.rejects(store.beginAuthorizedWorkerSessionDeletion(f.task.id, {
        actor, reservation, deleteWorktree: false, artifactDisposition: "retain"
      }, "stale-delete"), { code: "TASK_DELETE_SCOPE_INVALID" });
      return original(args);
    };
    const ready = await f.service.start({ ...input("second"), dispatchInitialTurn: false });
    assert.equal(ready.session.id, session.id);
    assert.equal(f.store.selectOne("SELECT COUNT(*) AS n FROM session_deletion_operations").n, 0);
  } finally { await cleanup(f); }
});

test("message history or an unverified allocation prevents placeholder-only deletion", async () => {
  const f = await fixture();
  try {
    const { store, session, reservation } = await failBeforeAllocation(f);
    const { remove } = failedStartupDeletion(store);
    f.store.db.run("UPDATE git_worktrees SET created_by_startup_operation_id=? WHERE worktree_id='worktree:one'",
      [reservation.startupOperationId]);
    await assert.rejects(remove(session.id), { code: "TASK_DELETE_SCOPE_INVALID" });
    f.store.db.run("UPDATE git_worktrees SET created_by_startup_operation_id=NULL WHERE worktree_id='worktree:one'");
    f.store.upsertTimelineItemProjection(f.task.id, { id: "message:keep", type: "userMessage", text: "Keep",
      status: "completed", createdAt: "2026-09-01T00:00:00Z" });
    await assert.rejects(remove(session.id), { code: "TASK_DELETE_SCOPE_INVALID" });
    assert.equal(f.store.getSessionItem(f.task.id, "message:keep").text, "Keep");
    assert.equal(f.store.getWorkerSession(f.task.id).deletion_status, null);
  } finally { await cleanup(f); }
});

for (const provider of ["codex-app-server", "claude-sdk", "openclacky"]) {
  test(`${provider}: local recovery of a reserved Worker requires an explicit retry and preserves the Session`, async () => {
    const observed = [];
    const f = await fixture({ observeSettings: settings => observed.push(settings) });
    const permissions = provider === "openclacky" ? undefined : { sandbox: "read-only", approvalPolicy: "on-request" };
    try {
      const { store, session, reservation } = await failBeforeAllocation(f, provider, permissions);
      const service = new ProjectSessionStartApplicationService({ store, coordinator: f.service,
        providerRegistry: { supports: () => true } });
      const request = (method, headers = {}) => new Promise(resolve => {
        handleEntityHttpRequest({
          request: { method, headers, socket: { remoteAddress: "127.0.0.1" },
            async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ startupOperationId: reservation.startupOperationId })); } },
          url: new URL(`http://localhost/sessions/${encodeURIComponent(session.id)}/startup-recovery`),
          response: { writeHead(status) { this.status = status; }, end(json) { resolve({ status: this.status, body: JSON.parse(json) }); } },
          projectService: new ProjectApplicationService({ store }),
          sessionStartupRecovery: (args, retry) => retry ? service.retryWorkerSessionStartup(args) : service.workerSessionStartup(args)
        });
      });
      assert.equal((await request("POST", { "x-corptie-logical-session-id": "session:source" })).status, 403);
      const status = await request("GET");
      assert.equal(status.status, 200, JSON.stringify(status.body));
      assert.equal(status.body.logicalSessionId, session.id);
      assert.equal(status.body.canRetry, true);
      assert.equal(status.body.startupOperationId, reservation.startupOperationId);
      assert.equal(f.calls.prepare, 0);
      const retry = await request("POST");
      assert.equal(retry.status, 200, JSON.stringify(retry.body));
      assert.equal(retry.body.status, "ready");
      assert.equal(retry.body.sessionId, session.id);
      assert.deepEqual(observed.map(settings => settings.permissions), [permissions]);
      assert.equal(f.calls.prepare, 1);
      assert.equal(f.calls.create, 1);
      assert.equal(f.calls.activate, 0);
      assert.equal((await store.listSessionsByWorkerSession(f.task.id)).length, 1);
      assert.equal((await store.getSession(session.id)).awaitingStartupBinding, false);
      assert.equal(await store.readStartupReservation(session.id), null);
      await assert.rejects(failedStartupDeletion(store).remove(session.id), {code:"SESSION_NOT_READY"});
    } finally { await cleanup(f); }
  });
}

test("desktop retries a failed role task once and leaves the initial message to the composer", async () => {
  const observed = [];
  const f = await fixture({ desktop: true, observeSettings: settings => observed.push(settings) });
  try {
    const store = projectWorkspaceTestStore(f.store);
    const projectService = new ProjectApplicationService({ store });
    const application = new ProjectSessionStartApplicationService({
      store, coordinator: f.service, providerRegistry: { supports: () => true }
    });
    // A previous desktop request persisted the Task before the old decoder failed.
    await store.markWorkerSessionCreationPending(f.task.id, {
      projectId: f.task.project_id, parentWorkerSessionId: null, agentId: f.task.role_id
    });
    await store.recordWorkerSessionCreationFailure(f.task.id, { pending: false, code: "INVALID_AGENT_ID" });
    assert.equal(f.store.getWorkerSession(f.task.id).creation_state, "failed");
    const lastRole = async () => (await store.getProjectForSessionCreation(f.task.project_id)).lastRoleId;
    assert.equal(await lastRole(), null);
    const body = { id: f.task.id, projectId: f.task.project_id, title: f.task.title,
      permissions: { sandbox: "read-only", approvalPolicy: "on-request" },
      mainAgentId: f.task.role_id, providerId: "codex-app-server", idempotencyKey: f.task.id };
    const retry = () => new Promise(resolve => {
      handleEntityHttpRequest({
        request: { method: "POST", headers: {}, socket: { remoteAddress: "127.0.0.1" },
          async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)); } },
        url: new URL("http://localhost/desktop/worker-sessions/create"),
        response: { writeHead(status) { this.status = status; }, end(json) { resolve({ status: this.status, body: JSON.parse(json) }); } },
        readSettings: () => ({}), projectService,
        startProjectSession: command => application.start(command)
      });
    });
    const first = await retry();
    assert.equal(first.status, 200, first.body.error);
    assert.equal(await lastRole(), f.task.role_id);
    // Simulate a more recent creation before the previous request is replayed.
    f.store.createAgent({ id: "agent:newer", name: "Newer" });
    f.store.db.run("UPDATE project_session_role_history SET role_id='agent:newer' WHERE project_id=?", [f.task.project_id]);
    const replay = await retry();
    assert.equal(replay.status, 200, replay.body.error);
    assert.equal(f.store.getProjectForSessionCreation(f.task.project_id).lastRoleId, "agent:newer");
    assert.equal(replay.body.session.id, first.body.session.id);
    assert.deepEqual(observed.map(value => value.permissions), [body.permissions]);
    const task = f.store.getWorkerSession(f.task.id);
    assert.equal(task.creation_state, "ready");
    assert.equal(task.legacy_session_id, first.body.session.id);
    assert.equal(task.role_id, f.task.role_id);
    assert.equal(f.store.listSessionsByWorkerSession(task.id).length, 1);
    assert.equal(f.store.getSession(task.legacy_session_id).sessionKind, "worker");
    assert.equal(f.store.sessionHasCapability(task.legacy_session_id, "platform.manage"), false);
    assert.equal(f.calls.prepare, 1);
    assert.equal(f.calls.create, 1);
    assert.equal(f.calls.activate, 0);

    const sessionId = task.legacy_session_id;
    const binding = f.store.getLogicalSessionByLegacySessionId(sessionId).activeBinding;
    const images = [{ managedPath: "chat-resources/sessions/worker/images/example.png" }];
    const message = { sessionId, binding, agentId: task.role_id, messageId: "message:first",
      deliveryId: "delivery:first", text: "Check layout", content: { text: "Check layout", images },
      source: { type: "desktop" } };
    assert.equal(f.store.createUserMessageDelivery(message).inserted, true);
    assert.equal(f.store.createUserMessageDelivery(message).inserted, false);
    assert.deepEqual(f.store.getSessionItem(sessionId, message.messageId).images, images);
  } finally { await cleanup(f); }
});

for (const providerId of ["codex-app-server", "claude-sdk", "openclacky"]) {
  test(`${providerId}: child startup uses prepared directory directly without inventory inspection`, async () => {
    const f = await fixture({ child: true, parentRoute: true, desktop: true });
    try {
      f.service.inspectWorktree = async () => assert.fail("Child startup must never inspect or compare inventory");
      const result = await f.service.start({ ...input(), workerSessionId: f.task.id, providerId, dispatchInitialTurn: false });
      assert.equal(result.status, "ready");
      assert.equal(f.store.getLogicalSession(f.task.id).parentLogicalSessionId, f.task.parent_logical_session_id);
      assert.ok(f.task.parent_logical_session_id);
      assert.equal(f.store.getProjectForSessionCreation(f.task.project_id).lastRoleId, null);
      assert.equal(f.calls.prepare, 1);
      assert.equal(f.calls.inspectWorktree, 0);
      assert.equal(f.calls.create, 1);
    } finally { await cleanup(f); }
  });
}

test("Worker remains the same visible Session when a worktree finishes preparing", async () => {
  const f = await fixture();
  try {
    const prepare = f.service.prepareWorktree;
    let pendingID;
    f.service.prepareWorktree = async args => {
      const [pending] = f.store.listSessionsByWorkerSession(f.task.id);
      assert.ok(pending.awaitingStartupBinding);
      pendingID = pending.id;
      assert.equal(f.store.getWorkerSession(f.task.id).legacy_session_id, pendingID);
      assert.equal(pendingID, f.task.id);
      f.store.updateWorkerSession(f.task.id, {titleSessionId:pendingID, title:"准备期间改名"});
      return prepare(args);
    };
    const result = await f.service.start({ ...input(), dispatchInitialTurn: false });
    assert.equal(result.status, "ready");
    assert.equal(f.store.getWorkerSession(f.task.id).legacy_session_id, pendingID);
    assert.deepEqual(f.store.listSessionsByWorkerSession(f.task.id).map(s => [s.id,s.title]), [[pendingID,"准备期间改名"]]);
    assert.equal(f.store.getLogicalSessionByLegacySessionId(pendingID).activeBinding.providerSessionId,"provider:worker:1");
  } finally { await cleanup(f); }
});

async function fixture(overrides = {}) {
  const directory = await mkdtemp(join(tmpdir(), "corptie-authoritative-startup-"));
  const store = new CorptieStore({ dbPath: join(directory, "db.sqlite"), configPath: join(directory, "config.json") });
  try {
    return await initializeFixture(store, directory, overrides);
  } catch (error) {
    await cleanup({ store, directory });
    throw error;
  }
}

async function initializeFixture(store, directory, overrides) {
  await store.initialize();
  const core = new CollaborationCore(store);
  const projectService = new ProjectApplicationService({ store:projectWorkspaceTestStore(store) });
  const agent = store.createAgent({ id: "agent:worker", name: "Worker", role: "independentContributor" });
  const worktreePath = join(directory, "worktrees", "one");
  const now = new Date().toISOString();
  store.createWorkspace({ workspaceId: "workspace:one", kind: "linkedLocal", ownership: "userManaged", rootPath: join(directory, "repo") });
  store.db.run(
    "INSERT INTO git_repositories (repository_id, workspace_id, common_git_dir, discovered_at, last_validated_at) VALUES (?, ?, ?, ?, ?)",
    ["repository:one", "workspace:one", join(directory, "repo", ".git"), now, now]
  );
  store.db.run(
    `INSERT INTO git_worktrees (worktree_id, repository_id, path, canonical_path, git_dir, is_main,
      availability, head_oid, branch_ref, branch_name, detached, inventory_version, observed_at, raw_json)
     VALUES ('worktree:one', 'repository:one', ?, ?, ?, 0, 'available', ?,
      'refs/heads/task/one', 'task/one', 0, 'inventory:one', ?, '{}')`,
    [worktreePath, worktreePath, join(directory, "repo", ".git", "worktrees", "one"), COMMIT, now]
  );
  const project = (await projectService.createProject({
    id: "work:one", name: "Project",
    workspaceId: "workspace:one"
  }));
  const parent = overrides.child ? (await projectService.createWorkerSession({ projectId: project.id, title: "Parent", mainAgentId: agent.agentId })) : null;
  if (overrides.parentRoute) {
    store.createSession({ id:parent.id, agentId:agent.agentId, title:"Parent", provider:"codex-app-server",
      sessionKind:"worker", projectId:project.id, workerSessionId:parent.id, cwd:directory });
    store.createLogicalSessionRoute({ logicalSessionId:parent.id, legacySessionId:parent.id, providerSessionId:"provider:parent",
      providerThreadId:"thread:parent", providerId:"codex-app-server", sessionKind:"worker", projectId:project.id, boundCwd:directory });
  }
  const workerSessionId = overrides.desktop ? "session:017942fa-93ec-4628-86bb-bb6a038b79da" : "session:one";
  const task = (await projectService.createWorkerSession({
    ...(parent ? { parentWorkerSessionId: parent.id } : {}),
    id: workerSessionId, projectId: project.id, title: "Authoritative_startup",
    mainAgentId: agent.agentId
  }, overrides.desktop ? { creationPending: true, creationOrigin: { originType: "direct_user", operationId: workerSessionId } } : {}));
  store.createSession({
    id: "provider:source", title: "Source", provider: "codex-app-server",
    agentId: agent.agentId, sessionKind: "projectChat", projectId: project.id,
    cwd: directory
  });
  store.createLogicalSessionRoute({
    logicalSessionId: "session:source", legacySessionId: "provider:source",
    sessionKind: "projectChat", projectId: project.id,
    providerThreadId: "thread:source", providerSessionId: "provider:source",
    providerId: "codex-app-server", boundCwd: directory, sessionName: "Source"
  });
  core.bindSession({ agentId: agent.agentId, sessionId: "provider:source" });
  const calls = { prepare: 0, inspectWorktree: 0, create: 0, bind: 0, inspectBinding: 0, activate: 0, compensate: 0 };
  const allocation = {
    repositoryId: "repository:one", worktreeId: "worktree:one",
    canonicalWorktreePath: worktreePath,
    headIdentity: { kind: "branch", branch: "task/one" },
    sourceCommitOid: COMMIT, sourceTreeOid: TREE, baseRef: "main",
    repositoryInventoryVersion: "inventory:one", workspaceResourceVersion: 1,
    createdByStartupOperationId: null, reused: false
  };
  const createSession = overrides.createSession ?? (async ({ assigneeAgentId, providerId, workspace, model, reasoningLevel, serviceTier, permissions, reservedSessionId }) => {
    overrides.observeSettings?.({ model, reasoningLevel, ...(serviceTier && { serviceTier }), ...(permissions && { permissions }) });
    calls.create += 1;
    const nativeID = `provider:worker:${calls.create}`;
    assert.equal(reservedSessionId, task.id);
    const id = reservedSessionId;
    store.upsertSession({
      id, status: "completed", title: store.getWorkerSession(task.id).title, provider: providerId, agentId: assigneeAgentId,
      sessionKind: "worker", projectId: project.id, workerSessionId: task.id,
      cwd: workspace.canonicalWorktreePath, deferWorkerSessionProjection: true
    });
    store.createLogicalSessionRoute({
      logicalSessionId: task.id, legacySessionId: id,
      providerThreadId: `thread:${calls.create}`, providerSessionId: nativeID,
      ...(overrides.attachWorktree ? { worktreeId: allocation.worktreeId, repositoryId: allocation.repositoryId } : {}),
      providerId, boundCwd: workspace.canonicalWorktreePath, sessionName: task.title,
      sessionKind: "worker", projectId: project.id
    });
    core.bindSession({ agentId: assigneeAgentId, sessionId: id });
    return store.getSession(id);
  });
  const bindProviderWorkspace = overrides.bindProviderWorkspace ?? (async (input) => {
    calls.bind += 1;
    assert.equal(input.trustedContext.providerBindingId, input.providerBindingId);
    assert.equal(input.trustedContext.bindingGeneration, input.bindingGeneration);
    assert.equal(startupContextHash(input.trustedContext), input.trustedContextHash);
    return proof(input, `resource:${calls.bind}`);
  });
  const inspectProviderBinding = overrides.inspectProviderBinding ?? (async () => {
    calls.inspectBinding += 1;
    const error = new Error("not bound"); error.code = "START_PROVIDER_BINDING_NOT_FOUND"; throw error;
  });
  const dispatchInitialTurn = overrides.activateSession ?? (async (activation) => {
    calls.activate += 1;
    const state = store.selectOne(
      "SELECT state FROM project_session_startup_operations WHERE startup_operation_id=?",
      [activation.startupOperationId ?? activation.receipt?.startupOperationId]
    ).state;
    assert.equal(store.selectOne(
      "SELECT state FROM project_session_startup_operations WHERE startup_operation_id=?",
      [activation.startupOperationId ?? activation.receipt?.startupOperationId]
    ).state, activation.receipt ? "ready" : "provider_bound",
    `first Turn dispatched from unexpected startup state ${state}`);
  });
  const service = new ProjectSessionStartupCoordinator({
    store:projectWorkspaceTestStore(store),
    leaseOwner: overrides.leaseOwner ?? "test-worker",
    authorizeStart: async (input) => ({
      ...input, projectId: project.id, repositoryId: "repository:one",
      taskTitle: task.title
    }),
    prepareWorktree: async (input) => {
      calls.prepare += 1;
      return { ...allocation, createdByStartupOperationId: input.startupOperationId };
    },
    inspectWorktree: async ({ operation, allocation: candidate }) => {
      calls.inspectWorktree += 1;
      return { ...candidate, createdByStartupOperationId: operation.startup_operation_id };
    },
    providerProjectSessionPort: {
      createSession,
      sessionReady: overrides.sessionReady,
      bindWorkspace: bindProviderWorkspace,
      inspectBinding: inspectProviderBinding,
      activateSession: async (activation) => {
        if (activation.dispatchInitialTurn !== true) {
          const binding = store.selectOne(
            "SELECT provider_resource_id FROM project_session_startup_bindings WHERE provider_binding_id=?",
            [activation.providerBindingId]
          );
          return {
            providerResourceId: binding.provider_resource_id,
            canonicalWorkingDirectory: activation.workingDirectory,
            toolContractHash: null,
            instructionSourcesHash: "d".repeat(64)
          };
        }
        await dispatchInitialTurn(activation);
        const binding = store.selectOne(
          "SELECT provider_resource_id FROM project_session_startup_bindings WHERE provider_binding_id=?",
          [activation.providerBindingId]
        );
        return {
          providerResourceId: binding?.provider_resource_id ?? activation.activationProof?.providerResourceId,
          canonicalWorkingDirectory: activation.workingDirectory
            ?? activation.activationProof?.canonicalWorkingDirectory,
          toolContractHash: "c".repeat(64),
          instructionSourcesHash: "d".repeat(64)
        };
      },
      compensateSession: overrides.compensateSession ?? (async ({ sessionId, errorCode }) => {
        const logical = store.getLogicalSessionByLegacySessionId(sessionId);
        if (store.getWorkerSession(task.id)?.lifecycle_state === "todo" && logical?.activeBinding) {
          await projectWorkspaceTestStore(store).resetStartupSessionBinding({
            ...logical.activeBinding, sessionId, logicalSessionId: logical.logicalSessionId
          }, errorCode);
        }
      })
    },
    compensateWorktree: overrides.compensateWorktree
      ?? (async () => { calls.compensate += 1; return { removed: true }; }),
    onReady: overrides.onReady,
  });
  return { directory, store, service, calls, allocation, task };
}

function input(key = "start:one") {
  return {
    workerSessionId: "session:one", assigneeAgentId: "agent:worker",
    providerId: "codex-app-server", idempotencyKey: key, sourceSessionId: "session:source"
  };
}

test("upgrading v44 adds the missing service tier before starting a project session", async () => {
  const f = await fixture();
  try {
    prepareLegacySchemaFixture(f.store.db);
    f.store.db.run("ALTER TABLE project_session_startup_operations DROP COLUMN requested_service_tier");
    f.store.db.run("PRAGMA user_version = 44");

    assert.equal(f.store.migrate(), true);
    assert.equal(f.store.migrate(), false);
    const result = await f.service.start({ ...input(), serviceTier: "priority" });
    assert.equal(result.status, "ready");
    assert.equal(f.store.selectOne(
      "SELECT requested_service_tier FROM project_session_startup_operations WHERE worker_session_id=?", [f.task.id]
    ).requested_service_tier, "priority");
  } finally { await cleanup(f); }
});

test("upgrading v44 preserves service tiers already recorded by fresh installs", async () => {
  const f = await fixture();
  try {
    const command = { ...input(), serviceTier: "priority" };
    await f.service.start(command);
    prepareLegacySchemaFixture(f.store.db);
    f.store.db.run("PRAGMA user_version = 44");

    assert.equal(f.store.migrate(), true);
    assert.equal(f.store.selectOne(
      "SELECT requested_service_tier FROM project_session_startup_operations WHERE worker_session_id=?", [f.task.id]
    ).requested_service_tier, "priority");
    assert.equal((await f.service.start(command)).status, "ready");
    assert.equal(f.calls.create, 1);
  } finally { await cleanup(f); }
});

test("upgrading v20 removes the required task version and allows child session startup", async () => {
  const f = await fixture({ child: true });
  try {
    f.store.db.run("ALTER TABLE project_session_startup_operations ADD COLUMN expected_task_version INTEGER NOT NULL");
    prepareLegacySchemaFixture(f.store.db);
    f.store.db.run("PRAGMA user_version = 20");

    assert.equal(f.store.migrate(), true);
    assert.equal(f.store.selectOne(
      "SELECT name FROM pragma_table_info('project_session_startup_operations') WHERE name='expected_task_version'"
    ), null);
    const result = await f.service.start(input());
    assert.equal(result.status, "ready");
    assert.equal(result.turnDispatch.status, "accepted");
  } finally { await cleanup(f); }
});

test("upgrading v19 permits a ready binding without a tool contract but still requires activation proof", async () => {
  const f = await fixture();
  try {
    f.store.db.run("DROP TRIGGER project_session_startup_binding_ready_guard");
    f.store.db.run(`CREATE TRIGGER project_session_startup_binding_ready_guard
      BEFORE UPDATE OF status ON project_session_startup_bindings
      WHEN NEW.status='ready' AND NEW.tool_contract_hash IS NULL
      BEGIN SELECT RAISE(ABORT, 'START_PROVIDER_ACTIVATION_PROOF_REQUIRED'); END`);
    prepareLegacySchemaFixture(f.store.db);
    f.store.db.run("PRAGMA user_version = 19");
    assert.equal(f.store.migrate(), true);
    const result = await f.service.start({ ...input(), dispatchInitialTurn: false });
    assert.equal(result.status, "ready");
    const id = result.receipt.providerBindingId;
    assert.equal(f.store.selectOne("SELECT tool_contract_hash FROM project_session_startup_bindings WHERE provider_binding_id=?", [id]).tool_contract_hash, null);
    for (const field of ["provider_resource_id", "provider_cwd_proof", "instruction_sources_hash", "activation_proof_json"]) {
      assert.throws(() => f.store.db.run(`UPDATE project_session_startup_bindings SET status='ready', ${field}=NULL WHERE provider_binding_id=?`, [id]),
        /START_PROVIDER_ACTIVATION_PROOF_REQUIRED/);
    }
  } finally { await cleanup(f); }
});

test("startup recovery returns the rejected cleanup step without exposing the exception text", async () => {
  const f = await fixture({
    createSession: async () => { throw new Error("provider failed"); },
    compensateWorktree: async () => { throw Object.assign(new Error("private workspace path"), { code: "NOT_MERGED_INTO_MAIN" }); }
  });
  try {
    await assert.rejects(() => f.service.start(input()));
    const application = new ProjectSessionStartApplicationService({ store: projectWorkspaceTestStore(f.store), coordinator: f.service, providerRegistry: { supports: () => true } });
    const status = await application.workerSessionStartup({ workerSessionId: f.task.id, sourceSessionId: "session:source" });
    assert.deepEqual(status.cleanupFailure, { phase: "compensate_worktree", code: "NOT_MERGED_INTO_MAIN" });
    assert.equal(JSON.stringify(status).includes("private workspace path"), false);
  } finally { await cleanup(f); }
});

test("user recovery keeps the same Task and frozen runtime, deduplicates clicks and exposes actionable Git errors", async () => {
  const observed = [];
  const f = await fixture({ observeSettings: settings => observed.push(settings) });
  const original = f.service.prepareWorktree;
  const application = new ProjectSessionStartApplicationService({ store: projectWorkspaceTestStore(f.store), coordinator: f.service,
    providerRegistry: { supports: () => true } });
  try {
    f.service.prepareWorktree = async () => { throw Object.assign(new Error("parent is dirty"), { code: "PARENT_WORKTREE_DIRTY" }); };
    let failed;
    await assert.rejects(f.service.start({ ...input(), model: "frozen-model", reasoningLevel: "high", serviceTier: "priority", dispatchInitialTurn: false }), cause => {
      failed = cause.startup; return cause.code === "PARENT_WORKTREE_DIRTY";
    });
    assert.equal(failed.error.code, "PARENT_WORKTREE_DIRTY");
    const source = { workerSessionId: f.task.id, sourceSessionId: "session:source" };
    const status = (await application.workerSessionStartup(source));
    assert.equal(status.status, "failed");
    assert.equal(status.canRetry, true);
    assert.deepEqual(status.error, { code: "PARENT_WORKTREE_DIRTY", retryable: true });
    assert.equal(JSON.stringify(status).includes("parent is dirty"), false);
    f.service.prepareWorktree = original;
    const requests = Array.from({ length: 5 }, () => application.retryWorkerSessionStartup({ ...source, startupOperationId: failed.startupOperationId }));
    await Promise.all(requests);
    const ready = (await application.workerSessionStartup(source));
    assert.equal(ready.status, "ready");
    assert.equal(ready.workerSessionId, f.task.id);
    assert.equal(f.calls.create, 1);
    assert.deepEqual(observed, [{ model: "frozen-model", reasoningLevel: "high", serviceTier: "priority" }]);
    assert.equal(f.store.selectOne("SELECT COUNT(*) count FROM project_session_startup_operations").count, 2);
    await application.retryWorkerSessionStartup({ ...source, startupOperationId: failed.startupOperationId });
    assert.equal(f.store.selectOne("SELECT COUNT(*) count FROM project_session_startup_operations").count, 2);
    assert.equal(f.calls.activate, 0, "Recovery never dispatches an initial prompt");
    (await assert.rejects(async () => (await application.workerSessionStartup({ ...source, sourceSessionId: "missing" })), { code: "SOURCE_SESSION_NOT_FOUND" }));
  } finally { await cleanup(f); }
});

test("a v44 database missing the service tier accepts startup and deduplicates the original request after upgrade", async () => {
  const f = await fixture();
  try {
    prepareLegacySchemaFixture(f.store.db);
    f.store.db.run("ALTER TABLE project_session_startup_operations DROP COLUMN requested_service_tier; PRAGMA user_version=44");
    assert.equal(f.store.migrate(), true);
    const command = { ...input(), serviceTier: "priority" };
    assert.equal((await f.service.start(command)).status, "ready");
    await f.service.start(command);
    assert.equal(f.calls.create, 1);
    assert.equal(f.store.selectOne("SELECT requested_service_tier FROM project_session_startup_operations").requested_service_tier, "priority");
  } finally { await cleanup(f); }
});

test("startup persists model settings and delivers them through the shared Provider port", async () => {
  const observed = [];
  const f = await fixture({ observeSettings: value => observed.push(value) });
  try {
    const command = { ...input(), model: "model:test", reasoningLevel: "high" };
    assert.equal((await f.service.start(command)).status, "ready");
    assert.deepEqual(observed, [{ model: "model:test", reasoningLevel: "high" }]);
    const stored = f.store.selectOne("SELECT requested_model, requested_reasoning_level FROM project_session_startup_operations");
    assert.equal(stored.requested_model, "model:test");
    assert.equal(stored.requested_reasoning_level, "high");
    await f.service.start(command);
    assert.equal(observed.length, 1);
    await assert.rejects(f.service.start({ ...command, model: "different" }));
    await assert.rejects(f.service.start({ ...command, serviceTier: "priority" }), { code: "START_IDEMPOTENCY_CONFLICT" });
  } finally { await cleanup(f); }
});

test("startup persists a custom initial prompt and binds it to the idempotency fingerprint", async () => {
  const observed = [];
  const f = await fixture({
    activateSession: async (activation) => {
      observed.push(activation.initialPrompt);
    }
  });
  try {
    const command = { ...input(), initialPrompt: "Resolve only the preserved conflict." };
    const ready = await f.service.start(command);
    assert.equal(ready.turnDispatch.status, "accepted");
    assert.deepEqual(observed, [command.initialPrompt]);
    assert.equal(
      f.store.selectOne("SELECT initial_prompt FROM project_session_startup_operations").initial_prompt,
      command.initialPrompt
    );
    await assert.rejects(
      () => f.service.start({ ...command, initialPrompt: "A different instruction." }),
      { code: "START_IDEMPOTENCY_CONFLICT" }
    );
  } finally { await cleanup(f); }
});

function proof(binding, providerResourceId = "resource:one") {
  return {
    providerBindingId: binding.providerBindingId,
    bindingGeneration: binding.bindingGeneration,
    providerResourceId,
    canonicalWorkingDirectory: binding.workingDirectory,
    trustedContextHash: binding.trustedContextHash,
    acceptedAt: new Date().toISOString()
  };
}

async function cleanup(f) {
  await f.store.close();
  await rm(f.directory, { recursive: true, force: true });
}

test("deletion state rejects startup before any Worktree or Provider side effect", async () => {
  for (const deletionStatus of ["deleting", "delete_failed"]) {
    const f = await fixture();
    try {
      f.store.markWorkerSessionDeletion("session:one", deletionStatus, deletionStatus === "delete_failed" ? "cleanup failed" : null);
      await assert.rejects(
        f.service.start(input(`start:${deletionStatus}`)),
        { code: "START_TASK_DELETION_IN_PROGRESS" }
      );
      assert.deepEqual(f.calls, {
        prepare: 0, inspectWorktree: 0, create: 0, bind: 0,
        inspectBinding: 0, activate: 0, compensate: 0
      });
    } finally { await cleanup(f); }
  }
});

test("an existing Worker Session rejects a second startup before side effects", async () => {
  const f = await fixture();
  try {
    f.store.createSession({
      id: f.task.id, title: "Existing", provider: "codex-app-server",
      agentId: "agent:worker", sessionKind: "worker", projectId: "work:one",
      workerSessionId: f.task.id, cwd: f.directory
    });
    await assert.rejects(
      f.service.start(input("start:duplicate")),
      (error) => error.code === "START_TASK_SESSION_ALREADY_EXISTS"
        && error.sessionId === f.task.id
    );
    assert.equal(f.calls.prepare, 0);
    assert.equal(f.calls.create, 0);
  } finally { await cleanup(f); }
});

test("commits a hash-verifiable StartupBindingReceipt before admitting the first Turn", async () => {
  const f = await fixture();
  try {
    const result = await f.service.start(input());
    assert.equal(result.status, "ready");
    assert.equal(result.receipt.schemaVersion, 2);
    assert.equal(result.receipt.status, "ready");
    assert.equal(result.receipt.projectId, "work:one");
    assert.equal(result.receipt.logicalSessionId, "session:one");
    assert.equal(result.receipt.repositoryId, "repository:one");
    assert.equal(result.receipt.worktreeId, "worktree:one");
    assert.equal(result.receipt.sourceCommitOid, COMMIT);
    assert.equal(result.receipt.sourceTreeOid, TREE);
    assert.equal(result.receipt.bindingGeneration, 1);
    assert.equal(f.service.verifyReceipt(result.receipt), true);
    assert.equal(f.calls.activate, 1);
    assert.deepEqual(
      f.store.selectAll("SELECT event FROM project_session_startup_audit ORDER BY created_at, rowid").map((row) => row.event).filter(event => !event.startsWith("startup.effect_")),
      ["startup.allocated", "startup.worktree_prepared", "startup.session_bound", "startup.provider_bound", "startup.provider_activated", "startup.ready"]
    );
  } finally { await cleanup(f); }
});

test("starts advisory ready work without delaying the initial Turn", async () => {
  let observed = null;
  let releaseReady;
  const readyProject = new Promise((resolve) => { releaseReady = resolve; });
  const f = await fixture({
    onReady: (ready) => {
      observed = ready;
      return readyProject;
    }
  });
  try {
    const result = await f.service.start(input());
    assert.equal(result.status, "ready");
    assert.equal(result.turnDispatch.status, "accepted");
    assert.equal(observed.receipt.logicalSessionId, result.receipt.logicalSessionId);
    assert.equal(f.calls.activate, 1);
  } finally {
    releaseReady();
    await cleanup(f);
  }
});

test("Store exposes only the Revision 2 startup authority and no legacy start table", async () => {
  const f = await fixture();
  try {
    assert.equal(f.store.selectOne(
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('task_start_operations','task_start_sessions','task_start_title_inputs','tasks','task_presentation')"
    ), null);
    assert.ok(f.store.selectOne(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='project_session_startup_operations'"
    ));
    const startupColumns = new Set(
      f.store.selectAll("PRAGMA table_info(project_session_startup_operations)").map((column) => column.name)
    );
    assert.equal(startupColumns.has("assignee_agent_id"), true);
    assert.equal(startupColumns.has("expected_task_version"), false);
    assert.equal(startupColumns.has("source_session_id"), true);
    assert.equal(startupColumns.has("requested_agent_id"), false);
    const legacyColumns = new Set([
      "start_idempotency_key", "start_error", "start_stage", "start_failure_stage",
      "start_error_code", "start_started_at", "start_stage_updated_at", "start_failed_at",
      "start_provider_id", "start_agent_id", "start_worktree_id", "start_worktree_path",
      "start_worktree_branch"
    ]);
    assert.deepEqual(
      f.store.selectAll("PRAGMA table_info(logical_sessions)")
        .map((column) => column.name)
        .filter((name) => legacyColumns.has(name)),
      []
    );
  } finally { await cleanup(f); }
});

test("prepared-worktree startup coordinator overhead remains below the local 750ms budget", async () => {
  const f = await fixture();
  try {
    const startedAt = performance.now();
    const result = await f.service.start(input());
    const durationMilliseconds = performance.now() - startedAt;
    assert.equal(result.status, "ready");
    assert.ok(durationMilliseconds < 750, `startup took ${durationMilliseconds.toFixed(2)}ms`);
  } finally { await cleanup(f); }
});

test("same idempotency key replays one operation, resource set, and receipt hash", async () => {
  const f = await fixture();
  try {
    const [first, second] = await Promise.all([f.service.start(input()), f.service.start(input())]);
    assert.equal(first.receipt.receiptHash, second.receipt.receiptHash);
    assert.equal(f.calls.prepare, 1);
    assert.equal(f.calls.create, 1);
    assert.equal(f.calls.bind, 1);
    const replay = await f.service.start(input());
    assert.equal(replay.idempotentReplay, true);
    assert.equal(replay.receipt.receiptHash, first.receipt.receiptHash);
  } finally { await cleanup(f); }
});

test("a persisted ready receipt cannot replay after the active Provider route is lost", async () => {
  const f = await fixture();
  try {
    const command = { ...input(), dispatchInitialTurn: false };
    const first = await f.service.start(command);
    f.store.db.run("UPDATE provider_thread_bindings SET state='invalid' WHERE logical_session_id=? AND state='active'",
      [first.receipt.logicalSessionId]);
    await assert.rejects(f.service.start(command), { code: "START_READY_COMMIT_CONFLICT" });
    assert.equal(f.calls.create, 1);
    assert.equal(f.calls.bind, 1);
  } finally { await cleanup(f); }
});

test("a replay during tool attachment joins startup before dispatching the first Turn", async () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const f = await fixture({ sessionReady: async ({ startupOperationId }) => {
    entered.resolve(startupOperationId);
    await release.promise;
  } });
  try {
    const original = f.service.start(input());
    const id = await entered.promise;
    const replay = f.service.start(input());
    const recovery = f.service.recover(id);
    await new Promise(resolve => setImmediate(resolve));
    const early = f.calls.activate;
    release.resolve();
    const results = await Promise.all([original, replay, recovery]);
    assert.equal(early, 0);
    assert.equal(f.calls.activate, 1);
    assert.ok(results.every(r => r.turnDispatch.status === "accepted" && r.receipt.startupOperationId === id));
    assert.equal(f.service.inFlight.size, 0);
  } finally { release.resolve(); await cleanup(f); }
});

test("concurrent recovery and retry share the pending Turn and release the claim on refusal", async () => {
  let count = 0;
  const f = await fixture({ activateSession: async () => {
    if (++count < 3) throw new Error("queue unavailable");
  } });
  try {
    await assert.rejects(f.service.start(input()), { code: "START_INITIAL_TURN_FAILED" });
    const { startup_operation_id: id } = f.store.selectOne("SELECT startup_operation_id FROM project_session_startup_operations");
    const attempts = [f.service.recover(id), f.service.recover(" " + id), f.service.recover(id)];
    await Promise.all(attempts.map(attempt => assert.rejects(attempt, { code: "START_INITIAL_TURN_FAILED" })));
    assert.equal(count, 2);
    assert.equal(f.service.inFlight.size, 0);
    const results = await Promise.all([f.service.recover(id), f.service.recover(id), f.service.start(input())]);
    assert.deepEqual(results.map(r => r.turnDispatch.status), ["accepted", "accepted", "accepted"]);
    assert.equal((await f.service.recover(id)).turnDispatch.status, "accepted");
    assert.equal(f.calls.create, 1);
    assert.equal(count, 3);
  } finally { await cleanup(f); }
});

test("initial Turn failure is explicit and the same idempotency key retries without a second Session", async () => {
  let attempts = 0;
  const f = await fixture({
    activateSession: async () => {
      attempts += 1;
      if (attempts === 1) throw Object.assign(new Error("queue unavailable"), {
        code: "QUEUE_UNAVAILABLE"
      });
    }
  });
  try {
    await assert.rejects(() => f.service.start(input()), {
      code: "START_INITIAL_TURN_FAILED",
      stage: "initial_turn"
    });
    assert.equal(f.store.getWorkerSession("session:one").execution_status, "idle");
    assert.equal(
      f.store.selectOne("SELECT state FROM project_session_startup_operations").state,
      "ready"
    );
    assert.equal(f.calls.create, 1);
    const replay = await f.service.start(input());
    assert.equal(replay.status, "ready");
    assert.equal(replay.idempotentReplay, true);
    assert.equal(replay.turnDispatch.status, "accepted");
    assert.equal(f.calls.create, 1);
    assert.equal(attempts, 2);
  } finally { await cleanup(f); }
});

test("Task creation can persist a ready Session without dispatching an initial Turn", async () => {
  const f = await fixture();
  try {
    const ready = await f.service.start({ ...input(), dispatchInitialTurn: false });
    assert.equal(ready.status, "ready");
    assert.deepEqual(ready.turnDispatch, { status: "deferred", errorCode: null });
    assert.equal(f.calls.activate, 0);
    assert.equal(f.store.getWorkerSession("session:one").execution_status, "idle");
    assert.equal(
      f.store.selectOne("SELECT dispatch_initial_turn FROM project_session_startup_operations").dispatch_initial_turn,
      0
    );
    assert.equal((await f.service.recoverInterruptedStarts()), 0);

    const replay = await f.service.start({ ...input(), dispatchInitialTurn: false });
    assert.equal(replay.idempotentReplay, true);
    assert.deepEqual(replay.turnDispatch, { status: "deferred", errorCode: null });
    const recovered = await f.service.recover(ready.receipt.startupOperationId);
    assert.deepEqual(recovered.turnDispatch, replay.turnDispatch);
    assert.equal(f.calls.activate, 0);
  } finally { await cleanup(f); }
});

test("restart recovery dispatches a ready receipt whose initial Turn was not durably accepted", async () => {
  const f = await fixture();
  try {
    const ready = await f.service.start(input());
    assert.equal(f.calls.activate, 1);
    f.store.db.run(
      "UPDATE project_session_startup_operations SET initial_turn_state='pending' WHERE startup_operation_id=?",
      [ready.receipt.startupOperationId]
    );
    assert.equal((await f.service.recoverInterruptedStarts()), 1);
    // Provider activation precedes the asynchronous commit of the receipt.
    const turnState = () => f.store.selectOne(
      "SELECT initial_turn_state FROM project_session_startup_operations WHERE startup_operation_id=?",
      [ready.receipt.startupOperationId]
    ).initial_turn_state;
    for (let attempt = 0; attempt < 100 && turnState() !== "accepted"; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(f.calls.activate, 2);
    assert.equal(turnState(), "accepted");
  } finally { await cleanup(f); }
});

test("different idempotency keys cannot create concurrent startup operations for one Task", async () => {
  const entered = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const f = await fixture({ createSession: async () => {
    entered.resolve();
    await gate.promise;
  } });
  try {
    const first = assert.rejects(f.service.start(input("start:first")), { code: "START_SESSION_CREATION_FAILED" });
    await entered.promise;
    await assert.rejects(async () => f.service.start(input("start:second")), {
      code: "START_ALREADY_IN_PROGRESS"
    });
    assert.equal(f.store.selectOne("SELECT COUNT(*) AS count FROM project_session_startup_operations").count, 1);
    const error = new Error("stop first"); error.code = "PROVIDER_UNAVAILABLE";
    gate.reject(error);
    await first;
  } finally { await cleanup(f); }
});

test("same idempotency key with different Provider input is rejected", async () => {
  const f = await fixture();
  try {
    await f.service.start(input());
    await assert.rejects(async () => f.service.start({ ...input(), providerId: "claude-sdk" }), {
      code: "START_IDEMPOTENCY_CONFLICT"
    });
  } finally { await cleanup(f); }
});

test("inspects an uncertain Provider outcome before binding and reuses the verified proof", async () => {
  let inspections = 0;
  const f = await fixture({
    inspectProviderBinding: async (binding) => {
      inspections += 1;
      return proof(binding, "resource:already-bound");
    },
    bindProviderWorkspace: async () => assert.fail("verified Provider proof must be reused")
  });
  try {
    const result = await f.service.start(input());
    assert.equal(result.status, "ready");
    assert.equal(inspections, 1);
    assert.equal(result.receipt.bindingGeneration, 1);
  } finally { await cleanup(f); }
});

test("a Provider proof mismatch never reports ready and compensates owned resources", async () => {
  const f = await fixture({
    bindProviderWorkspace: async (binding) => ({ ...proof(binding), canonicalWorkingDirectory: join(tmpdir(), "wrong") })
  });
  try {
    await assert.rejects(() => f.service.start(input()), { code: "START_PROVIDER_CWD_MISMATCH" });
    const operation = f.store.selectOne("SELECT * FROM project_session_startup_operations WHERE worker_session_id='session:one'");
    assert.equal(operation.state, "failed_compensated");
    assert.equal(f.store.selectOne("SELECT COUNT(*) AS count FROM project_session_startup_receipts").count, 0);
    assert.equal(f.calls.compensate, 1);
    assert.equal(f.store.getWorkerSession("session:one").execution_status, "idle");
    assert.equal(f.store.getWorkerSession("session:one").lifecycle_state, "todo");
    assert.equal(f.store.getWorkerSession("session:one").legacy_session_id, f.task.id);
    assert.equal(f.store.getLogicalSession(f.task.id).activeBinding, null);
  } finally { await cleanup(f); }
});

test("receipt write failure rolls back ready state atomically", async () => {
  const f = await fixture();
  try {
    f.store.db.run(
      `CREATE TRIGGER fail_startup_receipt BEFORE INSERT ON project_session_startup_receipts
       BEGIN SELECT RAISE(ABORT, 'injected receipt failure'); END`
    );
    await assert.rejects(() => f.service.start(input()));
    assert.equal(f.store.selectOne("SELECT COUNT(*) AS count FROM project_session_startup_receipts").count, 0);
    assert.equal(f.store.selectOne("SELECT COUNT(*) AS count FROM project_session_startup_bindings WHERE status='ready'").count, 0);
    assert.notEqual(
      f.store.selectOne("SELECT state FROM project_session_startup_operations").state,
      "ready"
    );
    assert.equal(f.calls.activate, 0, "The first turn must wait for the ready receipt");
  } finally { await cleanup(f); }
});

test("ready CAS failure compensates temporary resources without overwriting a concurrent Task owner", async () => {
  const f = await fixture();
  try {
    const bindWorkspace = f.service.providerProjectSessionPort.bindWorkspace;
    f.service.providerProjectSessionPort.bindWorkspace = async (binding, options) => {
      const proofValue = await bindWorkspace(binding, options);
      f.store.db.run(
        `UPDATE logical_sessions SET lifecycle_state='in_progress', execution_status='blocked',
         ownership_revision=ownership_revision+1, updated_at=? WHERE logical_session_id='session:one' AND session_kind='worker'`,
        [new Date().toISOString()]
      );
      return proofValue;
    };
    await assert.rejects(() => f.service.start(input()), { code: "START_READY_COMMIT_CONFLICT" });
    const task = f.store.getWorkerSession("session:one");
    assert.equal(task.lifecycle_state, "in_progress");
    assert.equal(task.execution_status, "blocked");
    assert.equal(task.legacy_session_id, task.id);
    assert.equal(f.store.selectOne("SELECT state FROM project_session_startup_operations").state, "failed_compensated");
  } finally { await cleanup(f); }
});

test("Store guards reject ready without a matching receipt and immutable binding path changes", async () => {
  const f = await fixture();
  try {
    const ready = await f.service.start(input());
    assert.throws(() => f.store.db.run(
      "UPDATE project_session_startup_bindings SET canonical_worktree_path='/tmp/forged' WHERE provider_binding_id=?",
      [ready.receipt.providerBindingId]
    ), /START_BINDING_PATH_IMMUTABLE/);

    f.store.db.run("DELETE FROM project_session_startup_receipts WHERE startup_operation_id=?", [ready.receipt.startupOperationId]);
    f.store.db.run(
      "UPDATE project_session_startup_operations SET state='provider_bound', ready_at=NULL WHERE startup_operation_id=?",
      [ready.receipt.startupOperationId]
    );
    assert.throws(() => f.store.db.run(
      "UPDATE project_session_startup_operations SET state='ready', ready_at=? WHERE startup_operation_id=?",
      [new Date().toISOString(), ready.receipt.startupOperationId]
    ), /START_RECEIPT_REQUIRED/);
  } finally { await cleanup(f); }
});

test("failed Session cleanup leaves a newly allocated Worktree pending", async () => {
  const f = await fixture({
    bindProviderWorkspace: async () => { throw new Error("provider binding refused"); },
    compensateSession: async () => { throw new Error("provider cleanup refused"); }
  });
  try {
    await assert.rejects(() => f.service.start(input()));
    const operation = f.store.selectOne("SELECT startup_operation_id FROM project_session_startup_operations");
    const failed = await f.service.getReceipt({ startupOperationId: operation.startup_operation_id });
    assert.equal(failed.compensation.failedStep, "provider_session_compensated");
    assert.equal(f.calls.compensate, 0);
    assert.ok(!failed.compensation.completedSteps.includes("worktree_preserved_verified_reuse"));
  } finally { await cleanup(f); }
});

test("dirty owned Worktree produces manual-required compensation and no ready state", async () => {
  const f = await fixture({
    createSession: async () => { const error = new Error("provider failed"); error.code = "PROVIDER_UNAVAILABLE"; throw error; },
    compensateWorktree: async () => ({ removed: false, dirty: true, manualRequired: true })
  });
  try {
    await assert.rejects(() => f.service.start(input()), { code: "START_SESSION_CREATION_FAILED" });
    const failed = (await f.service.getReceipt({
      startupOperationId: f.store.selectOne("SELECT startup_operation_id FROM project_session_startup_operations").startup_operation_id
    }));
    assert.equal(failed.status, "failed");
    assert.equal(failed.phase, "failed_manual_cleanup");
    assert.equal(failed.error.code, "START_COMPENSATION_DIRTY_WORKTREE");
    assert.equal(failed.compensation.status, "manual_required");
  } finally { await cleanup(f); }
});

test("stale Provider callback is audited and cannot overwrite the current generation", async () => {
  const f = await fixture();
  try {
    const ready = await f.service.start(input());
    f.store.db.run("UPDATE project_session_startup_bindings SET binding_generation=2 WHERE provider_binding_id=?", [ready.receipt.providerBindingId]);
    f.store.db.run("UPDATE project_session_startup_operations SET binding_generation=2 WHERE startup_operation_id=?", [ready.receipt.startupOperationId]);
    const result = (await f.service.acceptProviderProof({
      providerBindingId: ready.receipt.providerBindingId,
      bindingGeneration: 1,
      providerResourceId: "late:one",
      canonicalWorkingDirectory: ready.receipt.canonicalWorktreePath,
      trustedContextHash: ready.receipt.providerContextHash
    }));
    assert.deepEqual(result, { accepted: false, code: "START_PROVIDER_GENERATION_STALE" });
    assert.equal(
      f.store.selectOne("SELECT provider_resource_id FROM project_session_startup_bindings WHERE provider_binding_id=?", [ready.receipt.providerBindingId]).provider_resource_id,
      "resource:1"
    );
    assert.equal(f.store.selectOne(
      "SELECT COUNT(*) AS count FROM project_session_startup_audit WHERE event='startup.provider_receipt_rejected_stale_generation'"
    ).count, 1);
  } finally { await cleanup(f); }
});

test("future Provider generation is rejected and cannot mutate a ready binding", async () => {
  const f = await fixture();
  try {
    const ready = await f.service.start(input());
    await assert.rejects(async () => (await f.service.acceptProviderProof({
      providerBindingId: ready.receipt.providerBindingId,
      bindingGeneration: 2,
      providerResourceId: "future:one",
      canonicalWorkingDirectory: ready.receipt.canonicalWorktreePath,
      trustedContextHash: ready.receipt.providerContextHash
    })), { code: "START_PROVIDER_GENERATION_INVALID" });
    assert.equal(
      f.store.selectOne("SELECT provider_resource_id FROM project_session_startup_bindings WHERE provider_binding_id=?", [ready.receipt.providerBindingId]).provider_resource_id,
      "resource:1"
    );
    assert.equal(f.store.selectOne(
      "SELECT COUNT(*) AS count FROM project_session_startup_audit WHERE event='startup.provider_receipt_rejected_future_generation'"
    ).count, 1);
  } finally { await cleanup(f); }
});

test("backend reopen recovers an expired worktree_prepared lease without duplicating the Worktree", async () => {
  const f = await fixture();
  try {
    const operationId = "startup:crashed";
    f.store.createSession({ id: f.task.id, title: f.task.title, provider: "codex-app-server",
      agentId: "agent:worker", sessionKind: "worker", projectId: "work:one", workerSessionId: f.task.id,
      status: "blocked", raw: { awaitingStartupBinding: true } });
    const now = "2026-08-30T00:00:00.000Z";
    const allocation = { ...f.allocation, createdByStartupOperationId: operationId };
    f.store.db.run(
      `INSERT INTO project_session_startup_operations (
        startup_operation_id, project_id, worker_session_id, assignee_agent_id, provider_id,
        repository_id, source_session_id, idempotency_key, request_fingerprint, source, state, worktree_id,
        allocation_json, lease_owner, lease_expires_at, correlation_id, allocated_at,
        worktree_prepared_at, updated_at, resource_version, reserved_session_id
      ) VALUES (?, 'work:one', 'session:one', 'agent:worker', 'codex-app-server',
        'repository:one', 'session:source', 'start:crashed', 'fingerprint', 'test', 'worktree_prepared',
        'worktree:one', ?, 'dead-process', '2026-08-30T00:00:00.001Z', 'correlation:crash', ?, ?, ?, 2, 'session:one')`,
      [operationId, JSON.stringify(allocation), now, now, now]
    );
    await f.store.close();
    const reopened = new CorptieStore({
      dbPath: join(f.directory, "db.sqlite"), configPath: join(f.directory, "config.json")
    });
    await reopened.initialize();
    f.store = reopened;
    const core = new CollaborationCore(reopened);
    let created = 0;
    const recovered = new ProjectSessionStartupCoordinator({
      store: projectWorkspaceTestStore(reopened),
      leaseOwner: "recovery-worker",
      clock: () => "2026-08-30T00:01:00.000Z",
      authorizeStart: async (value) => ({
        ...value, projectId: "work:one", repositoryId: "repository:one",
        taskTitle: "Authoritative_startup"
      }),
      prepareWorktree: async () => { throw new Error("must reuse committed allocation"); },
      inspectWorktree: async ({ allocation: value }) => value,
      providerProjectSessionPort: {
        createSession: async ({ providerId, workspace }) => {
          created += 1;
          reopened.upsertSession({
            id: f.task.id, status: "completed", title: "Recovered", provider: providerId,
            agentId: "agent:worker", sessionKind: "worker", projectId: "work:one",
            workerSessionId: "session:one", cwd: workspace.canonicalWorktreePath, deferWorkerSessionProjection: true
          });
          reopened.createLogicalSessionRoute({
            logicalSessionId: f.task.id, legacySessionId: f.task.id, sessionKind: "worker", projectId: "work:one",
            providerThreadId: "thread:recovered", providerSessionId: "provider:recovered",
            providerId, boundCwd: workspace.canonicalWorktreePath, sessionName: "Recovered"
          });
          core.bindSession({ agentId: "agent:worker", sessionId: f.task.id });
          return reopened.getSession(f.task.id);
        },
        bindWorkspace: async (value) => proof(value, "resource:recovered"),
        inspectBinding: async () => null,
        activateSession: async (activation) => ({
          providerResourceId: "resource:recovered",
          canonicalWorkingDirectory: activation.workingDirectory,
          toolContractHash: "c".repeat(64), instructionSourcesHash: "d".repeat(64)
        }),
        compensateSession: async () => {}
      }
    });
    const [result, concurrent] = await Promise.all([recovered.recover(operationId), recovered.recover(operationId)]);
    assert.equal(concurrent.receipt.receiptHash, result.receipt.receiptHash);
    assert.equal(reopened.selectOne("SELECT attempt FROM project_session_startup_operations WHERE startup_operation_id=?", [operationId]).attempt, 2);
    assert.equal(result.status, "ready");
    assert.equal(created, 1);
    assert.equal(reopened.selectOne("SELECT COUNT(*) AS count FROM project_session_startup_operations").count, 1);
    assert.equal(reopened.selectOne("SELECT COUNT(*) AS count FROM project_session_startup_receipts").count, 1);
    assert.equal(reopened.selectOne(
      "SELECT COUNT(*) AS count FROM project_session_startup_audit WHERE event='startup.lease_taken_over'"
    ).count, 1);
  } finally { await cleanup(f); }
});


test("deletion interrupts startup before activation and waits for compensation",async()=>{
  let entered,release;
  const gate=new Promise(resolve=>{release=resolve;});
  const waiting=new Promise(resolve=>{entered=resolve;});
  const f=await fixture({inspectProviderBinding:async()=>{entered();await gate;return null;}});
  try {
    const start=f.service.start(input("start:delete"));
    const rejected=assert.rejects(start,error=>error.code==="START_CANCELLED_FOR_DELETION");
    await waiting;
    f.store.markWorkerSessionDeletion(f.task.id,"deleting",null);
    const cancelled=f.service.cancelForWorkerSessionDeletion(f.task.id);
    release();
    await Promise.all([rejected,cancelled]);
    assert.equal(f.calls.activate,0);
    assert.equal(f.store.selectOne("SELECT state FROM project_session_startup_operations WHERE worker_session_id=?",[f.task.id]).state,"failed_compensated");
  }finally{await cleanup(f);}
});

test("slow workspace and Provider preparation retain one creation identity without an initial message", async () => {
  const f = await fixture();
  let releaseWorkspace, releaseProvider, enteredWorkspace, enteredProvider;
  const workspaceGate = new Promise(resolve => { releaseWorkspace = resolve; });
  const providerGate = new Promise(resolve => { releaseProvider = resolve; });
  const workspaceEntered = new Promise(resolve => { enteredWorkspace = resolve; });
  const providerEntered = new Promise(resolve => { enteredProvider = resolve; });
  const warm = Promise.withResolvers();
  let warmups = 0;
  const handshake = Promise.withResolvers();
  f.service.providerProjectSessionPort.runtimeWarmupFor = () => async ({ cwd }) => {
    warmups++;
    await workspaceEntered;
    warm.resolve(cwd);
    return handshake.promise;
  };
  const prepare = f.service.prepareWorktree;
  const create = f.service.providerProjectSessionPort.createSession;
  const durations = {};
  f.service.prepareWorktree = async (...args) => {
    const started = performance.now(); enteredWorkspace();
    args[0].onDirectoryReady(f.allocation.canonicalWorktreePath);
    await workspaceGate;
    const result = await prepare(...args);
    durations.workspaceMs = performance.now() - started;
    return result;
  };
  f.service.providerProjectSessionPort.createSession = async (...args) => {
    const started = performance.now(); enteredProvider();
    assert.equal(await args[0].runtimeWarmup, "prepared");
    await providerGate;
    const result = await create(...args);
    durations.providerMs = performance.now() - started;
    return result;
  };
  let first, duplicate;
  try {
    const command = { ...input("start:controlled-slow"), dispatchInitialTurn: false };
    first = f.service.start(command);
    assert.equal(await warm.promise, f.allocation.canonicalWorktreePath);
    duplicate = f.service.start(command);
    assert.equal(f.calls.create, 0);
    assert.equal(f.store.getWorkerSession("session:one").legacy_session_id, f.task.id);
    assert.equal(f.store.getLogicalSession(f.task.id).activeBinding, null);
    await new Promise(resolve => setTimeout(resolve, 60));
    releaseWorkspace();
    await providerEntered;
    assert.equal(warmups, 1);
    handshake.resolve("prepared");
    assert.equal(f.calls.prepare, 1);
    await new Promise(resolve => setTimeout(resolve, 60));
    releaseProvider();
    const [a, b] = await Promise.all([first, duplicate]);
    assert.equal(a.status, "ready");
    assert.equal(b.session.id, a.session.id);
    assert.equal(f.calls.prepare, 1);
    assert.equal(f.calls.create, 1);
    assert.equal(f.store.selectOne("SELECT dispatch_initial_turn FROM project_session_startup_operations WHERE startup_operation_id=?", [a.receipt.startupOperationId]).dispatch_initial_turn, 0);
    assert.ok(durations.workspaceMs >= 50);
    assert.ok(durations.providerMs >= 50);
    console.info(`[creation-delay-evidence] ${JSON.stringify(durations)}`);
  } finally {
    handshake.resolve(); releaseWorkspace(); releaseProvider();
    await Promise.allSettled([first, duplicate].filter(Boolean));
    await cleanup(f);
  }
});

test("failed child resumes the same deletion after a changed worktree is restored", async () => {
  const f = await fixture({ child: true,
    createSession: async () => { throw new Error("provider refused"); },
    compensateWorktree: async () => ({ manualRequired: true })
  });
  try {
    f.store.db.run("UPDATE logical_sessions SET creation_state='pending' WHERE logical_session_id=? AND session_kind='worker'", [f.task.id]);
    let changed = true, removals = 0, receipt;
    const port = projectWorkspaceTestStore(f.store);
    const deletion = new TaskDeletionService({ store:port,
      authorize: ({actor,task}) => port.readWorkerSessionDeletionAuthorization(actor,task.id),
      inspectWorktree: async () => ({status:"available",repositoryId:"repository:one",unchangedStartupBranch:!changed,
        worktree:{ worktreeId:"worktree:one",canonicalPath:f.allocation.canonicalWorktreePath,
          branchName:"task/one",headOid:COMMIT,dirty:changed,mergedIntoMain:false }}),
      removeWorktree: async () => { removals++; return {removed:true}; },
      deleteSession: async () => assert.fail("Provider refused before creating a Session"),
      handleArtifacts: async () => ({disposition:"retain"})
    });
    f.service.requestFailedChildCleanup = async op => { receipt = await deletion.requestFailedStartupCleanup(op); };
    await assert.rejects(f.service.start(input()));
    assert.ok(receipt?.operation);
    const id = receipt.operation.operationId;
    await deletion.inFlight.get(id);
    assert.equal((await deletion.getOperation(id)).errorCode,"STARTUP_WORKTREE_CHANGED");
    assert.equal(receipt.operation.input.reservation.sessionId, f.task.id);
    assert.equal(await port.readWorkerSessionDeletionAuthorization({ type: "startup_cleanup", id: "startup:unrelated" }, f.task.id), false);
    assert.equal(f.store.getSession(f.task.id), null);
    assert.equal(removals,0);
    changed = false;
    const application = new ProjectSessionStartApplicationService({store:port,coordinator:f.service,providerRegistry:{supports:()=>true}});
    const source = {workerSessionId:f.task.id,sourceSessionId:"session:source"};
    const status = await application.workerSessionStartup(source);
    assert.equal(status.cleanup.operationId,id);
    assert.equal(status.cleanup.errorCode,"STARTUP_WORKTREE_CHANGED");
    await application.retryWorkerSessionStartup({...source,startupOperationId:id});
    await deletion.inFlight.get(id);
    assert.equal(receipt.operation.operationId,id);
    assert.equal((await deletion.getOperation(id)).state,"succeeded");
    assert.equal(removals,1);
    assert.equal(f.store.selectOne("SELECT 1 FROM sessions WHERE id=?", [f.task.id]), null);
    assert.equal(f.store.selectOne("SELECT deletion_status FROM logical_sessions WHERE session_kind='worker' AND logical_session_id=?",[f.task.id]).deletion_status,"deleted");
  } finally { await cleanup(f); }
});

test("startup attaches the committed active Session binding before ready notification", async () => {
  const order = [];
  let attachment;
  const f = await fixture({
    sessionReady: async input => {
      await new Promise(resolve => setImmediate(resolve));
      attachment = input;
      order.push("attached");
    },
    onReady: () => order.push("ready")
  });
  try {
    const result = await f.service.start({ ...input(), dispatchInitialTurn: false });
    assert.deepEqual(order, ["attached", "ready"]);
    const logical = f.store.getLogicalSessionByLegacySessionId(attachment.session.id);
    assert.equal(attachment.providerBindingId, logical.activeBinding.bindingId);
    assert.notEqual(attachment.providerBindingId, result.receipt.providerBindingId);
  } finally { await cleanup(f); }
});

test("failed checkout aborts an in-flight handshake without waiting for a session or sending a prompt", async () => {
  const f = await fixture();
  let aborted = false;
  f.service.providerProjectSessionPort.runtimeWarmupFor = () => ({ signal }) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => { aborted = true; reject(signal.reason); }, { once: true });
  });
  f.service.prepareWorktree = async ({ onDirectoryReady }) => {
    onDirectoryReady(f.allocation.canonicalWorktreePath);
    throw new Error("checkout failed");
  };
  try {
    await assert.rejects(f.service.start(input()), { code: "START_WORKTREE_PREPARATION_FAILED" });
    assert.equal(aborted, true);
    assert.equal(f.calls.create, 0);
    assert.equal(f.calls.activate, 0);
  } finally { await cleanup(f); }
});

test("failed speculative handshake falls back to exactly one ordinary create", async () => {
  const f = await fixture();
  f.service.providerProjectSessionPort.runtimeWarmupFor = () => () => { throw new Error("offline"); };
  const prepare = f.service.prepareWorktree;
  f.service.prepareWorktree = options => {
    options.onDirectoryReady(f.allocation.canonicalWorktreePath);
    return prepare(options);
  };
  const create = f.service.providerProjectSessionPort.createSession;
  f.service.providerProjectSessionPort.createSession = async options => {
    assert.equal(await options.runtimeWarmup, null);
    return create(options);
  };
  try {
    assert.equal((await f.service.start({ ...input(), dispatchInitialTurn: false })).status, "ready");
    assert.equal(f.calls.create, 1);
    assert.equal(f.calls.activate, 0);
  } finally { await cleanup(f); }
});

function desktopCreation(f, { supported = true } = {}) {
  const store = projectWorkspaceTestStore(f.store);
  const projectService = new ProjectApplicationService({ store });
  const startup = new ProjectSessionStartApplicationService({
    store, coordinator: f.service, providerRegistry: { supports: () => supported }
  });
  const { deletion } = failedStartupDeletion(store);
  const call = (path, body, headers = {}) => new Promise(resolve => {
    handleEntityHttpRequest({
      request: { method: body ? "POST" : "GET", headers, socket: { remoteAddress: "127.0.0.1" },
        async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)); } },
      url: new URL(path, "http://localhost"),
      response: { writeHead(status) { this.status = status; }, end(json) { resolve({ status: this.status, body: JSON.parse(json) }); } },
      projectService, startProjectSession: command => startup.start(command),
      sessionStartupRecovery: (input, retry) => retry ? startup.retryWorkerSessionStartup(input) : startup.workerSessionStartup(input),
      deleteFailedStartupSession: (...args) => deletion.deleteFailedStartupSession(...args)
    });
  });
  return {
    create: (providerId = "codex-app-server") => call("/desktop/worker-sessions/create", {
      id: f.task.id, projectId: f.task.project_id, title: f.task.title, idempotencyKey: f.task.id,
      mainAgentId: f.task.role_id, providerId
    }),
    operation: (body, headers) => call("/desktop/creation-operations/" + f.task.id, body, headers),
    deletion
  };
}

test("desktop failure before admission can return to the editor with no deletion", async () => {
  const f = await fixture({ desktop: true });
  try {
    const { create, operation } = desktopCreation(f, { supported: false });
    const failure = await create();
    assert.equal(failure.body.creationState, "failed", JSON.stringify(failure));
    assert.equal(failure.body.code, "PROVIDER_CAPABILITY_UNAVAILABLE");
    const { body } = await operation();
    assert.equal(body.unstarted, true, JSON.stringify(body));
    assert.equal(body.canDiscard, false);
    assert.deepEqual(f.store.listSessionsByWorkerSession(f.task.id), []);
    assert.equal((await operation({ action: "discard", projectId: f.task.project_id })).status, 409);
  } finally { await cleanup(f); }
});

for (const provider of ["codex-app-server", "claude-sdk", "openclacky"]) {
  test(provider + ": discard an empty failed desktop creation without a provider or Git delete", async () => {
    const f = await fixture({ desktop: true });
    try {
      const { create, operation } = desktopCreation(f);
      f.service.prepareWorktree = async () => { throw new Error("private workspace failure"); };
      const failure = await create(provider);
      assert.equal(failure.body.creationState, "failed", JSON.stringify(failure.body));
      assert.equal(failure.body.workerSessionId, f.task.id);
      const { body: status } = await operation();
      assert.equal(status.canDiscard, true, JSON.stringify(status));
      assert.equal(status.status, "failed");
      assert.equal(status.startupOperationId, failure.body.startupOperationId);
      const [reserved] = f.store.listSessionsByWorkerSession(f.task.id);
      assert.equal(status.reservedSessionId, reserved.id);
      assert.equal(reserved.awaitingStartupBinding, true);
      const discard = { action: "discard", projectId: status.projectId,
        startupOperationId: status.startupOperationId, reservedSessionId: reserved.id };
      for (const patch of [{ projectId: "project:other" }, { startupOperationId: "other" }, { reservedSessionId: "session:source" }]) {
        assert.equal((await operation({ ...discard, ...patch })).status, 409);
      }
      assert.equal((await operation(discard, { "x-corptie-session-id": "session:source" })).status, 403);
      assert.equal((await operation(discard, { origin: "https://example.org" })).status, 403);
      assert.equal(f.store.listSessionsByWorkerSession(f.task.id).length, 1);
      const deleted = await operation(discard);
      assert.equal(deleted.body.deleted, true, JSON.stringify(deleted));
      assert.equal(deleted.body.reservedSessionId, reserved.id);
      assert.deepEqual(f.store.listSessionsByWorkerSession(f.task.id), []);
      assert.ok(!f.store.getWorkerSession(f.task.id));
      assert.ok(f.store.getSession("provider:source"));
      assert.deepEqual(await operation(discard), deleted, "lost acknowledgement replays the same deletion");
      assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM session_deletion_operations").n, 1);
    } finally { await cleanup(f); }
  });
}

test("a retry that binds the reservation during inspection wins over stale discard", async () => {
  const f = await fixture({ desktop: true });
  try {
    const { create, operation, deletion } = desktopCreation(f);
    const prepare = f.service.prepareWorktree;
    f.service.prepareWorktree = async () => { throw new Error("workspace refused"); };
    await create();
    const { body: status } = await operation();
    assert.ok(status.canRetry && status.canDiscard, JSON.stringify(status));
    f.service.prepareWorktree = prepare;
    const retry = { action: "retry", startupOperationId: status.startupOperationId, projectId: status.projectId };
    const inspect = deletion.inspect.bind(deletion);
    deletion.inspect = async (...args) => {
      const plan = await inspect(...args);
      const result = await operation(retry);
      assert.equal(result.body.status, "ready", JSON.stringify(result));
      return plan;
    };
    const result = await operation({ ...retry, action: "discard", reservedSessionId: status.reservedSessionId });
    assert.equal(result.body.code, "TASK_DELETE_SCOPE_INVALID", JSON.stringify(result));
    assert.equal((await operation(retry)).body.status, "ready");
    assert.equal(f.store.getWorkerSession(f.task.id).legacy_session_id, status.reservedSessionId);
    assert.equal(f.calls.create, 1);
    assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM session_deletion_operations").n, 0);
  } finally { await cleanup(f); }
});

for (const other of [true, false]) test("desktop discard preserves a remaining worktree, message history=" + other, async () => {
  const f = await fixture({ desktop: true, createSession: async () => { throw new Error("provider refused"); },
    compensateWorktree: async () => ({ manualRequired: true, dirty: true }) });
  try {
    const { create, operation } = desktopCreation(f);
    await create();
    const { body: status } = await operation();
    assert.equal(status.canDiscard, true, JSON.stringify(status));
    assert.equal(status.canRetry, false);
    const discard = { action: "discard", projectId: status.projectId,
      startupOperationId: status.startupOperationId, reservedSessionId: status.reservedSessionId };
    if (!other) {
      const retained = f.store.getGitWorktree("worktree:one");
      assert.ok(retained);
      const result = await operation(discard);
      assert.equal(result.body.deleted, true, JSON.stringify(result));
      assert.deepEqual(f.store.getGitWorktree("worktree:one"), retained);
      return;
    }
    f.store.upsertTimelineItemProjection(f.task.id, { id: "message:keep", type: "userMessage", text: "Keep",
      status: "completed", createdAt: "2026-09-01T00:00:00Z" });
    assert.equal((await operation()).body.canDiscard, false);
    const result = await operation(discard);
    assert.equal(result.status, 409);
    assert.equal(f.store.getSessionItem(f.task.id, "message:keep").text, "Keep");
  } finally { await cleanup(f); }
});

test("worktree retirement queues native erasure and releases the startup reservation", async () => {
  const f = await fixture({ attachWorktree: true });
  try {
    await f.service.start({ ...input(), dispatchInitialTurn: false });
    const store = projectWorkspaceTestStore(f.store);
    const logicalSessionId = "session:one";
    const sessionId = f.store.getLogicalSession(logicalSessionId).legacySessionId;
    const targets = [{ sessionId, logicalSessionId }];
    await assert.rejects(store.retireRepositoryWorktreeSessions("another", targets, "worktreeOperation"),
      { code: "SESSION_BINDING_CHANGED" });
    assert.deepEqual(await store.retireRepositoryWorktreeSessions("worktree:one", targets, "worktreeOperation"), [sessionId]);
    let job = await store.readSessionErasure(sessionId);
    assert.equal(job.threads[0].providerSessionId, "provider:worker:1");
    while (job.historyPage != null) job = await store.drainSessionErasurePage(sessionId);
    assert.equal(f.store.selectOne("SELECT 1 FROM sessions WHERE id=?", [sessionId]), null);
    const retired = f.store.selectOne("SELECT legacy_session_id,active_thread_id,active_workspace_id,deleted_at FROM logical_sessions WHERE logical_session_id=?", [logicalSessionId]);
    assert.ok(retired.deleted_at);
    assert.equal(retired.legacy_session_id, null);
    assert.equal(retired.active_thread_id, null);
    assert.equal(retired.active_workspace_id, null);
    assert.equal(f.store.getWorkerSession(logicalSessionId), null);
    assert.equal(f.store.selectOne("SELECT 1 FROM logical_sessions WHERE session_kind='worker' AND legacy_session_id=?", [sessionId]), null);
    assert.ok(f.store.getSession("provider:source"));
  } finally { await cleanup(f); }
});
