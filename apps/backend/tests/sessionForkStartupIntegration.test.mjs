import assert from "node:assert/strict";
import test from "node:test";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { join } from "node:path";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { projectWorkspaceTestStore } from "./helpers/projectWorkspaceTestStore.mjs";
import { createGitWorkspaceSnapshot, inspectGitWorkspace } from "../src/utils/gitWorktreeInventory.mjs";
import { cleanupArtifactCommitHook } from "../src/runtime/artifactCommitHook.mjs";
import { GitWorkspaceManager } from "../src/runtime/gitWorkspaceManager.mjs";
import { createForkWorktree } from "../src/runtime/forkWorktree.mjs";
import { AgentProviderRegistry } from "../src/agent-provider/agentProviderRegistry.mjs";
import { CallbackAgentProvider } from "../src/agent-provider/callbackAgentProvider.mjs";
import { AGENT_PROVIDER_CAPABILITIES as C } from "../src/agent-provider/contracts.mjs";
import { SessionBindingRepository } from "../src/agent-provider/sessionBindingRepository.mjs";
import { persistedProviderWorkspaceProof } from "../src/agent-provider/providerWorkspaceBindingService.mjs";
import { AsyncCollaborationCore } from "../src/application/asyncCoordinationServices.mjs";
import { ProjectApplicationService } from "../src/application/projectApplicationService.mjs";
import { createProjectSessionStartupComposition } from "../src/application/projectSessionStartupComposition.mjs";
import { createProviderSessionRouteBootstrap } from "../src/application/providerSessionRouteBootstrap.mjs";
import { createSessionApplicationComposition } from "../src/application/sessionApplicationComposition.mjs";
import { createSessionCreationOperation } from "../src/application/sessionCreationOperation.mjs";
import { createEntitySessionLaunchers } from "../src/application/entitySessionLaunchers.mjs";
import { createSessionForkOperations } from "../src/application/sessionForkOperations.mjs";
import { createSessionTitleReservations } from "../src/application/sessionTitleReservations.mjs";
import { desiredToolDomainIds } from "../src/application/sessionToolBindingProjection.mjs";
import { ChatResourceService } from "../src/application/chatResourceService.mjs";
import { DESKTOP_TASK_CREATOR } from "../src/contracts/projectSessionStartCommand.mjs";
import { ClientDeviceAuthority, pairedDeviceActor } from "../src/application/clientDeviceAuthority.mjs";
import { ClientDeviceGateway } from "../src/application/clientDeviceGateway.mjs";
import { ClientSessionAPI } from "../src/application/clientSessionAPI.mjs";

const execFile = promisify(execFileCallback);
const desktop = { actorId: DESKTOP_TASK_CREATOR };
const paired = { actorId: pairedDeviceActor({ deviceId: "device:fork" }).id };
const providerId = "test-fork";

