import assert from "node:assert/strict";
import test from "node:test";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { join } from "node:path";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { addWorker, installV48 } from "./helpers/sessionIdentityFixture.mjs";
import { projectWorkspaceTestStore } from "./helpers/projectWorkspaceTestStore.mjs";
import { createGitWorkspaceSnapshot, inspectGitWorkspace } from "../src/utils/gitWorktreeInventory.mjs";
import { assertDirectory } from "../src/utils/localPathAccess.mjs";
import { cleanupArtifactCommitHook } from "../src/runtime/artifactCommitHook.mjs";
import { GitWorkspaceManager } from "../src/runtime/gitWorkspaceManager.mjs";
import { createForkWorktree } from "../src/runtime/forkWorktree.mjs";
import { AgentProviderRegistry } from "../src/agent-provider/agentProviderRegistry.mjs";
import { CallbackAgentProvider } from "../src/agent-provider/callbackAgentProvider.mjs";
import { AGENT_PROVIDER_CAPABILITIES as C } from "../src/agent-provider/contracts.mjs";
import { resolveActiveSessionReference, resolveHistoricalSessionReference } from "../src/agent-provider/sessionBindingRepository.mjs";
import { persistedProviderWorkspaceProof } from "../src/agent-provider/providerWorkspaceBindingService.mjs";
import { AsyncCollaborationCore } from "../src/application/asyncCoordinationServices.mjs";
import { ProjectApplicationService } from "../src/application/projectApplicationService.mjs";
import { createRepositoryActionHandlers } from "../src/application/repositoryActionHandlers.mjs";
import { RepositoryApplicationService } from "../src/application/repositoryApplicationService.mjs";
import { createWorkspaceTransitionContextReader } from "../src/application/workspaceTransitionContextReader.mjs";
import { ProjectCodeSearchApplicationService } from "../src/project-code/projectCodeApplicationService.mjs";
import { ProjectCodeSearchService } from "../src/project-code/projectCodeSearchService.mjs";
import { RepositorySourceSnapshotBuilder } from "../src/project-code/projectCodeSnapshot.mjs";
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

async function fixture(t, { rejectProvider = false, childSource = false, duringFork } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "corptie-worker-fork-")));
  const main = join(root, "main"), cwd = join(root, "source");
  const seed = new CorptieStore({ dbPath: join(root, "db.sqlite"), configPath: join(root, "config.json"),
    dataRoot: root, manageProcessEnvironment: false });
  const warmups = [];
  t.after(async () => {
    await Promise.allSettled(warmups);
    await seed.close();
    await rm(root, { recursive: true, force: true });
  });
  await seed.initialize({ resolveDataPath: false, performMigrations: false, initializeRuntimeIndexes: false });
  // Only an upgraded projection can have a public identifier different from its logical owner.
  const sourceId = "session:original-projection";
  installV48(seed.db);
  seed.db.run(`UPDATE projects SET id='work:fork',name='One' WHERE id='p';
    INSERT INTO project_contributors(project_id,agent_id,is_primary,created_at) VALUES('work:fork','agent:1',1,'now')`);
  if (childSource) {
    seed.db.run(`INSERT INTO tasks(id,project_id,main_agent_id,created_at,updated_at)
      VALUES('task:parent','work:fork','agent:1','then','now')`);
    addWorker(seed.db, "task:parent", "session:parent", "session:parent", "Parent", "work:fork");
  }
  seed.db.run(`INSERT INTO tasks(id,project_id,main_agent_id,parent_task_id,created_at,updated_at)
    VALUES('task:retired','work:fork','agent:1',?,'then','now')`, [childSource ? "task:parent" : null]);
  addWorker(seed.db, "task:retired", sourceId, "session:source", "Source", "work:fork");
  if (childSource) {
    seed.db.run("UPDATE logical_sessions SET parent_logical_session_id='session:parent' WHERE logical_session_id='session:source'");
  }
  seed.db.run("UPDATE sessions SET provider=?,status='completed',cwd=? WHERE id=?", [providerId, cwd, sourceId]);
  seed.migrate();
  const git = (...args) => execFile("git", ["-C", main, ...args]);
  await execFile("git", ["init", "-b", "main", main]);
  await writeFile(join(main, "tracked.txt"), "base\n");
  await git("add", "tracked.txt");
  await git("-c", "user.name=Test", "-c", "user.email=test@corptie.local", "commit", "-m", "init");
  await git("worktree", "add", "-b", "source", cwd, "HEAD");
  await writeFile(join(cwd, "tracked.txt"), "staged\n");
  await execFile("git", ["-C", cwd, "add", "tracked.txt"]);
  await writeFile(join(cwd, "tracked.txt"), "unstaged\n");
  await writeFile(join(cwd, "untracked.txt"), "source content");
  const snapshot = await createGitWorkspaceSnapshot(cwd);
  seed.upsertGitWorkspaceSnapshot(snapshot);
  const repositoryId = snapshot.repository.id;
  const tree = snapshot.worktrees.find(row => row.branchName === "source");
  seed.db.run("UPDATE projects SET workspace_id=? WHERE id='work:fork'", [seed.getGitRepository(repositoryId).workspaceId]);
  const role = seed.getAgent("agent:1"), project = seed.getProject("work:fork");
  const worker = seed.getWorkerSession("session:source");
  assert.equal(worker.legacy_session_id, sourceId);
  assert.equal(seed.getWorkerSession(sourceId) ?? null, null);
  assert.equal(seed.getWorkerSession("task:retired") ?? null, null);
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
  const calls = { forks: 0, worktrees: 0, prompts: 0, prewarms: 0, events: [] };
  const emitEvent = type => calls.events.push(type);
  const prompt = () => { calls.prompts++; assert.fail("A fork never dispatches a Turn"); };
  const provider = new CallbackAgentProvider({ id: providerId, transport: "test", displayName: "Test",
    capabilities: [C.SESSION_FORK, C.SESSION_CREATE, C.SESSION_RESUME, C.CONVERSATION_SEND, C.WORKSPACE_BIND],
    metadata: { toolSchemaCapabilities: { restrictedGateway: true } } }, {
    createSession: () => assert.fail("Worker history must go through session.fork"),
    resumeSession: () => assert.fail("No extra resume is required"), send: prompt,
    inspectWorkspaceBinding: () => null, bindWorkspace: input => persistedProviderWorkspaceProof(seed, input),
    async forkSession(input, context) {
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
      await duringFork?.({ store, op });
      if (rejectProvider) throw Object.assign(new Error("Provider refused"), { code: "PROVIDER_REFUSED" });
      return { id: "native:fork", title: input.title, status: "idle", sessionKind: "worker",
        external: { provider: providerId, threadId: "native:fork", cwd: input.cwd, sandbox: input.sandbox, approvalPolicy: input.approvalPolicy } };
    }
  });
  const agentProviderRegistry = new AgentProviderRegistry([provider]);
  const chatResourceService = new ChatResourceService({ store, environmentRoot: root });
  const sessionApplicationService = createSessionApplicationComposition({
    store, collaborationCore, agentProviderRegistry, chatResourceService, emitEvent,
    sessionBindingRepository: {
      resolve: id => resolveActiveSessionReference(store, agentProviderRegistry, id),
      resolveBinding: (id, binding) => resolveHistoricalSessionReference(store, id, binding)
    },
    ...createProviderSessionRouteBootstrap({ store, inspectGitWorkspace })
  });
  const resolveSessionProviderId = id => agentProviderRegistry.resolveId(id);
  const { createProviderProjectSession } = createEntitySessionLaunchers({
    store, projectService, collaborationCore, agentProviderRegistry, resolveSessionProviderId,
    createSessionThroughApplication: (...args) => createSessionThroughApplication(...args)
  });
  const gitWorkspaces = new GitWorkspaceManager({ store });
  const actions = createRepositoryActionHandlers({ store, gitWorkspaces });
  const repositoryApplicationService = new RepositoryApplicationService({
    resolveRepository: actions.resolveRepositoryContext,
    inspectWorkspaces: (repo, options) => gitWorkspaces.repositoryStatusForPath(repo.mainPath, repo.id, options),
    inspectWorkspacePushStatus: assert.fail, inspectDevelopmentService: assert.fail,
    performDevelopmentServiceAction: actions.performRepositoryDevelopmentServiceAction,
    performWorkspaceAction: actions.performRepositoryWorkspaceAction
  });
  const snapshotBuilder = new RepositorySourceSnapshotBuilder();
  const code = new ProjectCodeSearchApplicationService({
    store, snapshotBuilder, searchService: new ProjectCodeSearchService({ snapshotBuilder })
  });
  const { requiredWorkspaceInstructionSources, knownGlobalInstructionSources } = createWorkspaceTransitionContextReader({
    store, bundledAgentMemoryPath: join(root, "AGENTS.md"), corptieCodexRuntimePaths: { codexHome: join(root, "codex") },
    corptieClaudeRuntimePaths: { claudeMemoryPath: join(root, "CLAUDE.md") }
  });
  const { projectSessionStartApplicationService: startup, projectSessionStartupCoordinator: coordinator } =
    createProjectSessionStartupComposition({
      store, readDataRoot: () => root, projectService, agentProviderRegistry, sessionApplicationService,
      forkContextForWorkerSession: id => service.contextForWorkerSession(id),
      prepareConversationForkWorkspace: (...args) => prepareConversationForkWorkspace(...args),
      ensureWorkerSessionWorkspace: () => assert.fail("Fork cannot use the ordinary worker checkout"),
      createProviderProjectSession, requiredWorkspaceInstructionSources, knownGlobalInstructionSources,
      admitReliableSessionMessage: prompt, gitWorkspaces, repositoryApplicationService,
      projectCodeApplicationService: { prewarm: input => {
        calls.prewarms++;
        const job = code.prewarm(input);
        warmups.push(job);
        return job;
      } },
      resolveSessionProviderId, emitEvent
    });
  const { sessionForkService: service, prepareConversationForkWorkspace } = createSessionForkOperations({
    store, layout: { worktreesDirectory: join(root, "forks") }, agentProviderRegistry, sessionApplicationService,
    projectSessionStartApplicationService: startup, chatResourceService, collaborationCore, emitEvent,
    createForkWorktree: input => { calls.worktrees++; return createForkWorktree(input); }, cleanupArtifactCommitHook,
    createSessionThroughApplication: (...args) => createSessionThroughApplication(...args)
  });
  const { createSessionThroughApplication } = createSessionCreationOperation({
    store, sessionApplicationService, sessionForkService: service, sessionTitleReservations: createSessionTitleReservations({ store }),
    desiredToolDomainIds, assertDirectory,
    emitEvent, sendUnifiedSessionMessage: prompt
  });
  const input = { requestId: "request-worker-123", title: "Branch", itemId: "answer",
    sourceBindingId: route.activeBinding.bindingId };
  return { root, seed, store, service, startup, coordinator, input, project, worker, role, route, cwd, sourceId, calls };
}