async function fixture(t, { rejectProvider = false } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "corptie-worker-fork-")));
  const main = join(root, "main"), cwd = join(root, "source");
  const seed = new CorptieStore({ dbPath: join(root, "db.sqlite"), configPath: join(root, "config.json"),
    dataRoot: root, manageProcessEnvironment: false });
  t.after(async () => { await seed.close(); await rm(root, { recursive: true, force: true }); });
  await seed.initialize({ resolveDataPath: false });
  const git = (...args) => execFile("git", ["-C", main, ...args]);
  await execFile("git", ["init", "-b", "main", main]);
  await git("-c", "user.name=Test", "-c", "user.email=test@corptie.local", "commit", "--allow-empty", "-m", "init");
  await git("worktree", "add", "-b", "source", cwd, "HEAD");
  await writeFile(join(cwd, "untracked.txt"), "source content");
  const snapshot = await createGitWorkspaceSnapshot(cwd);
  seed.upsertGitWorkspaceSnapshot(snapshot);
  const repositoryId = snapshot.repository.id;
  const tree = snapshot.worktrees.find(row => row.branchName === "source");
  const role = seed.createAgent({ id: "agent:worker", name: "Worker", role: "independentContributor" });
  const project = seed.createProject({ id: "work:one", name: "One", contributorAgentIds: [role.agentId],
    workspaceId: seed.getGitRepository(repositoryId).workspaceId });
  const worker = seed.createWorkerSession({ projectId: project.id, mainAgentId: role.agentId,
    title: "Source", priority: "low" });
  // A migrated public key must still address exactly the original messages.
  const sourceId = "session:original-projection";
  seed.createSession({ id: sourceId, title: worker.title, provider: providerId, agentId: role.agentId,
    sessionKind: "worker", workerSessionId: worker.id, projectId: project.id, cwd, status: "completed" });
  const route = seed.createLogicalSessionRoute({ logicalSessionId: worker.id, legacySessionId: sourceId,
    providerThreadId: "native:source", providerSessionId: "native:source", providerId,
    boundCwd: cwd, projectId: project.id, sessionKind: "worker", repositoryId, worktreeId: tree.worktreeId,
    permissionSnapshot: { sandboxPolicy: { type: "read-only" }, approvalPolicy: "on-request" } });
  seed.db.run("UPDATE logical_sessions SET lifecycle_state='in_progress' WHERE logical_session_id=? AND session_kind='worker'", [worker.id]);
  for (const [id, turnId, type] of [["user", "first", "userMessage"], ["answer", "first", "agentMessage"],
    ["later", "second", "agentMessage"]]) {
    seed.upsertTimelineItemProjection(sourceId, { id, turnId, type, text: id, turnStatus: "completed",
      bindingId: route.activeBinding.bindingId, status: "completed", createdAt: "2026-09-01T00:00:00Z" });
  }
  const store = projectWorkspaceTestStore(seed);
  const collaborationCore = new AsyncCollaborationCore({ store });
  await collaborationCore.bindSession({ sessionId: sourceId, agentId: role.agentId });
  const projectService = new ProjectApplicationService({ store });
  const calls = { forks: 0, prompts: 0, events: [] };
  const emitEvent = type => calls.events.push(type);
  const prompt = () => { calls.prompts++; assert.fail("A fork never dispatches a Turn"); };
  const provider = new CallbackAgentProvider({ id: providerId, transport: "test", displayName: "Test",
    capabilities: [C.SESSION_FORK, C.SESSION_CREATE, C.SESSION_RESUME, C.CONVERSATION_SEND, C.WORKSPACE_BIND],
    metadata: { toolSchemaCapabilities: { restrictedGateway: true } } }, {
    createSession: () => assert.fail("Worker history must go through session.fork"),
    resumeSession: () => assert.fail("No extra resume is required"), send: prompt,
    inspectWorkspaceBinding: () => null, bindWorkspace: input => persistedProviderWorkspaceProof(seed, input),
    forkSession(input, context) {
      calls.forks++;
      const op = seed.selectOne("SELECT * FROM session_fork_operations WHERE target_session_id=?", [context.workerSessionId]);
      assert.equal(op.state, "creating");
      const pending = seed.getWorkerSession(op.target_session_id);
      assert.equal(pending.creation_state, "pending");
      assert.equal(pending.legacy_session_id, op.target_session_id);
      assert.equal(pending.parent_logical_session_id, null);
      assert.equal(pending.active_thread_id, null);
      assert.equal(seed.getSession(pending.legacy_session_id).awaitingStartupBinding, true);
      assert.equal(context.reservedSessionId, op.target_session_id);
      assert.equal(context.actorId, role.agentId);
      assert.equal(context.forkSource.reference.logicalSessionId, worker.id);
      assert.equal(context.forkSource.point.itemId, "answer");
      assert.notEqual(input.cwd, cwd);
      assert.deepEqual(input.runtimeWorkspaceRoots, [input.cwd]);
      assert.equal(input.sandbox, "read-only");
      assert.equal(input.approvalPolicy, "on-request");
      if (rejectProvider) throw Object.assign(new Error("Provider refused"), { code: "PROVIDER_REFUSED" });
      return { id: "native:fork", title: input.title, status: "idle", sessionKind: "worker",
        external: { provider: providerId, threadId: "native:fork", cwd: input.cwd, sandbox: input.sandbox, approvalPolicy: input.approvalPolicy } };
    }
  });
  const agentProviderRegistry = new AgentProviderRegistry([provider]);
  const chatResourceService = new ChatResourceService({ store, environmentRoot: root });
  const sessionApplicationService = createSessionApplicationComposition({
    store, collaborationCore, agentProviderRegistry, chatResourceService, emitEvent,
    sessionBindingRepository: new SessionBindingRepository({ store: seed }),
    ...createProviderSessionRouteBootstrap({ store, inspectGitWorkspace })
  });
  const resolveSessionProviderId = id => agentProviderRegistry.resolveId(id);
  const { createProviderProjectSession } = createEntitySessionLaunchers({
    store, projectService, collaborationCore, agentProviderRegistry, resolveSessionProviderId,
    createSessionThroughApplication: (...args) => createSessionThroughApplication(...args)
  });
  const { projectSessionStartApplicationService: startup, projectSessionStartupCoordinator: coordinator } =
    createProjectSessionStartupComposition({
      store, readDataRoot: () => root, projectService, agentProviderRegistry, sessionApplicationService,
      forkContextForWorkerSession: id => service.contextForWorkerSession(id),
      prepareConversationForkWorkspace: (...args) => prepareConversationForkWorkspace(...args),
      ensureWorkerSessionWorkspace: () => assert.fail("Fork cannot use the ordinary worker checkout"),
      createProviderProjectSession, requiredWorkspaceInstructionSources: async () => [],
      knownGlobalInstructionSources: async () => [], admitReliableSessionMessage: prompt,
      gitWorkspaces: new GitWorkspaceManager({ store }),
      repositoryApplicationService: { requireRepository: async id => {
        assert.equal(id, repositoryId);
        return { ...await store.getGitRepository(id), mainPath: main };
      } },
      projectCodeApplicationService: { prewarm: async () => ({ status: "disabled" }) },
      resolveSessionProviderId, emitEvent
    });
  const { sessionForkService: service, prepareConversationForkWorkspace } = createSessionForkOperations({
    store, layout: { worktreesDirectory: join(root, "forks") }, agentProviderRegistry, sessionApplicationService,
    projectSessionStartApplicationService: startup, chatResourceService, collaborationCore, emitEvent,
    createForkWorktree, cleanupArtifactCommitHook,
    createSessionThroughApplication: (...args) => createSessionThroughApplication(...args)
  });
  const { createSessionThroughApplication } = createSessionCreationOperation({
    store, sessionApplicationService, sessionForkService: service, sessionTitleReservations: createSessionTitleReservations({ store }),
    desiredToolDomainIds, assertDirectory: async path => assert.ok((await stat(path)).isDirectory()),
    emitEvent, sendUnifiedSessionMessage: prompt
  });
  const input = { requestId: "request-worker-123", title: "Branch", itemId: "answer",
    sourceBindingId: route.activeBinding.bindingId, priority: "high" };
  return { root, seed, store, service, startup, coordinator, input, project, worker, role, route, cwd, sourceId, calls };
}