async function pairedFork(t, f) {
  const authority = new ClientDeviceAuthority(join(f.root, "auth"));
  await authority.initialize();
  const invite = authority.invite();
  const claim = authority.claim({ ...invite, name: "iPhone" });
  authority.approve(invite.pairingId, true);
  const credentials = await authority.exchange(claim);
  const actor = { actorId: pairedDeviceActor(credentials).id };
  const sessionAPI = new ClientSessionAPI({ store: f.store, messageStore: f.store, fork: f.service,
    readSession: (id, options) => f.store.getSessionReferenceData(id, options) });
  const gateway = new ClientDeviceGateway(authority, { sessionAPI });
  const server = createServer((req, res) => gateway.handle(req, res));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const endpoint = `http://127.0.0.1:${server.address().port}/client/v1/sessions/${encodeURIComponent(f.worker.id)}/fork`;
  const headers = { authorization: `Bearer ${credentials.accessToken}`, "content-type": "application/json" };
  const create = input => fetch(endpoint, { headers, method: "POST", body: JSON.stringify(input) });
  return { create, authority, credentials, actor, endpoint, headers };
}

test("authenticated worker fork uses one reservation, real startup authorization and a separate Git Worktree", async t => {
  const f = await fixture(t, { childSource: true });
  assert.equal(f.worker.parent_logical_session_id, "session:parent");
  const { create, authority, credentials, actor, endpoint, headers } = await pairedFork(t, f);
  const preview = await (await fetch(endpoint + "?itemId=answer", { headers })).json();
  assert.equal(preview.sourceSessionId, f.sourceId);
  assert.equal(preview.sourceBindingId, f.input.sourceBindingId);
  assert.equal(preview.projectName, "One");
  assert.equal("priority" in preview, false);
  for (const patch of [{ actorId: DESKTOP_TASK_CREATOR }, { taskId: "task:retired" },
    { sourceSessionId: f.worker.id }, { parentWorkerSessionId: f.worker.id }, { workerSessionId: f.worker.id }]) {
    assert.equal((await create({ ...f.input, ...patch })).status, 400);
  }
  for (const actorId of [f.worker.id, f.sourceId, f.role.agentId, "task:retired"]) {
    await assert.rejects(f.service.create(f.sourceId, f.input, { actorId }), { code: "FORK_USER_REQUIRED" });
  }
  assert.equal(f.calls.forks, 0);
  assert.equal(await f.service.operation(f.input.requestId) ?? null, null);
  const responses = await Promise.all([create(f.input), create(f.input)]);
  const receipts = await Promise.all(responses.map(async response => {
    const value = await response.json();
    assert.equal(response.status, 201, JSON.stringify(value));
    return value;
  }));
  const op = await f.service.operation(f.input.requestId);
  assert.equal(op.state, "ready");
  assert.equal(f.seed.getProjectForSessionCreation(f.project.id).lastRoleId, null);
  const a = JSON.parse(op.result_json);
  const replay = await create(f.input);
  assert.equal(replay.status, 201);
  for (const receipt of [...receipts, await replay.json()]) assert.deepEqual(receipt, { sessionID: a.session.id });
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
  assert.equal("priority" in target, false);
  assert.equal(target.creation_state, "ready");
  const binding = await f.startup.getSessionBinding(target.id);
  assert.ok(f.coordinator.verifyReceipt(binding.receipt));
  assert.equal(binding.receipt.workerSessionId, target.id);
  assert.equal(binding.receipt.logicalSessionId, target.id);
  assert.notEqual(binding.receipt.worktreeId, f.route.activeWorkspaceId);
  const journal = f.seed.selectOne("SELECT * FROM project_session_startup_operations WHERE worker_session_id=?", [target.id]);
  assert.equal(journal.worker_session_id, target.id);
  assert.equal(Object.hasOwn(journal, "task_id"), false);
  assert.equal(Object.hasOwn(binding.receipt, "taskId"), false);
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
  assert.equal(f.seed.getWorkerSession(f.worker.id).parent_logical_session_id, "session:parent");
  assert.deepEqual(f.seed.selectAll("SELECT text,turn_id FROM session_items WHERE session_id=? ORDER BY rowid", [target.id]),
    [{ text: "user", turn_id: "first" }, { text: "answer", turn_id: "first" }]);
  assert.deepEqual(f.seed.selectAll("SELECT turn_id,execution_status FROM session_turns WHERE session_id=?", [target.id]),
    [{ turn_id: "first", execution_status: "completed" }]);
  assert.equal(f.seed.selectOne("SELECT count(*) AS n FROM agent_operations WHERE session_id=?", [target.id]).n, 0);
  assert.equal(f.seed.getItems(f.sourceId).length, 3);
  for (const directory of [binding.receipt.canonicalWorktreePath, f.cwd]) {
    assert.equal((await execFile("git", ["-C", directory, "show", ":tracked.txt"])).stdout, "staged\n");
    assert.equal(await readFile(join(directory, "tracked.txt"), "utf8"), "unstaged\n");
  }
  const path = join(binding.receipt.canonicalWorktreePath, "untracked.txt");
  assert.equal(await readFile(path, "utf8"), "source content");
  await writeFile(path, "fork only");
  assert.equal(await readFile(join(f.cwd, "untracked.txt"), "utf8"), "source content");
  await authority.revoke(credentials.deviceId);
  assert.equal((await create(f.input)).status, 401);
  await assert.rejects(f.service.create(f.sourceId, f.input, actor), { code: "FORK_USER_REQUIRED" });
  await assert.rejects(f.service.create(f.sourceId, f.input, desktop), { code: "FORK_IDEMPOTENCY_CONFLICT" });
  assert.equal(f.calls.forks, 1);
  assert.equal(f.calls.worktrees, 1);
  assert.equal(f.calls.prompts, 0);
  assert.ok(f.calls.events.includes("WorkerSessionChanged"));
  assert.equal(f.calls.events.filter(type => type === "SessionForked").length, 1);
});

test("an authenticated owner cannot fork a delegated Session or reuse a stale reservation", async t => {
  const f = await fixture(t);
  f.seed.db.run(`INSERT INTO coordination_shadow_sessions
    (main_session_id,parent_worker_session_id,state,scope_json,created_at,updated_at)
    VALUES (?,?,'pending','{}','then','now')`, [f.worker.id, f.worker.id]);
  const create = (id, patch = {}) => f.store.commitCreatedSessionReservation({
    session: { id, title: "Summary", status: "idle", external: { provider: providerId, threadId: "native:summary", cwd: f.cwd } },
    routeInput: { logicalSessionId: id, legacySessionId: id, sessionKind: "worker", projectId: f.project.id, title: "Summary",
      providerId, providerThreadId: "native:summary", providerSessionId: "native:summary", boundCwd: f.cwd }
  }, { source: "coordination-shadow", actorId: f.role.agentId, workerSessionId: f.worker.id, projectId: f.project.id,
    shadowOwnerSessionId: f.worker.id, expectedOwnerBindingId: f.route.activeBinding.bindingId, ...patch });
  await assert.rejects(create("session:stale", { expectedRequirementRevision: 99 }), { code: "SHADOW_RESERVATION_CHANGED" });
  assert.equal(f.seed.getLogicalSession("session:stale") ?? null, null);
  assert.equal(f.seed.getSession("session:stale") ?? null, null);
  await assert.rejects(create("session:foreign", { actorId: "agent:2" }), { code: "COORDINATION_RESERVATION_INVALID" });
  const { shadowSession } = await create("session:summary");
  assert.equal(shadowSession.workerSessionId, f.worker.id);
  assert.equal(shadowSession.sessionPurpose, "coordinationShadow");
  assert.equal(f.seed.getWorkerSession(shadowSession.logicalSessionId) ?? null, null);
  assert.equal(f.seed.getWorkerSession(f.worker.id).legacy_session_id, f.sourceId);
  await assert.rejects(create("session:second"), { code: "COORDINATION_RESERVATION_INVALID" });
  await assert.rejects(f.service.preview(shadowSession.id, "answer", desktop), { code: "FORK_KIND_UNSUPPORTED" });
  assert.equal(f.calls.forks, 0);
});