test("authenticated worker fork uses one reservation, real startup authorization and a separate Git Worktree", async t => {
  const f = await fixture(t);
  const authority = new ClientDeviceAuthority(join(f.root, "auth"));
  await authority.initialize();
  const invite = authority.invite();
  const claim = authority.claim({ ...invite, name: "iPhone" });
  authority.approve(invite.pairingId, true);
  const credentials = await authority.exchange(claim);
  const actor = { actorId: pairedDeviceActor(credentials).id };
  const sessionAPI = new ClientSessionAPI({ store: f.store, messageStore: f.store, fork: f.service });
  const gateway = new ClientDeviceGateway(authority, { sessionAPI });
  const server = createServer((req, res) => gateway.handle(req, res));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const endpoint = `http://127.0.0.1:${server.address().port}/client/v1/sessions/${encodeURIComponent(f.sourceId)}/fork`;
  const headers = { authorization: `Bearer ${credentials.accessToken}`, "content-type": "application/json" };
  const create = input => fetch(endpoint, { headers, method: "POST", body: JSON.stringify(input) });
  const preview = await (await fetch(endpoint + "?itemId=answer", { headers })).json();
  assert.equal(preview.sourceSessionId, f.sourceId);
  assert.equal(preview.sourceBindingId, f.input.sourceBindingId);
  assert.equal(preview.projectName, "One");
  assert.equal(preview.priority, "low");
  const forged = await create({ ...f.input, actorId: DESKTOP_TASK_CREATOR });
  assert.equal(forged.status, 400);
  assert.equal(await f.service.operation(f.input.requestId) ?? null, null);
  const responses = await Promise.all([create(f.input), create(f.input)]);
  const receipts = await Promise.all(responses.map(async response => {
    const value = await response.json();
    assert.equal(response.status, 201, JSON.stringify(value));
    return value;
  }));
  const a = await f.service.create(f.sourceId, f.input, actor);
  for (const receipt of receipts) assert.deepEqual(receipt, { sessionID: a.session.id });
  const op = await f.service.operation(f.input.requestId);
  assert.equal(op.state, "ready");
  assert.equal(op.source_session_id, f.sourceId);
  assert.equal(JSON.parse(op.input_json).actorId, actor.actorId);
  assert.equal(JSON.parse(op.input_json).sourceLogicalSessionId, f.worker.id);
  assert.equal(op.target_session_id, a.workerSessionId);
  assert.match(a.workerSessionId, /^session:[0-9a-f-]{36}$/);
  assert.equal(a.workerSessionId, a.session.id);
  assert.equal(a.session.workerSessionId, a.workerSessionId);
  assert.equal(a.session.sessionKind, "worker");
  const target = f.seed.getWorkerSession(a.workerSessionId);
  assert.notEqual(target.id, f.worker.id);
  assert.equal(target.legacy_session_id, a.session.id);
  assert.equal(target.project_id, f.project.id);
  assert.equal(target.parent_logical_session_id, null);
  assert.equal(target.role_id, f.role.agentId);
  assert.equal(target.title, "Branch");
  assert.equal(target.priority, "high");
  assert.equal(target.creation_state, "ready");
  const binding = await f.startup.getSessionBinding(target.id);
  assert.ok(f.coordinator.verifyReceipt(binding.receipt));
  assert.equal(binding.receipt.workerSessionId, target.id);
  assert.equal(binding.receipt.logicalSessionId, target.id);
  assert.notEqual(binding.receipt.worktreeId, f.route.activeWorkspaceId);
  const journal = f.seed.selectOne("SELECT * FROM project_session_startup_operations WHERE worker_session_id=?", [target.id]);
  assert.equal(journal.source_session_id, `user:paired-device:${credentials.deviceId}`);
  const audit = f.seed.selectOne(`SELECT actor_logical_session_id,details_json FROM project_session_startup_audit
    WHERE startup_operation_id=? AND event='startup.allocated'`, [journal.startup_operation_id]);
  assert.equal(audit.actor_logical_session_id, null);
  assert.equal(JSON.parse(audit.details_json).actorId, actor.actorId);
  assert.equal(journal.dispatch_initial_turn, 0);
  assert.equal(journal.reserved_session_id, target.id);
  assert.equal(journal.state, "ready");
  assert.equal(f.seed.getLogicalSession(target.id).activeBinding.providerSessionId, "native:fork");
  assert.equal(f.seed.getLogicalSession(f.worker.id).activeBinding.providerSessionId, "native:source");
  assert.deepEqual(f.seed.getItems(target.legacy_session_id).map(row => row.text).sort(), ["answer", "user"]);
  const path = join(binding.receipt.canonicalWorktreePath, "untracked.txt");
  assert.equal(await readFile(path, "utf8"), "source content");
  await writeFile(path, "fork only");
  assert.equal(await readFile(join(f.cwd, "untracked.txt"), "utf8"), "source content");
  await authority.revoke(credentials.deviceId);
  assert.equal((await create(f.input)).status, 401);
  await assert.rejects(f.service.create(f.sourceId, f.input, paired), { code: "FORK_IDEMPOTENCY_CONFLICT" });
  await assert.rejects(f.service.create(f.sourceId, f.input, desktop), { code: "FORK_IDEMPOTENCY_CONFLICT" });
  assert.equal(f.calls.forks, 1);
  assert.equal(f.calls.prompts, 0);
  assert.ok(f.calls.events.includes("WorkerSessionChanged"));
  assert.equal(f.calls.events.filter(type => type === "SessionForked").length, 1);
});

test("fork recovery verifies persisted receipt contents and the live Provider binding before resuming", async t => {
  const f = await fixture(t);
  const result = await f.service.create(f.sourceId, f.input, desktop);
  const { receipt } = await f.startup.getSessionBinding(result.workerSessionId);
  const db = f.seed.db;
  db.run("UPDATE session_fork_operations SET state='finalizing' WHERE request_id=?", [f.input.requestId]);
  const setReceipt = value => db.run("UPDATE project_session_startup_receipts SET receipt_json=? WHERE startup_operation_id=?",
    [JSON.stringify(value), receipt.startupOperationId]);
  setReceipt({ ...receipt, providerContextHash: "changed" });
  const replay = () => f.service.create(f.sourceId, f.input, desktop);
  await assert.rejects(replay(), { code: "FORK_NOT_READY" });
  setReceipt(receipt);
  const setResource = value => db.run("UPDATE project_session_startup_bindings SET provider_resource_id=? WHERE provider_binding_id=?",
    [value, receipt.providerBindingId]);
  setResource("native:other");
  await assert.rejects(replay(), { code: "FORK_NOT_READY" });
  await assert.rejects(f.service.assertCanDispatch(result.session.id), { code: "FORK_NOT_READY" });
  setResource("native:fork");
  assert.equal((await replay()).session.id, result.session.id);
  assert.equal(f.calls.forks, 1);
  assert.equal(f.calls.prompts, 0);
  assert.equal(f.seed.getItems(result.session.id).length, 2);
});