async function unpublishedFork(f, copied = 0) {
  const op = await f.service.operation(f.input.requestId);
  const id = op.target_session_id;
  assert.equal(op.state, "finalizing");
  assert.equal(op.result_json, null);
  assert.equal(f.seed.getWorkerSession(id).creation_state, "pending");
  assert.deepEqual(f.seed.listSessionPage({ sessionId: id, includeCoordinationShadows: true }).items, []);
  assert.equal(f.seed.getItems(id).length, copied);
  assert.equal(f.seed.selectOne("SELECT count(*) AS n FROM session_events WHERE event_id=?", [`fork:${id}`]).n, 0);
  await assert.rejects(f.service.assertCanDispatch(id), { code: "FORK_NOT_READY" });
  assert.equal(f.calls.events.some(type => ["SessionStarted", "WorkerSessionChanged", "SessionForked"].includes(type)), false);
  assert.equal(f.calls.prewarms, 0);
  assert.equal(f.calls.prompts, 0);
  return id;
}

async function privateStartupReceipt(f, id) {
  const row = f.seed.selectOne(`SELECT r.receipt_json FROM project_session_startup_receipts r
    JOIN project_session_startup_operations o USING(startup_operation_id)
    WHERE o.worker_session_id=? AND o.state='ready'`, [id]);
  const receipt = JSON.parse(row.receipt_json);
  assert.ok(f.coordinator.verifyReceipt(receipt));
  const { startupOperationId } = receipt;
  const blocked = { code: "FORK_NOT_READY" };
  await assert.rejects(f.startup.getSessionBinding(id), blocked);
  await assert.rejects(f.startup.getReceipt({ workerSessionId: id, startupOperationId }), blocked);
  await assert.rejects(f.startup.workerSessionStartup({ workerSessionId: id, sourceSessionId: desktop.actorId }), blocked);
  await assert.rejects(f.coordinator.recover(startupOperationId), blocked);
  return receipt;
}