test("a reserved id without a successful Provider startup never admits timeline finalization", async t => {
  const f = await fixture(t, { rejectProvider: true });
  await assert.rejects(f.service.create(f.sourceId, f.input, desktop), { code: "START_SESSION_CREATION_FAILED" });
  const op = await f.service.operation(f.input.requestId);
  assert.ok(op.target_session_id);
  assert.equal(op.state, "failed");
  assert.equal(f.seed.getWorkerSession(op.target_session_id).creation_state, "failed");
  assert.deepEqual(f.seed.getItems(op.target_session_id), []);
  await assert.rejects(f.service.assertCanDispatch(op.target_session_id), { code: "FORK_NOT_READY" });
  await assert.rejects(f.service.create(f.sourceId, f.input, desktop), { code: op.error_code });
  assert.equal(f.calls.forks, 1);
  assert.equal(f.calls.prompts, 0);
});

test("ordinary workers can start only themselves or real direct children, with no fork privilege", async t => {
  const f = await fixture(t);
  const command = { workerSessionId: f.worker.id, providerId, assigneeAgentId: f.role.agentId,
    idempotencyKey: "start", sourceSessionId: f.worker.id, dispatchInitialTurn: false };
  const reserve = parentWorkerSessionId => f.seed.createWorkerSession({ projectId: f.project.id,
    mainAgentId: f.role.agentId, title: parentWorkerSessionId ? "Child" : "Other", parentWorkerSessionId });
  const child = reserve(f.worker.id);
  const other = reserve(null);
  assert.equal((await f.startup.authorize(command)).workerSessionId, f.worker.id);
  assert.equal((await f.startup.authorize({ ...command, workerSessionId: child.id })).workerSessionId, child.id);
  for (const idempotencyKey of ["ordinary", "fork:fake-request"]) {
    await assert.rejects(f.startup.start({ ...command, workerSessionId: other.id, idempotencyKey }),
      { code: "TASK_OUTSIDE_PROJECT" });
  }
  const reference = await f.service.sessionService.referenceFor(f.sourceId);
  const { operation } = await f.store.claimSessionFork({ input: f.input, reference,
    fingerprint: "fixture", actorId: paired.actorId });
  const forkCommand = { ...command, workerSessionId: operation.target_session_id,
    idempotencyKey: `fork:${f.input.requestId}`, sourceSessionId: paired.actorId };
  for (const patch of [{ sourceSessionId: desktop.actorId }, { sourceSessionId: f.worker.id },
    { dispatchInitialTurn: true }, { idempotencyKey: "other" }, { providerId: "other" }]) {
    await assert.rejects(f.startup.start({ ...forkCommand, ...patch }), error =>
      ["FORK_START_FORBIDDEN", "TASK_OUTSIDE_PROJECT"].includes(error.code));
  }
  f.seed.db.run("UPDATE provider_thread_bindings SET permission_snapshot_json='{}' WHERE binding_id=?", [f.route.activeBinding.bindingId]);
  await assert.rejects(f.startup.start(forkCommand), { code: "FORK_SOURCE_CHANGED" });
  f.seed.db.run("UPDATE provider_thread_bindings SET permission_snapshot_json=? WHERE binding_id=?",
    [JSON.stringify(f.route.activeBinding.permissionSnapshot), f.route.activeBinding.bindingId]);
  f.seed.db.run("UPDATE logical_sessions SET role_id=NULL WHERE logical_session_id=?", [f.worker.id]);
  await assert.rejects(f.startup.start(forkCommand), error => ["FORK_SOURCE_CHANGED", "FORK_ROLE_UNAVAILABLE"].includes(error.code));
  assert.equal(f.seed.selectOne("SELECT count(*) AS n FROM project_session_startup_operations").n, 0);
  assert.equal(f.calls.forks, 0);
});