test("revoking the paired device while the Provider forks stops history and publication", async t => {
  const f = await fixture(t, { duringFork: async ({ op }) => {
    const row = f.seed.selectOne("SELECT startup_operation_id FROM project_session_startup_operations WHERE worker_session_id=?",
      [op.target_session_id]);
    assert.equal(await f.coordinator.recoverInterruptedStarts(), 0);
    await assert.rejects(f.coordinator.recover(row.startup_operation_id), { code: "FORK_START_FORBIDDEN" });
    await client.authority.revoke(client.credentials.deviceId);
  } });
  const client = await pairedFork(t, f);
  assert.equal((await client.create(f.input)).status, 401);
  const id = await unpublishedFork(f);
  await privateStartupReceipt(f, id);
  assert.equal((await client.create(f.input)).status, 401);
  await assert.rejects(f.service.create(f.sourceId, f.input, client.actor), { code: "FORK_USER_REQUIRED" });
  await assert.rejects(f.service.create(f.sourceId, f.input, desktop), { code: "FORK_IDEMPOTENCY_CONFLICT" });
  assert.equal(f.calls.forks, 1);
  assert.equal(f.calls.worktrees, 1);
});

test("a lost startup reply resumes only the authenticated fork and keeps the original thread and Worktree", async t => {
  const f = await fixture(t);
  const client = await pairedFork(t, f);
  const start = f.service.startProjectSession;
  let command;
  f.service.startProjectSession = async (...args) => {
    command = args[0];
    const started = await start(...args);
    assert.equal(started.status, "ready");
    throw Object.assign(new Error("lost startup reply"), { code: "ECONNRESET", statusCode: 503 });
  };
  assert.equal((await client.create(f.input)).status, 503);
  const id = await unpublishedFork(f);
  const receipt = await privateStartupReceipt(f, id);
  const route = f.seed.getLogicalSession(id);
  assert.equal(route.activeWorkspaceId, receipt.worktreeId);
  assert.equal(route.activeBinding.providerSessionId, "native:fork");
  await assert.rejects(f.startup.start(command), { code: "FORK_START_FORBIDDEN" });
  await assert.rejects(f.coordinator.start(command), { code: "FORK_START_FORBIDDEN" });
  await assert.rejects(f.store.beginSessionForkFinalization(f.input.requestId, id, desktop.actorId), { code: "FORK_USER_REQUIRED" });
  const source = await f.service.source(f.sourceId, f.input.itemId);
  await assert.rejects(f.store.commitSessionFork(f.input.requestId, source, id, desktop.actorId), { code: "FORK_USER_REQUIRED" });
  await assert.rejects(f.store.commitSessionFork(f.input.requestId, source, id, client.actor.actorId), { code: "FORK_NOT_READY" });
  await unpublishedFork(f);
  const response = await client.create(f.input);
  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), { sessionID: id });
  assert.equal((await f.startup.getSessionBinding(id)).receipt.receiptHash, receipt.receiptHash);
  assert.equal(f.seed.getLogicalSession(id).activeBinding.bindingId, route.activeBinding.bindingId);
  assert.equal(f.seed.getLogicalSession(id).activeWorkspaceId, route.activeWorkspaceId);
  assert.equal(f.seed.getItems(id).length, 2);
  assert.equal(f.calls.prewarms, 1);
  assert.equal(f.calls.events.filter(type => type === "SessionForked").length, 1);
  assert.equal(f.calls.forks, 1);
  assert.equal(f.calls.worktrees, 1);
  assert.equal(f.calls.prompts, 0);
});

test("device revocation queued after copying the last page wins over publication", async t => {
  const f = await fixture(t);
  const client = await pairedFork(t, f);
  const copy = f.service.copyTimeline.bind(f.service);
  let revoked;
  f.service.copyTimeline = async (...args) => {
    await copy(...args);
    // Deliberately do not wait for the authority file write before returning.
    revoked = client.authority.revoke(client.credentials.deviceId);
  };
  assert.equal((await client.create(f.input)).status, 401);
  await revoked;
  const id = await unpublishedFork(f, 2);
  await privateStartupReceipt(f, id);
  assert.equal(f.seed.selectOne("SELECT count(*) AS n FROM session_turns WHERE session_id=?", [id]).n, 0);
  assert.equal((await client.create(f.input)).status, 401);
  assert.equal(f.calls.forks, 1);
  assert.equal(f.calls.worktrees, 1);
});