test("cross-project targets, stale sources and workspace substitution fail before Provider creation", async t => {
  const f = await fixture(t);
  const otherProject = f.seed.createProject({ id: "work:other", name: "Other", contributorAgentIds: [f.role.agentId] });
  const other = f.seed.createWorkerSession({ projectId: otherProject.id, mainAgentId: f.role.agentId, title: "Elsewhere" });
  const command = { workerSessionId: other.id, providerId, assigneeAgentId: f.role.agentId,
    idempotencyKey: "cross-project", sourceSessionId: f.worker.id, dispatchInitialTurn: false };
  await assert.rejects(f.startup.start(command), { code: "TASK_OUTSIDE_PROJECT" });
  const reference = await f.service.sessionService.referenceFor(f.sourceId);
  const { operation } = await f.store.claimSessionFork({ input: f.input, reference,
    fingerprint: "fixture", actorId: desktop.actorId });
  const forkCommand = { ...command, workerSessionId: operation.target_session_id,
    idempotencyKey: `fork:${f.input.requestId}`, sourceSessionId: desktop.actorId };
  await assert.rejects(f.store.command("claimPreparedProjectSessionLaunch", [{ ...forkCommand,
    workspace: { worktreeId: f.route.activeWorkspaceId, path: f.cwd } }]), { code: "FORK_START_FORBIDDEN" });
  assert.equal(f.seed.getGitWorktree(f.route.activeWorkspaceId).createdByStartupOperationId ?? null, null);
  f.seed.db.run("UPDATE logical_sessions SET routing_version=routing_version+1 WHERE logical_session_id=?", [f.worker.id]);
  await assert.rejects(f.startup.start(forkCommand), { code: "FORK_SOURCE_CHANGED" });
  assert.equal(f.seed.selectOne("SELECT count(*) AS n FROM project_session_startup_operations").n, 0);
  assert.equal(f.calls.forks, 0);
});