for (const [change, code, sql] of [
  ["target rebound to the same native thread", "FORK_TARGET_CHANGED", `
    UPDATE provider_thread_bindings SET binding_id='binding:replacement'
      WHERE logical_session_id=NEW.target_session_id AND state='active';`],
  ["target rerouted under the same binding", "FORK_TARGET_CHANGED", `
    UPDATE provider_thread_bindings SET routing_version=routing_version+1
      WHERE logical_session_id=NEW.target_session_id AND state='active';
    UPDATE logical_sessions SET routing_version=routing_version+1 WHERE logical_session_id=NEW.target_session_id;`],
  ["source rebind", "FORK_SOURCE_CHANGED", `
    UPDATE provider_thread_bindings SET state='superseded' WHERE binding_id=NEW.source_binding_id;
    INSERT INTO provider_thread_bindings(provider_thread_id,binding_id,provider_id,provider_session_id,
      logical_session_id,worktree_id,bound_cwd,instruction_sources_json,permission_snapshot_json,
      provider_metadata_json,routing_version,state,created_at,updated_at)
      SELECT 'native:replacement','binding:replacement',provider_id,'native:replacement',
        logical_session_id,worktree_id,bound_cwd,instruction_sources_json,permission_snapshot_json,
        provider_metadata_json,routing_version+1,'active',created_at,updated_at
      FROM provider_thread_bindings WHERE binding_id=NEW.source_binding_id;
    UPDATE logical_sessions SET active_thread_id='native:replacement',routing_version=routing_version+1
      WHERE legacy_session_id=NEW.source_session_id;`],
  ["archived project", "FORK_PROJECT_FORBIDDEN",
    "UPDATE projects SET status='archived' WHERE id='work:fork';"]
]) {
  test(`${change} at the start of history copy leaves the fork unpublished`, async t => {
    const f = await fixture(t);
    f.seed.db.run(`CREATE TRIGGER change_fork_source AFTER UPDATE OF state ON session_fork_operations
      WHEN OLD.state='creating' AND NEW.state='finalizing' BEGIN ${sql} END`);
    await assert.rejects(f.service.create(f.sourceId, f.input, desktop), { code });
    await unpublishedFork(f);
    assert.equal(f.calls.forks, 1);
    assert.equal(f.calls.worktrees, 1);
  });
}

test("permission loss after the last history page prevents the ready commit", async t => {
  const f = await fixture(t);
  f.seed.db.run(`CREATE TRIGGER withdraw_before_publication AFTER INSERT ON session_items
    WHEN NEW.id LIKE 'fork:%:answer' BEGIN
      UPDATE projects SET status='archived' WHERE id='work:fork';
    END`);
  await assert.rejects(f.service.create(f.sourceId, f.input, desktop), { code: "FORK_PROJECT_FORBIDDEN" });
  const id = await unpublishedFork(f, 2);
  assert.equal(f.seed.selectOne("SELECT count(*) AS n FROM session_turns WHERE session_id=?", [id]).n, 0);
  await assert.rejects(f.service.create(f.sourceId, f.input, desktop), { code: "FORK_PROJECT_FORBIDDEN" });
  assert.equal(f.calls.forks, 1);
  assert.equal(f.calls.worktrees, 1);
});

test("fork recovery verifies persisted receipt contents and the live Provider binding before resuming", async t => {
  const f = await fixture(t);
  const db = f.seed.db;
  db.run(`CREATE TRIGGER interrupt_fork_commit BEFORE UPDATE OF state ON session_fork_operations
    WHEN NEW.state='ready' BEGIN SELECT RAISE(ABORT, 'interrupted fork commit'); END`);
  const replay = () => f.service.create(f.sourceId, f.input, desktop);
  await assert.rejects(replay(), /interrupted fork commit/);
  db.run("DROP TRIGGER interrupt_fork_commit");
  const id = await unpublishedFork(f, 2);
  const receipt = await privateStartupReceipt(f, id);
  const setReceipt = value => db.run("UPDATE project_session_startup_receipts SET receipt_json=? WHERE startup_operation_id=?",
    [JSON.stringify(value), receipt.startupOperationId]);
  setReceipt({ ...receipt, providerContextHash: "changed" });
  await assert.rejects(replay(), { code: "FORK_NOT_READY" });
  setReceipt(receipt);
  const setResource = value => db.run("UPDATE project_session_startup_bindings SET provider_resource_id=? WHERE provider_binding_id=?",
    [value, receipt.providerBindingId]);
  setResource("native:other");
  await assert.rejects(replay(), { code: "FORK_NOT_READY" });
  await unpublishedFork(f, 2);
  setResource("native:fork");
  assert.equal((await replay()).session.id, id);
  assert.equal((await f.startup.getSessionBinding(id)).receipt.receiptHash, receipt.receiptHash);
  assert.equal(f.seed.listSessionPage({ sessionId: id }).items[0].id, id);
  assert.equal(f.seed.getWorkerSession(id).creation_state, "ready");
  assert.equal(f.seed.selectOne("SELECT count(*) AS n FROM project_session_startup_operations WHERE worker_session_id=?", [id]).n, 1);
  assert.equal(f.seed.selectOne("SELECT count(*) AS n FROM session_events WHERE event_id=?", [`fork:${id}`]).n, 1);
  assert.equal(f.calls.events.filter(type => type === "SessionForked").length, 1);
  assert.equal(f.calls.forks, 1);
  assert.equal(f.calls.worktrees, 1);
  assert.equal(f.calls.prompts, 0);
  assert.equal(f.seed.getItems(id).length, 2);
});

test("a reserved id without a successful Provider startup never admits timeline finalization", async t => {
  let premature;
  const f = await fixture(t, { rejectProvider: true, duringFork: async ({ store, op }) => {
    premature = await store.beginSessionForkFinalization(op.request_id, op.target_session_id, desktop.actorId)
      .then(() => "admitted", error => error.code);
  } });
  await assert.rejects(f.service.create(f.sourceId, f.input, desktop), { code: "START_SESSION_CREATION_FAILED" });
  assert.equal(premature, "FORK_TARGET_CHANGED");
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

test("same-Project TaskSessions can start existing peers without acquiring fork privileges", async t => {
  const f = await fixture(t);
  const command = { workerSessionId: f.worker.id, providerId, assigneeAgentId: f.role.agentId,
    idempotencyKey: "start", sourceSessionId: f.worker.id, dispatchInitialTurn: false };
  const reserve = parentWorkerSessionId => f.seed.createWorkerSession({ projectId: f.project.id,
    mainAgentId: f.role.agentId, title: parentWorkerSessionId ? "Child" : "Other", parentWorkerSessionId });
  const child = reserve(f.worker.id);
  const other = reserve(null);
  assert.equal((await f.startup.authorize(command)).workerSessionId, f.worker.id);
  assert.equal((await f.startup.authorize({ ...command, workerSessionId: child.id })).workerSessionId, child.id);
  assert.equal((await f.startup.authorize({ ...command, workerSessionId:other.id, idempotencyKey:"ordinary" })).workerSessionId, other.id);
  await assert.rejects(f.startup.authorize({ ...command, workerSessionId:other.id, idempotencyKey:"fork:fake-request" }),
    { code: "FORK_NOT_ACTIVE" });
  const reference = await f.service.sessionService.referenceFor(f.sourceId);
  const { operation } = await f.store.claimSessionFork({ input: f.input, reference,
    fingerprint: "fixture", actorId: paired.actorId });
  const forkCommand = { ...command, workerSessionId: operation.target_session_id,
    idempotencyKey: `fork:${f.input.requestId}`, sourceSessionId: paired.actorId };
  await assert.rejects(f.startup.start(forkCommand), { code: "FORK_START_FORBIDDEN" });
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
  const otherProject = f.seed.createProject({ id: "work:other", name: "Other" });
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

test("workspace file access resolves a real worker binding and never falls back to another checkout", async t => {
  const f = await fixture(t);
  const { authority, credentials, endpoint, headers } = await pairedFork(t, f);
  const post = input => fetch(endpoint.replace(/fork$/, "workspace-files"), {
    method: "POST", headers, body: JSON.stringify(input)
  });
  const list = { action: "list", path: "" };
  assert.equal((await post(list)).status, 403);
  await authority.setWorkspaceFiles({ deviceId: credentials.deviceId, enabled: true });
  const response = await post(list);
  assert.equal(response.status, 200);
  const page = await response.json();
  assert.ok(page.entries.some(entry => entry.name === "untracked.txt"));
  assert.ok(!JSON.stringify(page).includes(f.cwd));
  const input = { action: "read", binding: page.binding, path: "tracked.txt" };
  const file = await (await post(input)).json();
  assert.equal(Buffer.from(file.dataBase64, "base64").toString(), "unstaged\n");
  assert.equal((await post({ ...input, path: "../main/tracked.txt" })).status, 400);
  await authority.setWorkspaceFiles({ deviceId: credentials.deviceId, enabled: false });
  assert.equal((await post(input)).status, 403);
});
