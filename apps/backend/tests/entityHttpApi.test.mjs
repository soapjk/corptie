import { projectWorkspaceTestStore } from "./helpers/projectWorkspaceTestStore.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFile, mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { builtinRoleAvatarId } from "../src/domain/builtinRoleAvatar.mjs";
import { ProjectApplicationService, ProjectNotFoundError } from "../src/application/projectApplicationService.mjs";
import { ProjectDiscussionApplicationService } from "../src/application/projectDiscussionApplicationService.mjs";
import { AsyncHubService } from "../src/application/asyncHubService.mjs";
import { CollaborationRouter } from "../src/application/collaborationRouter.mjs";
import { AsyncMemoryExtractor } from "../src/application/asyncMemoryExtractor.mjs";
import { AsyncMemoryRecallService } from "../src/application/asyncMemoryRecallService.mjs";
import { AsyncMemoryLifecycleService } from "../src/application/asyncMemoryLifecycleService.mjs";
import { AssistantService } from "../src/application/assistantService.mjs";
import { handleEntityHttpRequest } from "../src/application/entityHttpApi.mjs";
import { migrateWorkerFixture } from "./helpers/sessionIdentityFixture.mjs";
import { TaskDeletionService } from "../src/application/taskDeletionService.mjs";
import { SkillRegistryService } from "../src/application/skillRegistryService.mjs";
import { ChildDeliveryApprovalService } from "../src/application/childDeliveryApprovalService.mjs";
import { ProjectBranchService } from "../src/application/projectBranchService.mjs";
import { ProjectInitializationService } from "../src/application/projectInitializationService.mjs";
import { createGitWorkspaceSnapshot } from "../src/utils/gitWorktreeInventory.mjs";

const execFileAsync = promisify(execFile);

function mockResponse() {
  const { promise: finished, resolve } = Promise.withResolvers();
  return {
    finished,
    statusCode: 0,
    headers: null,
    body: null,
    headersSent: false,
    writeHead(status, headers) {
      this.statusCode = status;
      this.headers = headers;
    },
    end(data) {
      this.body = data;
      this.headersSent = true;
      resolve();
    }
  };
}

function mockRequest(method, pathname, search = "", body = {}, headers = {}) {
  return {
    method,
    headers,
    url: `http://localhost${pathname}${search}`,
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify(body));
    }
  };
}

test("project detail never resolves a repository with the same identifier", async () => {
  const ids = [];
  async function get(path, projectExists) {
    const id = "repository:historical";
    const request = mockRequest("GET", path);
    const response = mockResponse();
    const result = new Promise(resolve => {
      response.end = data => resolve({ status: response.statusCode, body: JSON.parse(data) });
    });
    const handled = handleEntityHttpRequest({ request, response,
      url: new URL("/projects/repository%3Ahistorical", request.url),
      projectService: { getProject: async value => {
        assert.equal(value, id);
        if (projectExists) return { id };
        throw new ProjectNotFoundError(id);
      } },
      repositoryApplicationService: { readRepository: async value => {
        ids.push(value);
        return { repository: { id: value } };
      } }
    });
    assert.equal(handled, true);
    return result;
  }
  const path = "/projects/repository%3Ahistorical";
  assert.deepEqual(await get(path, true), { status: 200, body: { id: "repository:historical" } });
  assert.equal((await get(path, false)).status, 404);
  assert.deepEqual(ids, []);
});

function projectSessionStartRequest(task, assigneeAgentId, providerId, suffix, title = undefined) {
  const sourceSessionId = `session:http-source:${suffix}`;
  return {
    pathname: `/worker-sessions/${encodeURIComponent(task.id)}/start`,
    headers: { "x-corptie-logical-session-id": sourceSessionId },
    body: {
      workerSessionId: task.id,
      assigneeAgentId,

      providerId,
      ...(title ? { title } : {}),
      idempotencyKey: `start:${suffix}`,
      sourceSessionId
    }
  };
}

async function createServices() {
  const directory = await mkdtemp(join(tmpdir(), "corptie-http-"));
  const store = new CorptieStore({
    dataRoot: directory,
    dbPath: join(directory, "corptie.sqlite"),
    configPath: join(directory, "config.json")
  });
  await store.initialize();
  const entityEvents = [];
  const onEntityChanged = (type, payload) => entityEvents.push({ type, payload });
  const port = projectWorkspaceTestStore(store);
  const projectService = new ProjectApplicationService({ store: port, onEntityChanged });
  const childDeliveryApprovalService = new ChildDeliveryApprovalService({store:port});
  const hubService = new AsyncHubService({ store: port });
  return {
    store,
    directory,
    entityEvents,
    onEntityChanged,
    projectService,
    childDeliveryApprovalService,
    hubService,
    memoryRecallService: new AsyncMemoryRecallService({ store: port, hubService }),
    memoryLifecycleService: new AsyncMemoryLifecycleService({ store: port }),
    router: new CollaborationRouter({ store }),
    memoryExtractor: new AsyncMemoryExtractor({ store: port }),
    assistantService: new AssistantService({ store: port, projectService, onEntityChanged }),
    skillRegistryService: new SkillRegistryService({ store: projectWorkspaceTestStore(store), skillsDirs: {}, cacheRoot: join(directory, "skill-cache") })
  };
}

async function callApi({ method, pathname, search = "", body, headers, ...services }) {
  let requestBody = body;
  const requestHeaders = { ...(headers ?? {}) };
  if (method === "POST" && pathname === "/worker-sessions") {
    const mainAgentId = requestBody.mainAgentId ?? services.store.listAgents()[0]?.agentId
      ?? services.store.createAgent({ name: "TaskRole" }).agentId;
    const sourceSessionId = requestBody.sourceSessionId ?? `session:test-task-create:${randomUUID()}`;
    requestBody = {
      ...requestBody,
      mainAgentId,
      providerId: requestBody.providerId ?? "test-provider",
      sourceSessionId,
      idempotencyKey: requestBody.idempotencyKey ?? requestBody.id ?? `task-create:${randomUUID()}`
    };
    requestHeaders["x-corptie-logical-session-id"] = sourceSessionId;
  }
  if (method === "POST" && pathname === "/agents"
    && !Object.hasOwn(requestHeaders, "idempotency-key")) {
    requestHeaders["idempotency-key"] = randomUUID();
  }
  const request = mockRequest(method, pathname, search, requestBody, requestHeaders);
  if (services.desktop) request.socket = {remoteAddress:"127.0.0.1"};
  const response = mockResponse();
  const url = new URL(request.url);
  const startProjectSession = services.startProjectSession ?? (services.launchSession
    ? async (input) => {
        const task = services.store.getWorkerSession(input.workerSessionId);
        const agent = services.store.getAgent(input.assigneeAgentId);
        const session = await services.launchSession({
          task,
          agent,
          providerId: input.providerId,
          title: input.title,
          observePerformance: () => {}
        });
        const bound = services.store.bindSessionToWorkerSession(
          session.id, task.id, task.project_id
        );
        services.store.updateWorkerSession(task.id, {
          lifecycleState: "in_progress", mainAgentId: agent.agentId, executionStatus: "running"
        });
        return {
          status: "ready", idempotentReplay: false, session: bound,
          receipt: { status: "ready", logicalSessionId: bound.logicalSessionId ?? bound.id }
        };
      }
    : async (input) => {
        const task = services.store.getWorkerSession(input.workerSessionId);
        const agent = services.store.getAgent(input.assigneeAgentId);
        const sessionId = task.id;
        services.store.upsertSession({
          id: sessionId,
          title: task.title,
          agent: agent.name,
          agentId: agent.agentId,
          provider: input.providerId,
          status: "running",
          sessionKind: "worker",
          projectId: task.project_id,
          workerSessionId: task.id
        });
        const bound = services.store.bindSessionToWorkerSession(sessionId, task.id, task.project_id);
        services.store.updateWorkerSession(task.id, {
          lifecycleState: "in_progress",
          mainAgentId: agent.agentId,
          executionStatus: "running"
        });
        return { status: "ready", session: bound, receipt: { status: "ready" } };
      });
  const ensureProjectChatSession = services.ensureProjectChatSession ?? (async project => {
    const existing = services.store.getProjectChatSession(project.id);
    if (existing) return existing;
    const roles = services.store.listAgents();
    const agent = roles.length === 1 ? roles[0] : null;
    const sessionId = `project-chat:${project.id}`;
    services.store.createSession({ id: sessionId, title: `${project.name}_Chat`, agentId: agent?.agentId ?? null,
      sessionKind: "projectChat", projectId: project.id });
    return services.store.bindSessionToProject(sessionId, project.id);
  });
  const initializer = new ProjectInitializationService({
    store: services.projectService.store, projectService: services.projectService, resolveProviderId: () => "test-provider",
    discussionService: { open: async ({ projectId }) => {
      const session = await ensureProjectChatSession(await services.projectService.getProject(projectId));
      if (!services.store.getLogicalSessionByLegacySessionId(session.id)) {
        services.store.createLogicalSessionRoute({ logicalSessionId: `logical:${session.id}`, legacySessionId: session.id,
          providerThreadId: session.id, providerSessionId: session.id, providerId: "test-provider",
          boundCwd: services.store.resolveWorkspaceRoot((await services.projectService.getProject(projectId)).workspaceId), sessionName: session.title });
      }
      return { session };
    } },
    deleteSession: async id => { services.store.deleteLogicalSessionByLegacySessionId(id); services.store.deleteSession(id); }
  });
  const handled = handleEntityHttpRequest({
    request,
    response,
    ...services,
    url,
    projectService: services.projectService,
    projectGit: (...args) => new ProjectBranchService({initialization:initializer}).handle(...args),
    createProject: Object.hasOwn(services, "createProject") ? services.createProject : (input, options) => initializer.createForClient(input, options),
    hubService: services.hubService,
    router: services.router,
    memoryExtractor: services.memoryExtractor,
    memoryRecallService: services.memoryRecallService,
    memoryLifecycleService: services.memoryLifecycleService,
    assistantService: services.assistantService,
    skillRegistryService: services.skillRegistryService,
    backgroundAgentService: services.backgroundAgentService,
    createSession: services.createSession,
    launchSession: services.launchSession,
    startProjectSession,
    defaultSessionProviderId: "test-provider",
    getWorkerSessionStartup: services.getWorkerSessionStartup,
    getSessionStartupBinding: services.getSessionStartupBinding,
    launchAgentSession: services.launchAgentSession,
    projectDiscussionService: services.projectDiscussionService,
    ensureProjectChatSession,
    inspectWorkerSessionWorktree: services.inspectWorkerSessionWorktree,
    reclaimWorkerSessionWorktree: services.reclaimWorkerSessionWorktree,
    inspectWorkerSessionDeletion: services.inspectWorkerSessionDeletion,
    deleteWorkerSessionSafely: services.deleteWorkerSessionSafely,
    getWorkerSessionDeletionOperation: services.getWorkerSessionDeletionOperation,
    restartWorkerSession: services.restartWorkerSession,
    restoreWorkerSessionExecution: services.restoreWorkerSessionExecution,
    childDeliveryApprovalService: services.childDeliveryApprovalService,
    resolveAgentAvailability: services.resolveAgentAvailability,
    suggestAgentSessionTitle: services.suggestAgentSessionTitle,
    observeWorkerSessionPerformance: services.observeWorkerSessionPerformance,
    observeFormAssistPerformance: services.observeFormAssistPerformance,
    registerGitRepository: services.registerGitRepository,
    saveProjectAvatarFile: services.saveProjectAvatarFile,
    clearProjectAvatarFile: services.clearProjectAvatarFile,
    auditLog: services.auditLog,
    onEntityChanged: services.onEntityChanged
  });
  if (handled) await response.finished;
  return {
    handled,
    statusCode: response.statusCode,
    body: response.body ? JSON.parse(response.body) : null
  };
}

test("Task restart API resolves execution through the Task-facing command", async () => {
  const services = await createServices();
  try {
    let invocation = null;
    services.restartWorkerSession = async (workerSessionId, context) => {
      invocation = { workerSessionId, context };
      return { status: "completed", sessionId: "session:task-restart" };
    };

    const response = await callApi({
      method: "POST",
      pathname: "/worker-sessions/session%3Arestart/restart",
      body: { idempotencyKey: "task-restart:test" },
      ...services
    });

    assert.equal(response.statusCode, 200);
    assert.equal(response.body.status, "completed");
    assert.deepEqual(invocation, {
      workerSessionId: "session:restart",
      context: { source: "task-http", idempotencyKey: "task-restart:test" }
    });
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

async function assertRetiredCompletionRoutes(services, id) {
  for (const operation of ["completion-intents","confirm-completion"]) {
    const result = await callApi({method:"POST",pathname:"/worker-sessions/"+id+"/"+operation,body:{},...services});
    assert.equal(result.statusCode,404);
  }
  assert.notEqual(services.store.getWorkerSession(id).lifecycle_state,"done");
  assert.equal(services.store.getWorkerSession(id).archived,0);
}

test("Task Worktree endpoints inspect and reclaim through the project service", async () => {
  const services = await createServices();
  const calls = [];
  try {
    const inspection = {
      status: "available",
      workerSessionId: "session:one",
      canReclaim: true,
      worktree: { worktreeId: "worktree:feature", branchName: "feature/one" }
    };
    const inspected = await callApi({
      method: "GET",
      pathname: "/worker-sessions/session%3Aone/worktree",
      inspectWorkerSessionWorktree: async (workerSessionId) => {
        calls.push(["inspect", workerSessionId]);
        return inspection;
      },
      ...services
    });
    assert.equal(inspected.statusCode, 200);
    assert.deepEqual(inspected.body, inspection);

    const reclaimed = await callApi({
      method: "POST",
      pathname: "/worker-sessions/session%3Aone/worktree/reclaim",
      reclaimWorkerSessionWorktree: async (workerSessionId) => {
        calls.push(["reclaim", workerSessionId]);
        return { ...inspection, status: "retired", canReclaim: false };
      },
      ...services
    });
    assert.equal(reclaimed.statusCode, 200);
    assert.equal(reclaimed.body.status, "retired");
    assert.deepEqual(calls, [
      ["inspect", "session:one"],
      ["reclaim", "session:one"]
    ]);
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

const selectionFor = (workerSessionId,projectId="p",sessionIds=[workerSessionId]) => ({
  workerSessionId,projectId,sessionIds,childIds:[],artifactIds:[],jobIds:[]
});

test("desktop deletion keeps the selected logical and historical IDs and rejects a changed target", async () => {
  const owner = { logicalSessionId: "logical:chosen", historicalSessionId: "session:old", sessionKind: "worker", workerSessionId: "logical:chosen", projectId: "p" };
  const seen = [];
  async function send(method, body) {
    const request = mockRequest(method, "/sessions/logical%3Achosen/" + (method === "GET" ? "deletion" : "actions/delete"), "", body);
    request.socket = { remoteAddress: "127.0.0.1" };
    const response = mockResponse();
    assert.ok(handleEntityHttpRequest({ request, response, url: new URL(request.url),
      projectService: { store: { getSessionOwnership: async id => id === owner.logicalSessionId ? owner : null } },
      inspectWorkerSessionDeletion: (id, actor) => { seen.push(actor); return { workerSessionId: id }; },
      deleteWorkerSessionSafely: (id, input, actor) => { seen.push(actor); return { workerSessionId: id, input }; }
    }));
    await response.finished;
    return { status: response.statusCode, body: JSON.parse(response.body) };
  }
  const selection = selectionFor(owner.workerSessionId,owner.projectId,[owner.historicalSessionId]);
  const expected = { selection, expectedWorkerSessionId: "logical:chosen", expectedProjectId: "p" };
  assert.equal((await send("GET")).body.workerSessionId, expected.expectedWorkerSessionId);
  const accepted = await send("POST", { ...expected, mode: "safe" });
  assert.equal(accepted.status, 202);
  assert.deepEqual(accepted.body.input, { selection, mode: "safe" });
  const included = await send("POST", { ...expected, stopRunning: true });
  assert.equal(included.status, 202);
  assert.deepEqual(included.body.input, { selection, stopRunning: true });
  for (const flags of [{ selection:undefined },{ selection:{...selection,path:"/foreign"} },
    { deleteAssociatedTasks: false }, { deleteAssociatedWorkerSessions: true },
    { deleteAssociatedTasks: false, deleteAssociatedWorkerSessions: true }, { deleteEverything: true }]) {
    const result = await send("POST", { ...expected, ...flags });
    assert.equal(result.status, 400);
    assert.equal(result.body.code, "INVALID_INPUT");
  }
  assert.equal((await send("POST", { ...expected, expectedProjectId: "other" })).status, 409);
  owner.workerSessionId = "session:different";
  const changed = await send("POST", expected);
  assert.equal(changed.status, 409);
  assert.equal(changed.body.code, "SESSION_RESOURCE_BINDING_CHANGED");
  const actor = { type: "user", id: "user:local-macos", selectedSessionId: "session:old",
    selectedLogicalSessionId: "logical:chosen", selectedProjectId: "p" };
  assert.deepEqual(seen, [actor, actor, actor]);
});

test("macOS deletion submits the default options, polls completion and preserves the other chat", async () => {
  const directory = await mkdtemp(join(tmpdir(), "corptie-mac-delete-"));
  const store = new CorptieStore({ dataRoot: directory, dbPath: join(directory, "db.sqlite"), configPath: join(directory, "config.json") });
  try {
    await store.initialize({ resolveDataPath: false, performMigrations: false, initializeRuntimeIndexes: false });
    const { agent, project, task } = migrateWorkerFixture(store, { sessionId: "session:chosen", provider: "test" });
    const projectService = new ProjectApplicationService({ store: projectWorkspaceTestStore(store) });
    const services = { store, directory, projectService, desktop: true };
    const projectId = project.id;
    assert.notEqual(task.id, "session:chosen");
    store.createWorkerSession({ id: "session:other", projectId, title: "Other", mainAgentId: agent.agentId });
    store.createSession({ id: "session:other", title: "Other", provider: "test", agentId: agent.agentId,
      sessionKind: "worker", projectId, workerSessionId: "session:other", cwd: directory, status: "idle" });
    store.upsertTimelineItemProjection("session:other", { id: "message:other", type: "userMessage", text: "keep" });
    const other = store.getSession("session:other");
    const deletion = new TaskDeletionService({
      store: projectService.store, authorize: ({ actor }) => actor.id === "user:local-macos",
      inspectWorktree: async () => ({ status: "none", worktree: null }), removeWorktree: assert.fail,
      deleteSession: async id => store.deleteSession(id), handleArtifacts: async () => ({ artifactIds: [] })
    });
    const {selection} = await deletion.review(task.id,{type:"user",id:"user:local-macos"});
    const accepted = await callApi({ ...services, method: "POST",
      pathname: "/sessions/" + encodeURIComponent(task.id) + "/actions/delete",
      body: { mode: "safe", deleteWorktree: true, artifactDisposition: "delete", stopRunning: false,
        cancelStartup: false, selection, cancelIntegration: false,
        expectedWorkerSessionId: task.id, expectedProjectId: projectId, idempotencyKey: "task-delete:chosen" },
      deleteWorkerSessionSafely: (...args) => deletion.request(...args) });
    assert.equal(accepted.statusCode, 202, JSON.stringify(accepted.body));
    const { operationId, workerSessionId } = accepted.body.operation;
    assert.equal(workerSessionId, task.id);
    await deletion.inFlight.get(operationId);
    const status = await callApi({ ...services, method: "GET",
      pathname: "/worker-session-deletion-operations/" + encodeURIComponent(operationId),
      getWorkerSessionDeletionOperation: id => deletion.getOperation(id) });
    assert.equal(status.statusCode, 200);
    assert.equal(status.body.operation.state, "succeeded", status.body.operation.errorMessage);
    assert.deepEqual(status.body.operation.input.target.sessionIds, ["session:chosen"]);
    assert.equal(store.getSession("session:chosen"), null);
    assert.deepEqual(store.getSession("session:other"), other);
    assert.equal(store.getSessionItem("session:other", "message:other").text, "keep");
    assert.deepEqual(store.selectAll("PRAGMA foreign_key_check"), []);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Task deletion endpoints expose preflight and execute only through the safe deletion service", async () => {
  const services = await createServices();
  const calls = [];
  const plan = {
    workerSessionId: "session:one",
    status: "risky",
    retryable: true,
    worktree: { worktreeId: "worktree:one", path: "/repo-one", branchName: "task/one" },
    risks: [{ code: "UNTRACKED_FILES", message: "untracked", files: ["draft.txt"] }],
    blockers: []
  };
  try {
    const inspected = await callApi({
      method: "GET",
      pathname: "/worker-sessions/session%3Aone/deletion",
      inspectWorkerSessionDeletion: async (workerSessionId, actor) => {
        calls.push(["inspect", workerSessionId, actor]);
        return plan;
      },
      ...services
    });
    assert.equal(inspected.statusCode, 200);
    assert.deepEqual(inspected.body.risks, plan.risks);

    const deleted = await callApi({
      method: "POST",
      pathname: "/worker-sessions/session%3Aone/actions/delete",
      body: {
        selection:selectionFor("session:one"), mode: "force", acknowledgeDataLoss: true,
        deleteWorktree: true, artifactDisposition: "project"
      },
      deleteWorkerSessionSafely: async (workerSessionId, input, actor) => {
        calls.push(["delete", workerSessionId, input, actor]);
        return { accepted: true, operation: { operationId: "task-deletion:one", workerSessionId, state: "queued" } };
      },
      ...services
    });
    assert.equal(deleted.statusCode, 202);
    assert.equal(deleted.body.accepted, true);
    assert.equal(deleted.body.operation.operationId, "task-deletion:one");
    const operation = await callApi({
      ...services,
      method: "GET",
      pathname: "/worker-session-deletion-operations/task-deletion%3Aone",
      getWorkerSessionDeletionOperation: (operationId) => ({
        operationId, workerSessionId: "session:one", state: "running", stage: "cleanup"
      })
    });
    assert.equal(operation.statusCode, 200);
    assert.equal(operation.body.operation.state, "running");
    assert.deepEqual(calls, [
      ["inspect", "session:one", { type: "user", id: "user:local-macos" }],
      ["delete", "session:one", {
        selection:selectionFor("session:one"), mode: "force", acknowledgeDataLoss: true,
        deleteWorktree: true, artifactDisposition: "project"
      }, { type: "user", id: "user:local-macos" }]
    ]);
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("Task deletion progress awaits asynchronous results and failures", async () => {
  const services = await createServices();
  try {
    for (const state of ["queued", "running", "succeeded", "failed"]) {
      const expected = { operationId: "task-deletion:one", workerSessionId: "session:one", state,
        stage: "cleanup", retryable: false, attempt: 1, createdAt: "2026-11-24", updatedAt: "2026-11-24" };
      const result = await callApi({ ...services, method: "GET",
        pathname: "/worker-session-deletion-operations/task-deletion%3Aone",
        getWorkerSessionDeletionOperation: async id => {
          await new Promise(resolve => setImmediate(resolve));
          assert.equal(id, expected.operationId);
          return expected;
        } });
      assert.equal(result.statusCode, 200);
      assert.deepEqual(result.body.operation, expected);
    }
    const missing = await callApi({ ...services, method: "GET",
      pathname: "/worker-session-deletion-operations/task-deletion%3Amissing",
      getWorkerSessionDeletionOperation: async () => {
        await new Promise(resolve => setImmediate(resolve));
        throw Object.assign(new Error("Deletion operation not found"), {
          code: "TASK_DELETE_OPERATION_NOT_FOUND", statusCode: 404 });
      } });
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.body.code, "TASK_DELETE_OPERATION_NOT_FOUND");
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("Task deletion HTTP errors preserve forbidden, missing, and association blocker details", async () => {
  const services = await createServices();
  try {
    const forbidden = await callApi({
      method: "POST",
      pathname: "/worker-sessions/session%3Aforbidden/actions/delete",
      body: { mode: "safe", selection:selectionFor("session:forbidden") },
      deleteWorkerSessionSafely: async () => {
        throw Object.assign(new Error("You do not have permission to delete this Task."), {
          code: "TASK_DELETE_FORBIDDEN", statusCode: 403
        });
      },
      ...services
    });
    assert.deepEqual(forbidden.body, {
      error: "You do not have permission to delete this Task.",
      code: "TASK_DELETE_FORBIDDEN"
    });
    assert.equal(forbidden.statusCode, 403);

    const missing = await callApi({
      method: "GET",
      pathname: "/worker-sessions/session%3Amissing/deletion",
      inspectWorkerSessionDeletion: async () => {
        throw Object.assign(new Error("Task not found: task:missing"), {
          code: "TASK_NOT_FOUND", statusCode: 404
        });
      },
      ...services
    });
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.body.code, "TASK_NOT_FOUND");

    const deletion = {
      workerSessionId: "session:blocked", status: "blocked", retryable: true,
      worktree: null, risks: [], blockers: [{
        code: "ACTIVE_WORKTREE_INTEGRATION_JOB",
        message: "Integration job job:one is still stopping."
      }]
    };
    const blocked = await callApi({
      method: "POST",
      pathname: "/worker-sessions/session%3Ablocked/actions/delete",
      body: { mode: "safe", selection:selectionFor("session:blocked") },
      deleteWorkerSessionSafely: async () => {
        throw Object.assign(new Error(deletion.blockers[0].message), {
          code: "ACTIVE_WORKTREE_INTEGRATION_JOB", statusCode: 409, deletion
        });
      },
      ...services
    });
    assert.equal(blocked.statusCode, 409);
    assert.equal(blocked.body.code, "ACTIVE_WORKTREE_INTEGRATION_JOB");
    assert.deepEqual(blocked.body.deletion, deletion);
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("Session restore endpoint delegates workspace recovery", async () => {
  const services = await createServices();
  try {
    const agent = services.store.createAgent({ name: "Recovery agent", role: "independentContributor" });
    const task = await services.projectService.createWorkerSession({
      projectId: (await services.projectService.createProject({
        name: "Recovery_project",

      })).id,
      title: "Recover_me",
      lifecycleState: "in_progress"
    });
    const calls = [];
    const restored = await callApi({
      method: "POST",
      pathname: `/worker-sessions/${encodeURIComponent(task.id)}/actions/restore`,
      restoreWorkerSessionExecution: async (workerSessionId) => {
        calls.push(workerSessionId);
        return {
          task: services.store.updateWorkerSession(workerSessionId, {
            lifecycleState: "in_progress",
            executionStatus: "idle"
          }),
          session: { id: "session:one" },
          workspace: { worktreeId: "worktree:one", reused: true },
          transition: null
        };
      },
      ...services
    });

    assert.equal(restored.statusCode, 200);
    assert.equal(restored.body.workerSession.lifecycleState, "in_progress");
    assert.equal(restored.body.workspace.reused, true);
    assert.deepEqual(calls, [task.id]);
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("Session restore endpoint preserves an actionable Worktree rebuild failure", async () => {
  const services = await createServices();
  try {
    const failed = await callApi({
      method: "POST",
      pathname: "/worker-sessions/session%3Aone/actions/restore",
      restoreWorkerSessionExecution: async () => {
        throw Object.assign(
          new Error("无法基于 Task task:one 的任务分支重建 Worktree：外置磁盘未挂载。"),
          { code: "WORKTREE_REBUILD_FAILED", statusCode: 409 }
        );
      },
      ...services
    });

    assert.equal(failed.statusCode, 409);
    assert.equal(failed.body.code, "WORKTREE_REBUILD_FAILED");
    assert.match(failed.body.error, /外置磁盘未挂载/);
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("Skill HTTP preview and duplicate guard share the installer and update emits refresh", async () => {
  const services = await createServices();
  try {
    const source = join(services.directory, "source");
    await mkdir(source);
    await writeFile(join(source, "SKILL.md"), "---\nname: sample\n---\nInstructions\n");
    const body = { sourceType: "local", source, assist: false };
    const preview = await callApi({ ...services, method: "POST", pathname: "/skills/install-preview", body });
    assert.equal(preview.body.status, "new_install");
    assert.equal(services.store.listRegistrySkills().length, 0);
    const installed = await callApi({ ...services, method: "POST", pathname: "/skills", body });
    assert.equal(installed.statusCode, 201);
    const duplicate = await callApi({ ...services, method: "POST", pathname: "/skills", body });
    assert.equal(duplicate.statusCode, 409);
    assert.equal(services.store.listRegistrySkills().length, 1);
    const groups = await callApi({ ...services, method: "GET", pathname: "/skills/duplicates" });
    assert.deepEqual(groups.body.groups, []);
    const updated = await callApi({ ...services, method: "PATCH", pathname: `/skills/${encodeURIComponent(installed.body.skill.skillId)}`,
      body: { name: "renamed", assist: false } });
    assert.equal(updated.statusCode, 200);
    assert.equal(updated.body.skill.skillId, installed.body.skill.skillId);
    assert.equal(services.entityEvents.at(-1).payload.action, "updated");
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("Skill HTTP async submission returns 202 and a queryable idempotent receipt", async () => {
  const services = await createServices();
  try {
    const source = join(services.directory, "async-source");
    await mkdir(source);
    await writeFile(join(source, "SKILL.md"), "---\nname: async-sample\n---\nInstructions\n");
    const body = { sourceType: "local", source, assist: false, async: true, requestId: "http-async" };
    const accepted = await callApi({ ...services, method: "POST", pathname: "/skills", body });
    assert.equal(accepted.statusCode, 202);
    const id = accepted.body.operation.operationId;
    const replay = await callApi({ ...services, method: "POST", pathname: "/skills", body });
    assert.equal(replay.body.operation.operationId, id);
    let operation;
    for (let attempt = 0; attempt < 200; attempt++) {
      const result = await callApi({ ...services, method: "GET", pathname: `/skills/install-operations/${id}` });
      assert.equal(result.statusCode, 200);
      operation = result.body.operation;
      if (["succeeded", "failed", "repair_required"].includes(operation.status)) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(operation.status, "succeeded");
    assert.equal(services.store.listRegistrySkills().length, 1);
    assert.equal(services.entityEvents.filter((event) => event.type === "SkillChanged").length, 1);
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("GET /skills/runtime-events exposes filterable persisted stage diagnostics", async () => {
  const services = await createServices();
  try {
    const calls = [];
    const result = await callApi({
      method: "GET",
      pathname: "/skills/runtime-events",
      search: "?agentId=agent%3Ainvestor&sessionId=session%3A1&stage=session-recovery&limit=25",
      ...services,
      skillRegistryService: {
        runtimeEvents(filters) {
          calls.push(filters);
          return [{
            eventId: "skill_event:1",
            stage: "session-recovery",
            status: "success",
            agentId: "agent:investor",
            sessionId: "session:1",
            providerId: "codex-app-server",
            serverNames: ["investrace"],
            toolCount: 24
          }];
        }
      }
    });

    assert.equal(result.statusCode, 200);
    assert.equal(result.body.events[0].toolCount, 24);
    assert.equal(calls[0].agentId, "agent:investor");
    assert.equal(calls[0].stage, "session-recovery");
    assert.equal(calls[0].limit, "25");
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

function registerRepository(store, repositoryId = "repository:test", worktreeId = "worktree:test") {
  const observedAt = "2026-08-17T00:00:00.000Z";
  store.upsertGitWorkspaceSnapshot({
    repository: {
      id: repositoryId,
      commonGitDirCanonicalPath: `/tmp/${repositoryId.slice("repository:".length)}/.git`,
      discoveredAt: observedAt,
      lastValidatedAt: observedAt
    },
    worktrees: [{
      worktreeId,
      repositoryId,
      path: `/tmp/${repositoryId.slice("repository:".length)}`,
      canonicalPath: `/tmp/${repositoryId.slice("repository:".length)}`,
      gitDirCanonicalPath: `/tmp/${repositoryId.slice("repository:".length)}/.git`,
      isMain: true,
      availability: "available",
      headOid: "a".repeat(40),
      branchRef: "refs/heads/main",
      branchName: "main",
      isDetached: false,
      isLocked: false,
      lockReason: null,
      isPrunable: false,
      pruneReason: null,
      inventoryVersion: "inventory:test",
      observedAt
    }],
    inventoryVersion: "inventory:test",
    observedAt
  });
  return repositoryId;
}

test("POST /assist/form-draft generates every field without creating an entity", async () => {
  const services = await createServices();
  try {
    const calls = [];
    const performanceMeasurements = [];
    const result = await callApi({
      method: "POST",
      pathname: "/assist/form-draft",
      body: {
        formType: "workerSession",
        prompt: "实现统一的一键填充",
        currentValues: { title: "" }
      },
      backgroundAgentService: {
        async run(input) {
          calls.push(input);
          return {
            providerId: "fake-provider",
            performance: {
              phases: { agentContextMs: 2.5, providerInvokeMs: 7.5 },
              totalMs: 10
            },
            text: JSON.stringify({ title: "统一帮我写" })
          };
        }
      },
      observeFormAssistPerformance: (measurement) => performanceMeasurements.push(measurement),
      ...services
    });

    assert.equal(result.statusCode, 200);
    assert.equal(result.body.formType, "workerSession");
    assert.deepEqual(result.body.fields, { title: "统一帮我写" });
    assert.equal(result.body.providerId, "fake-provider");
    assert.equal(calls[0].purpose, "assist-form-draft");
    assert.equal(calls[0].permissionProfile, "read-only");
    assert.equal(calls[0].preferredReasoning, "low");
    assert.equal(services.store.listWorkerSessions().length, 0);
    assert.equal(performanceMeasurements.length, 1);
    assert.equal(performanceMeasurements[0].operation, "assist.form-draft");
    assert.equal(performanceMeasurements[0].formType, "workerSession");
    assert.equal(performanceMeasurements[0].outcome, "succeeded");
    assert.equal(performanceMeasurements[0].phases.agentContextMs, 2.5);
    assert.equal(performanceMeasurements[0].phases.providerInvokeMs, 7.5);
    assert.ok(performanceMeasurements[0].phases.responseParseMs >= 0);
    assert.ok(performanceMeasurements[0].totalMs >= 0);
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("POST /assist/form-draft shares one structured contract across Agent and Project forms without targetDate", async () => {
  const services = await createServices();
  try {
    const calls = [];
    const backgroundAgentService = {
      async run(input) {
        calls.push(input);
        if (input.intent.startsWith("agent:")) {
          return {
            providerId: "fake-provider",
            text: JSON.stringify({
              name: "SwiftUIAgent",
              description: "负责 macOS 客户端体验。",
              systemPrompt: "实现变更并运行相关测试。",
              capabilities: "swiftui, testing"
            })
          };
        }
        return {
          providerId: "fake-provider",
          text: JSON.stringify({
            name: "统一创建页辅助填写",
            description: "统一三个实体创建页的草稿生成体验。",
            profile: "software",
            tags: "macos, forms"
          })
        };
      }
    };

    const agentResult = await callApi({
      method: "POST",
      pathname: "/assist/form-draft",
      body: {
        formType: "agent",
        prompt: "创建 SwiftUI 客户端 Agent",
        agentId: "agent:test-drafter",
        currentValues: {
          name: "",
          description: "",
          systemPrompt: "",
          capabilities: ""
        }
      },
      backgroundAgentService,
      ...services
    });
    const projectResult = await callApi({
      method: "POST",
      pathname: "/assist/form-draft",
      body: {
        formType: "project",
        prompt: "统一创建页",
        currentValues: {
          name: "",
          description: "",
          profile: "",
          tags: ""
        }
      },
      backgroundAgentService,
      ...services
    });

    assert.equal(agentResult.statusCode, 200);
    assert.equal(Object.hasOwn(agentResult.body.fields, "role"), false);
    assert.equal(projectResult.statusCode, 200);
    assert.equal(Object.hasOwn(projectResult.body.fields, "targetDate"), false);
    assert.equal(projectResult.body.fields.profile, "software");
    assert.equal(calls[0].agentId, "agent:test-drafter");
    assert.equal(calls[0].purpose, calls[1].purpose);
    assert.match(calls[0].developerInstructions, /Never start with a digit/);
    assert.match(calls[0].developerInstructions, /hyphens.*underscores/);
    assert.match(calls[1].prompt, /cannot start with a digit/);
    assert.equal(services.store.listAgents().length, 0);
    assert.equal(services.store.listProjects().length, 0);
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("POST /repositories/detect preserves existing repositories and initializes only after confirmation", async () => {
  const services = await createServices();
  try {
    const existing = join(services.directory, "existing-repository");
    const plain = join(services.directory, "plain-folder");
    await Promise.all([mkdir(existing), mkdir(plain)]);
    await execFileAsync("git", ["-C", existing, "init"]);

    const existingResult = await callApi({
      method: "POST",
      pathname: "/repositories/detect",
      body: { dirPath: existing, initializeIfNeeded: false },
      ...services
    });
    assert.equal(existingResult.statusCode, 201);

    const detectionResult = await callApi({
      method: "POST",
      pathname: "/repositories/detect",
      body: { dirPath: plain, initializeIfNeeded: false },
      ...services
    });
    assert.equal(detectionResult.statusCode, 400);
    assert.equal(detectionResult.body.code, "NOT_A_GIT_REPOSITORY");
    await assert.rejects(stat(join(plain, ".git")), { code: "ENOENT" });

    const initializedResult = await callApi({
      method: "POST",
      pathname: "/repositories/detect",
      body: { dirPath: plain, initializeIfNeeded: true },
      ...services
    });
    assert.equal(initializedResult.statusCode, 201);
    assert.equal((await stat(join(plain, ".git"))).isDirectory(), true);
    assert.equal(await readFile(join(plain, "README.md"), "utf8"), "");
    const { stdout: commitCount } = await execFileAsync("git", ["-C", plain, "rev-list", "--count", "HEAD"]);
    assert.equal(commitCount.trim(), "1");
    assert.equal(services.store.listGitRepositories().length, 2);
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("POST /workspaces/detect accepts office folders and later adds Git to the same Workspace", async () => {
  const services = await createServices();
  try {
    const plain = join(services.directory, "office-workspace");
    await mkdir(plain);

    const registered = await callApi({
      method: "POST",
      pathname: "/workspaces/detect",
      body: { dirPath: plain, initializeGit: false },
      ...services
    });
    assert.equal(registered.statusCode, 200);
    assert.equal(registered.body.gitCapability, "absent");
    assert.equal(registered.body.repository, null);
    const workspaceId = registered.body.workspace.workspaceId;

    const initialized = await callApi({
      method: "POST",
      pathname: "/workspaces/detect",
      body: { dirPath: plain, initializeGit: true },
      ...services
    });
    assert.equal(initialized.statusCode, 200);
    assert.equal(initialized.body.gitCapability, "ready");
    assert.equal(initialized.body.workspace.workspaceId, workspaceId);
    assert.equal(initialized.body.repository.workspaceId, workspaceId);
    assert.equal(await readFile(join(plain, "README.md"), "utf8"), "");
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("POST /repositories/detect reports Git initialization failure without adding a Workspace", async () => {
  const services = await createServices();
  try {
    const failure = new Error("Git initialization was denied by the filesystem.");
    failure.code = "GIT_INITIALIZATION_FAILED";
    failure.statusCode = 500;
    const result = await callApi({
      method: "POST",
      pathname: "/repositories/detect",
      body: { dirPath: services.directory, initializeIfNeeded: true },
      registerGitRepository: async () => { throw failure; },
      ...services
    });
    assert.equal(result.statusCode, 500);
    assert.equal(result.body.code, "GIT_INITIALIZATION_FAILED");
    assert.match(result.body.error, /denied/);
    assert.equal(services.store.listGitRepositories().length, 0);
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("POST /assist/form-draft rejects unknown input and malformed Agent fields", async () => {
  const services = await createServices();
  try {
    const unknownInput = await callApi({
      method: "POST",
      pathname: "/assist/form-draft",
      body: { formType: "agent", prompt: "后端专家", currentValues: { mystery: "value" } },
      backgroundAgentService: { run: async () => ({ text: "{}" }) },
      ...services
    });
    assert.equal(unknownInput.statusCode, 400);
    assert.equal(unknownInput.body.code, "INVALID_INPUT");

    const malformedOutput = await callApi({
      method: "POST",
      pathname: "/assist/form-draft",
      body: { formType: "agent", prompt: "后端专家" },
      backgroundAgentService: {
        run: async () => ({
          text: JSON.stringify({
            name: "后端专家",
            description: "维护接口",
            role: "worker",
            systemPrompt: "负责后端。",
            capabilities: "backend"
          })
        })
      },
      ...services
    });
    assert.equal(malformedOutput.statusCode, 502);
    assert.equal(malformedOutput.body.code, "INVALID_GENERATED_DRAFT");
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("POST /assist/form-draft rejects generated Project, Task, and Agent names with spaces or punctuation", async () => {
  const services = await createServices();
  try {
    const cases = [
      {
        formType: "agent",
        fields: {
          name: "SwiftUI Agent", description: "维护客户端",
          systemPrompt: "维护客户端。", capabilities: "swiftui"
        }
      },
      {
        formType: "project",
        fields: {
          name: "1Console-UI", description: "持续改进控制台", profile: "software", tags: "macos"
        }
      },
      {
        formType: "workerSession",
        fields: {
          title: "Fix%UI"
        }
      }
    ];

    for (const item of cases) {
      const result = await callApi({
        method: "POST",
        pathname: "/assist/form-draft",
        body: { formType: item.formType, prompt: "帮我填写" },
        backgroundAgentService: {
          run: async () => ({ providerId: "fake-provider", text: JSON.stringify(item.fields) })
        },
        ...services
      });
      assert.equal(result.statusCode, 502);
      assert.equal(result.body.code, "INVALID_GENERATED_DRAFT");
      assert.match(result.body.error, /must not start with a digit/);
    }
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("POST /sessions delegates Provider-only creation when no Task binding is requested", async () => {
  const services = await createServices();
  try {
    const calls = [];
    const result = await callApi({
      method: "POST",
      pathname: "/sessions",
      body: { providerId: "openclacky", title: "Task", cwd: "/tmp" },
      createSession: async (input) => {
        calls.push(input);
        return { id: "openclacky:native-1", title: input.title };
      },
      ...services
    });
    assert.equal(result.statusCode, 201);
    assert.equal(result.body.session.id, "openclacky:native-1");
    assert.equal(calls[0].providerId, "openclacky");
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("POST /projects rejects metadata-only fallback when complete creation is unavailable", async () => {
  const services = await createServices();
  try {
    const response = await callApi({ method: "POST", pathname: "/projects", body: { name: "Project" }, ...services, createProject: null });
    assert.equal(response.statusCode, 503);
    assert.equal(response.body.code, "CAPABILITY_UNAVAILABLE");
    assert.equal(services.store.listProjects().length, 0);
    assert.equal(services.store.listWorkspaces().length, 0);
  } finally { await services.store.close(); await rm(services.directory, { recursive: true, force: true }); }
});

test("POST /projects rejects a Workspace without an actual directory", async () => {
  const services = await createServices();
  try {
    const workspace = services.store.createWorkspace();
    const response = await callApi({ method: "POST", pathname: "/projects", body: { name: "Project", workspaceId: workspace.workspaceId }, ...services });
    assert.equal(response.statusCode, 409);
    assert.equal(response.body.code, "PROJECT_DIRECTORY_REQUIRED");
    assert.equal(services.store.listProjects().length, 0);
    assert.equal(services.store.listWorkspaces().length, 1);
  } finally { await services.store.close(); await rm(services.directory, { recursive: true, force: true }); }
});

test("POST /projects returns the common result from the original creation", async () => {
  const services = await createServices();
  try {
    const created = await callApi({ method: "POST", pathname: "/projects", body: { name: "Demo" },
      headers: { accept: "application/json; profile=corptie-creation" }, ...services });
    assert.equal(created.statusCode, 201);
    assert.ok(created.body.project.id);
    assert.equal(created.body.project.name, "Demo");
    assert.equal(created.body.receipt, null);
    assert.equal(services.store.listProjects().length, 1);
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("POST /projects → 创建，GET /projects → 列表", async () => {
  const services = await createServices();
  try {
    const created = await callApi({ method: "POST", pathname: "/projects", body: { name: "重构Corptie" }, ...services });
    assert.equal(created.statusCode, 201);
    assert.ok(created.body.id);
    assert.ok((await stat(created.body.directory)).isDirectory());
    assert.ok(created.body.projectChat.logicalSessionId);
    const chat = services.store.getProjectChatSession(created.body.id);
    assert.ok(chat);
    assert.equal(chat.title, "重构Corptie_Chat");

    const listed = await callApi({ method: "GET", pathname: "/projects", ...services });
    assert.equal(listed.statusCode, 200);
    assert.equal(listed.body.projects.length, 1);
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("POST /projects rejects retired role fields before creating a Project or Project Chat", async () => {
  const services = await createServices();
  try {
    const rejected = await callApi({
      method: "POST",
      pathname: "/projects",
      body: { name: "没有Agent的目标", contributorAgentIds: [] },
      ...services
    });
    assert.equal(rejected.statusCode, 400);
    assert.equal(rejected.body.code, "UNKNOWN_FIELD");
    assert.equal(services.store.listProjects().length, 0);
    assert.equal(services.store.listSessions().length, 0);
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("project deletion preserves the project and avatar while the discussion is busy", async () => {
  const services = await createServices();
  try {
    const {store} = services;
    const project = store.createProject({name:"Busy"});
    const discussion = store.createSession({id:"session:discussion", sessionKind:"projectChat",
      projectId:project.id, title:"Busy_Chat", provider:"test-provider", status:"running"});
    const cleared = [];
    const remove = () => callApi({...services, method:"DELETE", pathname:`/projects/${project.id}`,
      clearProjectAvatarFile: async id => { cleared.push(id); }});
    const blocked = await remove();
    assert.equal(blocked.body.code, "SESSION_BUSY");
    assert.ok(store.getProject(project.id));
    assert.ok(store.getSession(discussion.id));
    assert.deepEqual(cleared, []);
    store.closeSession(discussion.id);
    assert.equal((await remove()).statusCode, 200);
    assert.deepEqual(cleared, [project.id]);
    assert.equal(store.getSession(discussion.id), null);
  } finally {
    await services.store.close();
    await rm(services.directory, {recursive:true, force:true});
  }
});

test("Project create and edit persist a managed avatar", async () => {
  const services = await createServices();
  try {
    const contributor = services.store.createAgent({ name: "Avatar Owner", role: "independentContributor" });
    const source = join(services.directory, "project-avatar.png");
    const managed = join(services.directory, "managed-work-avatar.png");
    await writeFile(source, "avatar-bytes");
    const created = await callApi({
      method: "POST",
      pathname: "/projects",
      body: {
        id: "work:avatar-test",
        name: "头像目标",
        avatarPath: source,
      },
      saveProjectAvatarFile: async () => {
        await copyFile(source, managed);
        return managed;
      },
      clearProjectAvatarFile: async () => rm(managed, { force: true }),
      ...services
    });
    assert.equal(created.statusCode, 201);
    assert.notEqual(created.body.avatarPath, source);
    assert.equal(await readFile(created.body.avatarPath, "utf8"), "avatar-bytes");

    const cleared = await callApi({
      method: "PATCH",
      pathname: `/projects/${created.body.id}`,
      body: { avatarPath: null },
      clearProjectAvatarFile: async () => rm(managed, { force: true }),
      ...services
    });
    assert.equal(cleared.statusCode, 200);
    assert.equal(cleared.body.avatarPath, null);
    await assert.rejects(stat(created.body.avatarPath), { code: "ENOENT" });
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("桌面创建项目将 requestId 作为请求字段，按项目 ID 重试并严格校验其他字段", async () => {
  const services = await createServices();
  try {
    const body = { id: "work:desktop", name: "", description: "shopmanager", profile: "general", requestId: randomUUID() };
    const create = patch => callApi({ method: "POST", pathname: "/projects",
      headers: { accept: "application/json; profile=corptie-creation" }, body: { ...body, ...patch }, ...services });
    assert.equal((await create({ requestId: 123 })).statusCode, 400);
    assert.equal((await create({ extraField: true })).statusCode, 400);
    assert.equal(services.store.listProjects().length, 0);
    for (const requestId of [body.requestId, randomUUID()]) {
      const response = await create({ requestId });
      assert.equal(response.statusCode, 201);
      assert.equal(response.body.project.id, body.id);
      assert.equal(Object.hasOwn(response.body.project, "requestId"), false);
    }
    assert.equal(services.store.listProjects().length, 1);
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("POST 创建接口按客户端 ID 幂等，冲突重放返回 409 而非数据库异常", async () => {
  const services = await createServices();
  try {
    const projectBody = { id: "work:http-idempotent", name: "幂等目标" };
    const firstProject = await callApi({ method: "POST", pathname: "/projects", body: projectBody, ...services });
    const retriedProject = await callApi({ method: "POST", pathname: "/projects", body: projectBody, ...services });
    assert.equal(firstProject.statusCode, 201);
    assert.equal(retriedProject.statusCode, 201);
    assert.equal(services.store.listProjects().length, 1);
    assert.equal(services.store.listSessionsByProject(projectBody.id).filter(
      (session) => session.sessionKind === "projectChat"
    ).length, 1);

    const conflict = await callApi({
      method: "POST",
      pathname: "/projects",
      body: { ...projectBody, name: "冲突目标" },
      ...services
    });
    assert.equal(conflict.statusCode, 409);
    assert.equal(conflict.body.code, "ENTITY_CREATION_CONFLICT");
    assert.doesNotMatch(conflict.body.error, /SQLite|constraint/i);

    const taskBody = {
      id: "session:2ad1160e-7918-4059-b798-7a5f82a15340",
      projectId: projectBody.id,
      title: "幂等工作项"
    };
    const firstWorkerSession = await callApi({ method: "POST", pathname: "/worker-sessions", body: taskBody, ...services });
    const retriedWorkerSession = await callApi({ method: "POST", pathname: "/worker-sessions", body: taskBody, ...services });
    assert.equal(firstWorkerSession.statusCode, 201);
    assert.equal(retriedWorkerSession.statusCode, 200);
    assert.equal(retriedWorkerSession.body.idempotentReplay, true);
    assert.equal("priority" in firstWorkerSession.body, false);
    const retired = await callApi({ method: "POST", pathname: "/worker-sessions",
      body: { ...taskBody, priority: "medium" }, ...services });
    assert.equal(retired.statusCode, 400);
    assert.equal(retired.body.code, "UNKNOWN_FIELD");
    assert.equal(services.store.listWorkerSessions().length, 1);
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("Project/Task HTTP validation returns structured errors without SQLite details", async () => {
  const services = await createServices();
  try {
    const unknown = await callApi({
      method: "POST",
      pathname: "/projects",
      body: { name: "Invalid", workspacePath: "/tmp/repo" },
      ...services
    });
    assert.equal(unknown.statusCode, 400);
    assert.equal(unknown.body.code, "UNKNOWN_FIELD");
    assert.equal(unknown.body.field, "workspacePath");
    assert.match(unknown.body.expected, /workspaceId/);
    assert.equal(unknown.body.received.type, "string");

    const wrongType = await callApi({
      method: "POST",
      pathname: "/projects",
      body: { name: "Invalid", description: { invalid: true } },
      ...services
    });
    assert.equal(wrongType.statusCode, 400);
    assert.equal(wrongType.body.code, "INVALID_FIELD_TYPE");
    assert.equal(wrongType.body.field, "description");
    assert.equal(wrongType.body.expected, "string");
    assert.doesNotMatch(wrongType.body.error, /SQLite|bind|constraint/i);
    assert.equal(services.store.listProjects().length, 0);

    const contributor = services.store.createAgent({ name: "Valid contributor", role: "independentContributor" });
    const project = await callApi({
      method: "POST", pathname: "/projects",
      body: { name: "Valid" }, ...services
    });
    const invalidPatch = await callApi({
      method: "PATCH",
      pathname: `/projects/${project.body.id}`,
      body: { agentId: "agent:missing" },
      ...services
    });
    assert.equal(invalidPatch.statusCode, 400);
    assert.equal(invalidPatch.body.code, "UNKNOWN_PATCH_FIELD");
    assert.equal(invalidPatch.body.field, "agentId");
    assert.equal(services.store.getProject(project.body.id).name, "Valid");

    const task = await callApi({
      method: "POST",
      pathname: "/worker-sessions",
      body: { projectId: project.body.id, title: "Validitem" },
      ...services
    });
    const invalidWorkerSessionPatch = await callApi({
      method: "PATCH",
      pathname: `/worker-sessions/${task.body.id}`,
      body: { role_id: "agent:missing" },
      ...services
    });
    assert.equal(invalidWorkerSessionPatch.statusCode, 400);
    assert.equal(invalidWorkerSessionPatch.body.code, "UNKNOWN_PATCH_FIELD");
    assert.equal(invalidWorkerSessionPatch.body.field, "role_id");
    assert.equal(services.store.getWorkerSession(task.body.id).title, "Validitem");
    const unknownStatus = await callApi({
      method: "PATCH",
      pathname: `/worker-sessions/${task.body.id}`,
      body: { lifecycleState: "reviewing_unknown" },
      ...services
    });
    assert.equal(unknownStatus.statusCode, 400);
    assert.equal(unknownStatus.body.code, "INVALID_LIFECYCLE_STATE");
    const canceledStatus = await callApi({
      method: "PATCH",
      pathname: `/worker-sessions/${task.body.id}`,
      body: { lifecycleState: "canceled" },
      ...services
    });
    assert.equal(canceledStatus.statusCode, 400);
    assert.equal(canceledStatus.body.code, "INVALID_LIFECYCLE_STATE");
    assert.equal(services.store.getWorkerSession(task.body.id).lifecycle_state, "in_progress");
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("Project, Task, and Agent HTTP writes reject names containing spaces or punctuation", async () => {
  const services = await createServices();
  try {
    const invalidAgent = await callApi({
      method: "POST", pathname: "/agents", body: { name: "Agent One" }, ...services
    });
    assert.equal(invalidAgent.statusCode, 400);
    assert.equal(invalidAgent.body.code, "INVALID_ENTITY_NAME");

    const invalidProject = await callApi({
      method: "POST", pathname: "/projects", body: { name: "1Work-One" }, ...services
    });
    assert.equal(invalidProject.statusCode, 400);
    assert.equal(invalidProject.body.code, "INVALID_ENTITY_NAME");

    const contributor = services.store.createAgent({ name: "Contributor" });
    const project = await services.projectService.createProject({
      name: "ValidProject",
    });
    const invalidWorkerSession = await callApi({
      method: "POST",
      pathname: "/worker-sessions",
      body: { projectId: project.id, title: "Task。One", mainAgentId: contributor.agentId },
      ...services
    });
    assert.equal(invalidWorkerSession.statusCode, 400);
    assert.equal(invalidWorkerSession.body.code, "INVALID_ENTITY_NAME");

    const agent = services.store.createAgent({ name: "ExistingAgent" });
    const invalidRename = await callApi({
      method: "PATCH",
      pathname: `/agents/${encodeURIComponent(agent.agentId)}`,
      body: { name: "Renamed.Agent" },
      ...services
    });
    assert.equal(invalidRename.statusCode, 400);
    assert.equal(invalidRename.body.code, "INVALID_ENTITY_NAME");
    assert.equal(services.store.getAgent(agent.agentId).name, "ExistingAgent");
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("POST /projects/:id/sessions creates at most one Project Chat and rejects invalid configurations", async () => {
  const services = await createServices();
  try {
    const planner = services.store.createAgent({ name: "Planner", role: "independentContributor" });
    const builder = services.store.createAgent({ name: "Builder", role: "independentContributor" });
    const outsider = services.store.createAgent({ name: "Outsider", role: "independentContributor" });
    const project = await services.projectService.createProject({
      name: "Work_Chat",
    });
    const calls = [];
    const launchProjectChatSession = async (input) => {
      calls.push(input);
      return {
        id: `project-chat:${calls.length}`, title: "Planning", agent: input.agent.name, agentId: input.agent.agentId,
        sessionKind: "projectChat", projectId: project.id, workerSessionId: null,
        status: "running", progress: 0.5, summary: "Starting", updatedAt: new Date().toISOString(), accent: "cyan"
      };
    };
    services.projectDiscussionService = new ProjectDiscussionApplicationService({ projectService: services.projectService, launch: launchProjectChatSession });
    const created = await callApi({
      method: "POST",
      pathname: `/projects/${project.id}/sessions`,
      body: { agentId: planner.agentId, providerId: "codex-app-server", title: "Planning" },
      launchProjectChatSession,
      ...services
    });
    assert.equal(created.statusCode, 201);
    assert.equal(created.body.session.sessionKind, "projectChat");
    assert.equal(created.body.session.projectId, project.id);
    assert.equal(created.body.session.workerSessionId, null);

    services.store.upsertSession(created.body.session);
    services.store.bindSessionToProject(created.body.session.id, project.id);
    const reused = await callApi({
      method: "POST",
      pathname: `/projects/${project.id}/sessions`,
      body: { agentId: builder.agentId, providerId: "codex-app-server", title: "Duplicate" },
      launchProjectChatSession,
      ...services
    });
    assert.equal(reused.statusCode, 200);
    assert.equal(reused.body.session.id, created.body.session.id);
    assert.equal(reused.body.created, false);
    assert.deepEqual(calls.map((call) => call.agent.agentId), [planner.agentId]);
    assert.equal(calls[0].project.id, project.id);

    const reopened = await callApi({
      method: "POST",
      pathname: `/projects/${project.id}/sessions`,
      body: { agentId: outsider.agentId, providerId: "codex-app-server" },
      launchProjectChatSession,
      ...services
    });
    assert.equal(reopened.statusCode, 200);
    assert.equal(reopened.body.session.id, created.body.session.id);
    assert.equal(calls.length, 1);

    const invalidProvider = await callApi({
      method: "POST",
      pathname: `/projects/${project.id}/sessions`,
      body: { agentId: planner.agentId },
      launchProjectChatSession,
      ...services
    });
    assert.equal(invalidProvider.statusCode, 400);
    assert.equal(invalidProvider.body.code, "INVALID_INPUT");
    assert.equal(services.store.listSessionsByProject(project.id).filter(
      (session) => session.sessionKind === "projectChat"
    ).length, 1);
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("entity mutations publish provider-neutral refresh events", async () => {
  const services = await createServices();
  try {
    const project = await callApi({
      method: "POST", pathname: "/projects", body: { name: "事件目标" }, ...services
    });
    await callApi({
      method: "POST",
      pathname: "/worker-sessions",
      body: { projectId: project.body.id, title: "事件任务" },
      ...services
    });
    await callApi({ method: "POST", pathname: "/agents", body: { name: "事件Agent" }, ...services });

    assert.deepEqual(
      services.entityEvents.map((event) => event.type),
      ["ProjectChanged", "WorkerSessionChanged", "AgentChanged"]
    );
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("Skill deletion impact, confirmation permission, cascade response, and refresh events are explicit", async () => {
  const services = await createServices();
  try {
    const skill = services.store.createRegistrySkill({
      name: "Shared",
      sourceType: "local",
      source: services.directory
    });
    const first = services.store.createAgent({ name: "First" });
    const second = services.store.createAgent({ name: "Second" });
    services.store.setAgentRegistrySkills(first.agentId, [skill.skillId]);
    services.store.setAgentRegistrySkills(second.agentId, [skill.skillId]);

    const impact = await callApi({
      method: "GET",
      pathname: `/skills/${encodeURIComponent(skill.skillId)}/deletion-impact`,
      ...services
    });
    assert.equal(impact.statusCode, 200);
    assert.equal(impact.body.impact.affectedAgentCount, 2);
    assert.equal(impact.body.impact.canDelete, true);

    const unconfirmed = await callApi({
      method: "DELETE",
      pathname: `/skills/${encodeURIComponent(skill.skillId)}`,
      ...services
    });
    assert.equal(unconfirmed.statusCode, 403);
    assert.equal(unconfirmed.body.code, "SKILL_DELETE_CONFIRMATION_REQUIRED");
    assert.ok(services.store.getRegistrySkill(skill.skillId));

    const removed = await callApi({
      method: "DELETE",
      pathname: `/skills/${encodeURIComponent(skill.skillId)}`,
      headers: { "x-corptie-confirm-destructive-action": "delete-skill" },
      ...services
    });
    assert.equal(removed.statusCode, 200);
    assert.equal(removed.body.ok, true);
    assert.equal(removed.body.operation.status, "completed");
    assert.deepEqual(services.store.listRegistrySkillIdsForAgent(first.agentId), []);
    assert.deepEqual(services.store.listRegistrySkillIdsForAgent(second.agentId), []);
    assert.deepEqual(
      services.entityEvents.slice(-3).map((event) => event.type),
      ["SkillChanged", "AgentChanged", "AgentChanged"]
    );
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("Skill deletion HTTP failure returns audit operation and never reports success", async () => {
  const services = await createServices();
  try {
    const operation = {
      operationId: "skill-deletion:test",
      skillId: "skill:test",
      skillName: "Test",
      status: "cleanup_failed",
      cleanup: [{ kind: "runtime", path: "/runtime/skill:test", status: "failed" }]
    };
    const error = new Error("simulated cleanup failure");
    error.code = "SKILL_CLEANUP_FAILED";
    error.operation = operation;
    const failed = await callApi({
      method: "DELETE",
      pathname: "/skills/skill%3Atest",
      headers: { "x-corptie-confirm-destructive-action": "delete-skill" },
      ...services,
      skillRegistryService: {
        remove: async () => { throw error; }
      }
    });
    assert.equal(failed.statusCode, 500);
    assert.equal(failed.body.code, "SKILL_CLEANUP_FAILED");
    assert.equal(failed.body.operation.status, "cleanup_failed");
    assert.notEqual(failed.body.ok, true);
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("Project uniquely owns one Workspace without project roles", async () => {
  const services = await createServices();
  try {
    const repositoryRoot = join(services.directory, "repository");
    await mkdir(repositoryRoot);
    await execFileAsync("git", ["-C", repositoryRoot, "init"]);
    const snapshot = await createGitWorkspaceSnapshot(repositoryRoot);
    services.store.upsertGitWorkspaceSnapshot(snapshot);
    const repositoryId = snapshot.repository.id;
    const agent = await callApi({ method: "POST", pathname: "/agents", body: { name: "后端开发" }, ...services });
    const agentId = agent.body.agent.agentId;

    const a = await callApi({
      method: "POST", pathname: "/projects",
      body: {
        name: "目标A",
        workspaceId: services.store.getGitRepository(repositoryId).workspaceId,
      },
      ...services
    });
    assert.equal(a.statusCode, 201);
    assert.equal(a.body.workspaceId, services.store.getGitRepository(repositoryId).workspaceId);
    assert.equal("contributorAgentIds" in a.body, false);
    assert.equal("primaryAgentId" in a.body, false);

    const duplicate = await callApi({
      method: "POST", pathname: "/projects",
      body: {
        name: "目标B",
        workspaceId: a.body.workspaceId,
      },
      ...services
    });
    assert.equal(duplicate.statusCode, 409);
    assert.equal(duplicate.body.code, "WORKSPACE_ALREADY_BOUND");

    // 列出 Git 仓库（测试环境无仓库，返回空数组）
    const repos = await callApi({ method: "GET", pathname: "/repositories", ...services });
    assert.equal(repos.statusCode, 200);
    assert.ok(Array.isArray(repos.body.repositories));
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("POST /worker-sessions 挂 work + 依赖环 409", async () => {
  const services = await createServices();
  try {
    const project = await callApi({ method: "POST", pathname: "/projects", body: { name: "目标" }, ...services });
    const projectId = project.body.id;

    const itemA = await callApi({
      method: "POST",
      pathname: "/worker-sessions",
      body: { projectId, title: "A" },
      ...services
    });
    assert.equal(itemA.statusCode, 201);
    assert.equal(itemA.body.acceptanceAssessment, null);
    assert.equal(itemA.body.creationOrigin.originType, "session");
    assert.equal(services.store.getWorkerSessionCreationOrigin(itemA.body.id).originType, "session");

    const listed = await callApi({ method: "GET", pathname: "/worker-sessions", ...services });
    assert.equal(listed.statusCode, 200);
    assert.equal(listed.body.workerSessions[0].acceptanceAssessment, null);

    const itemB = await callApi({
      method: "POST",
      pathname: "/worker-sessions",
      body: { projectId, title: "B" },
      ...services
    });

    // A 依赖 B
    const dep = await callApi({
      method: "POST",
      pathname: `/worker-sessions/${itemA.body.id}/dependencies`,
      body: { targetWorkerSessionId: itemB.body.id },
      ...services
    });
    assert.equal(dep.statusCode, 201);

    // B 依赖 A → 环，409
    const cycle = await callApi({
      method: "POST",
      pathname: `/worker-sessions/${itemB.body.id}/dependencies`,
      body: { targetWorkerSessionId: itemA.body.id },
      ...services
    });
    assert.equal(cycle.statusCode, 409);
    assert.equal(cycle.body.code, "CYCLE_DETECTED");
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("Task revision HTTP atomically snapshots the previous problem definition", async () => {
  const services = await createServices();
  try {
    const contributor = services.store.createAgent({ name: "Evolving agent", role: "independentContributor" });
    const project = await services.projectService.createProject({
      name: "Evolving_project"
    });
    const task = await services.projectService.createWorkerSession({
      projectId: project.id,
      title: "First_problem"});
    services.store.createSession({
      id: task.id,
      title: task.title,
      sessionKind: "worker",
      projectId: project.id,
      workerSessionId: task.id
    });

    const revised = await callApi({
      method: "POST",
      desktop: true,
      pathname: `/sessions/${encodeURIComponent(task.id)}/revisions`,
      body: {
        expectedRevision: 1,
        createdBySessionId: task.id,
        next: {
          title: "Second_problem"},
        executionSummary: "The first problem is complete."
      },
      ...services
    });
    assert.equal(revised.statusCode, 201);
    assert.equal(Object.hasOwn(revised.body, "task"), false);
    assert.equal(revised.body.workerSession.id, task.id);
    assert.equal(revised.body.workerSession.title, "Second_problem");
    assert.equal(revised.body.workerSession.lifecycleState, "in_progress");
    assert.equal(revised.body.workerSession.revision, 2);
    assert.equal(revised.body.snapshot.title, "First_problem");
    assert.equal(revised.body.snapshot.version, 1);

    const snapshots = await callApi({
      method: "GET",
      pathname: `/worker-sessions/${encodeURIComponent(task.id)}/snapshots`,
      ...services
    });
    assert.equal(snapshots.statusCode, 200);
    assert.deepEqual(snapshots.body.snapshots.map((snapshot) => snapshot.id), [revised.body.snapshot.id]);

    const stale = await callApi({
      method: "POST",
      desktop: true,
      pathname: `/sessions/${encodeURIComponent(task.id)}/revisions`,
      body: {
        expectedRevision: 1,
        createdBySessionId: task.id,
        next: { title: "Stale_overwrite" }
      },
      ...services
    });
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.body.code, "TASK_REVISION_CONFLICT");
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("binding a valid Workspace is persisted and immediately visible to Task start validation", async () => {
  const services = await createServices();
  try {
    const repositoryId = registerRepository(services.store, "repository:immediate", "worktree:immediate-main");
    const agent = services.store.createAgent({
      name: "Immediate starter", role: "independentContributor", status: "available"
    });
    const project = await services.projectService.createProject({
      name: "Immediate_binding",
      workspaceId: services.store.getGitRepository(repositoryId).workspaceId,
    });
    const item = await services.projectService.createWorkerSession({
      projectId: project.id,
      title: "Bind_then_start",
      mainAgentId: agent.agentId
    });

    const rejectedBinding = await callApi({
      method: "PATCH",
      pathname: `/worker-sessions/${encodeURIComponent(item.id)}`,
      body: { mainWorkspaceId: repositoryId },
      ...services
    });
    assert.equal(rejectedBinding.statusCode, 400);
    assert.equal(rejectedBinding.body.code, "UNKNOWN_PATCH_FIELD");

    let observedRepositoryId = null;
    const started = await callApi({
      method: "POST",
      ...projectSessionStartRequest(services.store.getWorkerSession(item.id), agent.agentId, "codex-app-server", "immediate"),
      startProjectSession: async (input) => {
        assert.equal(input.assigneeAgentId, agent.agentId);
        assert.equal(Object.hasOwn(input, "agentId"), false);
        observedRepositoryId = services.store.getWorkerSessionWorkspaceContext(input.workerSessionId).repository.id;
        return {
          status: "ready", idempotentReplay: false,
          session: { id: "session:immediate" },
          receipt: { status: "ready", repositoryId: observedRepositoryId }
        };
      },
      ...services
    });
    assert.equal(started.statusCode, 201);
    assert.equal(observedRepositoryId, repositoryId);
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("passing acceptance evidence does not enable completion", async () => {
  const services = await createServices();
  try {
    const project = await callApi({
      method: "POST", pathname: "/projects", body: { name: "验收目标" }, ...services
    });
    const created = await callApi({
      method: "POST",
      pathname: "/worker-sessions",
      body: {
        projectId: project.body.id,
        title: "验收任务"},
      ...services
    });
    assert.equal(created.statusCode, 201);
    assert.equal(created.body.session.workerSessionId, created.body.id);
    await callApi({
      method: "PATCH",
      pathname: `/worker-sessions/${created.body.id}`,
      body: { lifecycleState: "in_progress" },
      ...services
    });

    const rejectedCompletion = await callApi({
      method: "PATCH",
      pathname: `/worker-sessions/${created.body.id}`,
      body: { lifecycleState: "done" },
      ...services
    });
    assert.equal(rejectedCompletion.statusCode, 403);
    assert.equal(rejectedCompletion.body.code, "TASK_COMPLETION_INTENT_REQUIRED");
    assert.equal(
      services.store.listWorkerSessionCompletionOperations(created.body.id)[0].callSurface,
      "macos_task_patch"
    );

    const assessed = await callApi({
      method: "PUT",
      pathname: `/worker-sessions/${created.body.id}/acceptance-assessment`,
      body: {
        sourceSessionId: created.body.session.id,
        results: [
          {
            criterion: "Tests pass",
            verdict: "passed",
            evidence: [{ summary: "Backend tests passed", reference: "npm test" }]
          },
          {
            criterion: "App starts",
            verdict: "passed",
            evidence: [{ summary: "Development processes healthy", reference: "dev-rebuild-restart" }]
          }
        ]
      },
      ...services
    });
    assert.equal(assessed.statusCode, 200);
    assert.equal(assessed.body.lifecycleState, "in_progress");
    assert.equal(assessed.body.completionSuggestion.recommended, true);
    assert.equal(assessed.body.completionSuggestion.results.length, 2);

    const rejectedByUser = await callApi({
      method: "POST",
      pathname: `/worker-sessions/${created.body.id}/reject-acceptance`,
      body: { rejected: true },
      ...services
    });
    assert.equal(rejectedByUser.statusCode, 200);
    assert.equal(rejectedByUser.body.lifecycleState, "in_progress");
    assert.equal(rejectedByUser.body.acceptanceAssessment.status, "rejected");
    assert.equal(rejectedByUser.body.completionSuggestion, null);

    const repeatedRejection = await callApi({
      method: "POST",
      pathname: `/worker-sessions/${created.body.id}/reject-acceptance`,
      body: { rejected: true },
      ...services
    });
    assert.equal(repeatedRejection.statusCode, 200);
    assert.equal(repeatedRejection.body.acceptanceAssessment.status, "rejected");
    assert.equal(
      repeatedRejection.body.acceptanceAssessment.rejectedAt,
      rejectedByUser.body.acceptanceAssessment.rejectedAt
    );
    assert.equal(repeatedRejection.body.completionSuggestion, null);

    const rejectedUnknownField = await callApi({
      method: "POST",
      pathname: `/worker-sessions/${created.body.id}/reject-acceptance`,
      body: { rejected: true, unexpected: true },
      ...services
    });
    assert.equal(rejectedUnknownField.statusCode, 400);
    assert.equal(rejectedUnknownField.body.code, "INVALID_INPUT");

    const reassessed = await callApi({
      method: "PUT",
      pathname: `/worker-sessions/${created.body.id}/acceptance-assessment`,
      body: {
        sourceSessionId: created.body.session.id,
        results: [
          {
            criterion: "Tests pass",
            verdict: "passed",
            evidence: [{ summary: "Backend tests passed", reference: "npm test" }]
          },
          {
            criterion: "App starts",
            verdict: "passed",
            evidence: [{ summary: "Development processes healthy", reference: "dev-rebuild-restart" }]
          }
        ]
      },
      ...services
    });
    assert.equal(reassessed.statusCode, 200);
    assert.equal(reassessed.body.completionSuggestion.recommended, true);

    await assertRetiredCompletionRoutes(services,created.body.id);
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("obsolete completion routes reject requests without automatic proof", async () => {
  const services = await createServices();
  try {
    const project = await callApi({
      method: "POST", pathname: "/projects", body: { name: "人工裁决目标" }, ...services
    });
    const created = await callApi({
      method: "POST",
      pathname: "/worker-sessions",
      body: {
        projectId: project.body.id,
        title: "人工确认任务"},
      ...services
    });
    await callApi({
      method: "PATCH",
      pathname: `/worker-sessions/${created.body.id}`,
      body: { lifecycleState: "in_progress" },
      ...services
    });

    await assertRetiredCompletionRoutes(services,created.body.id);
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("obsolete completion routes reject requests after automated acceptance fails", async () => {
  const services = await createServices();
  try {
    const project = await callApi({
      method: "POST", pathname: "/projects", body: { name: "未通过后人工裁决目标" }, ...services
    });
    const created = await callApi({
      method: "POST",
      pathname: "/worker-sessions",
      body: {
        projectId: project.body.id,
        title: "未通过后人工确认任务"},
      ...services
    });
    assert.equal(created.statusCode, 201);
    assert.equal(created.body.session.workerSessionId, created.body.id);
    await callApi({
      method: "PATCH",
      pathname: `/worker-sessions/${created.body.id}`,
      body: { lifecycleState: "in_progress" },
      ...services
    });

    const assessed = await callApi({
      method: "PUT",
      pathname: `/worker-sessions/${created.body.id}/acceptance-assessment`,
      body: {
        sourceSessionId: created.body.session.id,
        results: [{
          criterion: "Tests pass",
          verdict: "failed",
          evidence: [{ summary: "A test failed", reference: "npm test" }]
        }]
      },
      ...services
    });
    assert.equal(assessed.statusCode, 200);
    assert.equal(assessed.body.acceptanceAssessment.status, "not_proven");
    assert.equal(assessed.body.completionSuggestion, null);

    await assertRetiredCompletionRoutes(services,created.body.id);
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("multiple Sessions can contribute evidence without any Session lifecycle proving acceptance", async () => {
  const services = await createServices();
  try {
    const project = await callApi({
      method: "POST", pathname: "/projects", body: { name: "联合验收目标" }, ...services
    });
    const created = await callApi({
      method: "POST",
      pathname: "/worker-sessions",
      body: {
        projectId: project.body.id,
        title: "联合验收任务"},
      ...services
    });

    assert.equal(created.statusCode, 201);
    const implementation = await callApi({
      method: "POST", pathname: "/worker-sessions",
      body: { projectId: project.body.id, title: "实现任务" }, ...services
    });
    assert.equal(implementation.statusCode, 201);
    const implementationId = implementation.body.session.id;
    const verificationId = created.body.session.id;
    assert.notEqual(implementationId, verificationId);
    assert.throws(() => services.store.bindSessionToWorkerSession(implementationId, created.body.id, project.body.id),
      { code: "SESSION_BINDING_CHANGED" });

    const beforeAssessment = await callApi({
      method: "GET", pathname: `/worker-sessions/${created.body.id}`, ...services
    });
    assert.equal(beforeAssessment.body.completionSuggestion, null);

    const failed = await callApi({
      method: "PUT",
      pathname: `/worker-sessions/${created.body.id}/acceptance-assessment`,
      body: {
        sourceSessionId: verificationId,
        results: [
          {
            criterion: "Implementation verified",
            verdict: "passed",
            evidence: [{ summary: "Session A produced the implementation", reference: implementationId }]
          },
          { criterion: "Runtime verified", verdict: "unknown", evidence: [] }
        ]
      },
      ...services
    });
    assert.equal(failed.statusCode, 200);
    assert.equal(failed.body.acceptanceAssessment.status, "not_proven");
    assert.equal(failed.body.completionSuggestion, null);

    const passed = await callApi({
      method: "PUT",
      pathname: `/worker-sessions/${created.body.id}/acceptance-assessment`,
      body: {
        sourceSessionId: verificationId,
        results: [
          {
            criterion: "Implementation verified",
            verdict: "passed",
            evidence: [{ summary: "Session A produced the implementation", reference: implementationId }]
          },
          {
            criterion: "Runtime verified",
            verdict: "passed",
            evidence: [{ summary: "Session B verified the runtime", reference: verificationId }]
          }
        ]
      },
      ...services
    });
    assert.equal(passed.statusCode, 200);
    assert.equal(passed.body.lifecycleState, "in_progress");
    assert.equal(passed.body.completionSuggestion.recommended, true);
    assert.deepEqual(
      passed.body.completionSuggestion.results.map((result) => result.evidence[0].reference),
      [implementationId, verificationId]
    );
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("GET /memories + GET /hub/search 走通", async () => {
  const services = await createServices();
  try {
    services.store.createAgent({ id: "a1", name: "Memory Agent" });
    services.store.createMemory({
      ownerType: "agent",
      ownerId: "a1",
      kind: "procedure",
      content: "git commit 流程"
    });

    const memories = await callApi({
      method: "GET",
      pathname: "/memories",
      search: "?ownerType=agent&ownerId=a1",
      ...services
    });
    assert.equal(memories.statusCode, 200);
    assert.equal(memories.body.memories.length, 1);

    const search = await callApi({
      method: "GET",
      pathname: "/hub/search",
      search: "?intent=git%20commit&agentId=a1",
      ...services
    });
    assert.equal(search.statusCode, 200);
    assert.equal(search.body.found, true);
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("GET /collaboration/route 真正可达（修复死代码）", async () => {
  const services = await createServices();
  try {
    services.router.registerAgent({ agentId: "a1", capabilityTags: ["backend"], availability: "idle" });

    const route = await callApi({
      method: "GET",
      pathname: "/collaboration/route",
      search: "?capabilities=backend",
      ...services
    });
    assert.equal(route.statusCode, 200);
    assert.equal(route.body.candidates.length, 1);
    assert.equal(route.body.candidates[0].candidate.entry_id, "a1");
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("POST /memories 缺字段 → 400（不再撞 NOT NULL）", async () => {
  const services = await createServices();
  try {
    services.store.createAgent({ id: "a1", name: "Memory Agent" });
    const missing = await callApi({
      method: "POST",
      pathname: "/memories",
      body: { ownerType: "agent", kind: "fact" }, // 缺 ownerId / content
      ...services
    });
    assert.equal(missing.statusCode, 400);
    assert.equal(missing.body.code, "INVALID_INPUT");

    const ok = await callApi({
      method: "POST",
      pathname: "/memories",
      body: { ownerType: "agent", ownerId: "a1", kind: "fact", content: "手动记录" },
      ...services
    });
    assert.equal(ok.statusCode, 201);
    assert.equal(ok.body.owner_type, "agent");
    assert.equal(ok.body.source_type, "user");
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("POST /memories/extract 从 Session 提炼记忆（主路径）", async () => {
  const services = await createServices();
  try {
    const agent = services.store.createAgent({ id: "a1", name: "Memory agent", role: "independentContributor" });
    services.store.createProject({ id: "o1", name: "Project" });
    services.store.createWorkerSession({ id: "session:memory", projectId: "o1", title: "Task" });
    services.store.createSession({
      id: "session:memory", title: "t", provider: "codex-app-server", status: "complete",
      projectId: "o1", workerSessionId: "session:memory", agentId: "a1"
    });
    services.store.appendSessionEvent({ eventId: "e1", sessionId: "session:memory", type: "tool_call", payload: { text: "git commit 流程" } });
    services.store.upsertTimelineItemProjection("session:memory", { id: "input", type: "userMessage", text: "以后提交前先运行测试" });
    services.store.appendSessionEvent({ eventId: "e2", sessionId: "session:memory", type: "SessionUserMessageCreated",
      source: { type: "desktop" }, producer: "user", payload: { message: { id: "input", text: "以后提交前先运行测试" } } });
    services.memoryExtractor.classifyMany = async (events) => events.map((event) => ({
      retention: { basis: "personal_preference", evidenceIndex: 0 },
      eventSequence: event.sequence, evidence: event.text, content: event.text,
      kind: "preference", scope: "workerSession", scopeRationale: "Task preference",
      rationale: "User preference", confidence: 0.8, conflict: false, primaryTopic: "programming"
    }));

    const extract = await callApi({
      method: "POST",
      pathname: "/memories/extract",
      body: { sessionId: "session:memory", projectId: "o1", workerSessionId: "session:memory", agentId: "a1" },
      ...services
    });
    assert.equal(extract.statusCode, 201);
    assert.equal(extract.body.memories.length, 1);
    assert.equal(extract.body.memories[0].kind, "preference");
    assert.equal(extract.body.memories[0].owner_type, "workerSession");
    assert.equal(extract.body.memories[0].owner_id, "session:memory");

    const linked = await callApi({ method: "GET", pathname: "/memories",
      search: "?sourceSessionId=session%3Amemory&sourceItemId=input", ...services });
    assert.equal(linked.statusCode, 200);
    assert.deepEqual(linked.body.memories.map(m => m.id), [extract.body.memories[0].id]);
    const missing = await callApi({ method: "GET", pathname: "/memories",
      search: "?sourceSessionId=session%3Amemory&sourceItemId=absent", ...services });
    assert.equal(missing.statusCode, 404);
    const incomplete = await callApi({ method: "GET", pathname: "/memories", search: "?sourceItemId=input", ...services });
    assert.equal(incomplete.statusCode, 400);
    const backfill = await callApi({
      method: "POST", pathname: "/memories/backfill",
      body: { sessionId: "session:memory", maxEvents: 1 }, ...services
    });
    assert.equal(backfill.statusCode, 200);
    assert.equal(backfill.body.scannedEvents, 2);
    assert.equal(backfill.body.nextSequence, 2);
    assert.equal(backfill.body.hasMore, false);
    assert.equal(backfill.body.createdCount, 0);
    const backfillNext = await callApi({
      method: "POST", pathname: "/memories/backfill",
      body: { sessionId: "session:memory", maxEvents: 1 }, ...services
    });
    assert.equal(backfillNext.body.nextSequence, 2);
    assert.equal(backfillNext.body.hasMore, false);
    const invalidBackfill = await callApi({
      method: "POST", pathname: "/memories/backfill",
      body: { sessionId: "session:memory", maxEvents: 1001 }, ...services
    });
    assert.equal(invalidBackfill.statusCode, 400);

    // 缺 sessionId → 400
    const bad = await callApi({ method: "POST", pathname: "/memories/extract", body: {}, ...services });
    assert.equal(bad.statusCode, 400);
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("Task memory HTTP lifecycle validates start, source binding, unknown fields, and isolation", async () => {
  const services = await createServices();
  try {
    const agent = services.store.createAgent({ id: "agent:http", name: "HTTP memory agent", role: "independentContributor" });
    services.store.createProject({
      id: "work:memory-http", name: "Memory_HTTP"
    });
    for (const id of ["session:http-one", "session:http-two"]) {
      services.store.createWorkerSession({ id, projectId: "work:memory-http", title: id.replace(":", "_") });
    }

    const unscoped = await callApi({ method: "GET", pathname: "/memories", ...services });
    assert.equal(unscoped.statusCode, 400);
    assert.equal(unscoped.body.code, "INVALID_INPUT");
    const beforeStart = await callApi({
      method: "GET",
      pathname: "/memories",
      search: "?ownerType=workerSession&ownerId=session%3Ahttp-one",
      ...services
    });
    assert.equal(beforeStart.statusCode, 200);
    assert.deepEqual(beforeStart.body.memories, []);

    services.store.createSession({
      id: "session:http-one", title: "one", provider: "codex-app-server", status: "running",
      projectId: "work:memory-http", workerSessionId: "session:http-one", agentId: "agent:http"
    });
    services.store.createSession({
      id: "session:http-two", title: "two", provider: "codex-app-server", status: "running",
      projectId: "work:memory-http", workerSessionId: "session:http-two", agentId: "agent:http"
    });

    const created = await callApi({
      method: "POST",
      pathname: "/memories",
      body: {
        ownerType: "workerSession",
        ownerId: "session:http-one",
        kind: "fact",
        content: "Actual progress context",
        sourceSessionId: "session:http-one"
      },
      ...services
    });
    assert.equal(created.statusCode, 201);
    assert.equal(created.body.worker_session_id, "session:http-one");

    const crossBound = await callApi({
      method: "POST",
      pathname: "/memories",
      body: {
        ownerType: "workerSession",
        ownerId: "session:http-two",
        kind: "fact",
        content: "must fail",
        sourceSessionId: "session:http-one"
      },
      ...services
    });
    assert.equal(crossBound.statusCode, 400);
    assert.equal(crossBound.body.code, "INVALID_MEMORY_SOURCE_SESSION");

    const unknown = await callApi({
      method: "POST",
      pathname: "/memories",
      body: {
        ownerType: "workerSession",
        ownerId: "session:http-one",
        kind: "fact",
        content: "must fail",
        sourceSessionId: "session:http-one",
        templateMemory: true
      },
      ...services
    });
    assert.equal(unknown.statusCode, 400);
    assert.equal(unknown.body.code, "INVALID_INPUT");

    const one = await callApi({
      method: "GET", pathname: "/memories",
      search: "?ownerType=workerSession&ownerId=session%3Ahttp-one", ...services
    });
    const two = await callApi({
      method: "GET", pathname: "/memories",
      search: "?ownerType=workerSession&ownerId=session%3Ahttp-two", ...services
    });
    assert.equal(one.body.memories.length, 1);
    assert.deepEqual(two.body.memories, []);
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("Memory Inspector HTTP supports global audit, tag update, revoke, and rollback without physical delete", async () => {
  const services = await createServices();
  try {
    services.store.createAgent({ id: "agent:reader", name: "Reader" });
    const created = await callApi({
      method: "POST", pathname: "/memories",
      body: { ownerType: "global", ownerId: "user:local", kind: "preference",
        content: "Keep this auditable", tags: ["initial"] },
      ...services
    });
    assert.equal(created.statusCode, 201);
    assert.equal(created.body.owner_type, "global");
    const memoryId = created.body.id;
    const encoded = encodeURIComponent(memoryId);
    const global = await callApi({
      method: "GET", pathname: "/memories", search: "?global=true&includeRevoked=true", ...services
    });
    assert.equal(global.statusCode, 200);
    assert.ok(global.body.memories.some((memory) => memory.id === memoryId && memory.trustLevel === "trusted"));

    const updated = await callApi({
      method: "PATCH", pathname: `/memories/${encoded}`, body: { tags: ["edited", "audit"] }, ...services
    });
    assert.equal(updated.statusCode, 200);
    assert.deepEqual(updated.body.memory.tags, ["edited", "audit"]);
    const audit = await callApi({
      method: "GET", pathname: "/memory-audit", search: `?memoryId=${encoded}`, ...services
    });
    const updateAudit = audit.body.audit.find((entry) => entry.action === "update");
    assert.ok(updateAudit);

    const recalled = await callApi({
      method: "GET", pathname: "/memory-recall",
      search: "?agentId=agent%3Areader&intent=auditable", ...services
    });
    assert.equal(recalled.statusCode, 200);
    assert.deepEqual(recalled.body.memories.map((memory) => memory.id), [memoryId]);

    const revoked = await callApi({
      method: "POST", pathname: `/memories/${encoded}/revoke`, body: { reason: "test revoke" }, ...services
    });
    assert.equal(revoked.statusCode, 200);
    assert.ok(revoked.body.memory.revokedAt);
    assert.ok(services.store.getMemory(memoryId), "revoke must preserve the physical record");
    const afterRevokeRecall = await callApi({
      method: "GET", pathname: "/memory-recall",
      search: "?agentId=agent%3Areader&intent=auditable", ...services
    });
    assert.deepEqual(afterRevokeRecall.body.memories, []);

    const restored = await callApi({
      method: "POST", pathname: `/memories/${encoded}/restore`, body: { reason: "test enable" }, ...services
    });
    assert.equal(restored.statusCode, 200);
    assert.equal(restored.body.memory.revokedAt, null);
    const afterRestoreRecall = await callApi({
      method: "GET", pathname: "/memory-recall",
      search: "?agentId=agent%3Areader&intent=auditable", ...services
    });
    assert.deepEqual(afterRestoreRecall.body.memories.map((memory) => memory.id), [memoryId]);
    assert.ok(services.store.listMemoryAudit({ memoryId }).some((entry) => entry.action === "restore"));

    const rollback = await callApi({
      method: "POST", pathname: `/memory-audit/${encodeURIComponent(updateAudit.id)}/rollback`, body: {}, ...services
    });
    assert.equal(rollback.statusCode, 200);
    assert.deepEqual(rollback.body.memory.tags, ["initial"]);
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("Memory Hit API returns only unique accepted memories for a Session", async () => {
  const services = await createServices();
  try {
    const agent = services.store.createAgent({ name: "Memory Hit Agent" });
    const sessionId = "session:memory-hit-http";
    services.store.createSession({ id: sessionId, title: "Memory Hit", provider: "codex-app-server",
      status: "running", sessionKind: "assistantChat", agentId: agent.agentId });
    const selected = services.store.createMemory({ ownerType: "global", ownerId: "user:local",
      kind: "preference", content: "Keep concise", sourceType: "user", trustLevel: "trusted" });
    const candidate = services.store.createMemory({ ownerType: "global", ownerId: "user:local",
      kind: "fact", content: "Not selected", sourceType: "user", trustLevel: "trusted" });
    for (let index = 0; index < 3; index += 1) {
      const audit = services.store.createMemoryRecallAudit({ sessionId, phase: "turn",
        mode: "lightweight", reason: "test", candidateIds: [selected.id, candidate.id],
        selectedIds: [selected.id], diagnostics: { selectedEntries: [{ id: selected.id,
          kind: "preference", content: "Keep concise", ownerType: "global",
          ownerId: "user:local", snapshotAtRecall: true }] } });
      services.store.updateMemoryRecallAuditInjection(audit.id,
        index === 2 ? "provider_rejected" : "provider_accepted");
    }
    const result = await callApi({ method: "GET", pathname: "/memory-hit",
      search: `?sessionId=${encodeURIComponent(sessionId)}`, ...services });
    assert.equal(result.statusCode, 200);
    assert.deepEqual(result.body.hits.map((hit) => hit.id), [selected.id]);
    assert.equal(result.body.hits[0].content, "Keep concise");
    const missing = await callApi({ method: "GET", pathname: "/memory-hit",
      search: "?sessionId=session%3Amissing", ...services });
    assert.equal(missing.statusCode, 404);
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("Memory center merges only trusted memories in the same scope and keeps rollback evidence", async () => {
  const services = await createServices();
  try {
    const first = services.store.createMemory({ ownerType: "global", ownerId: "user:local",
      kind: "preference", content: "Prefer concise answers", sourceType: "user", trustLevel: "trusted" });
    const second = services.store.createMemory({ ownerType: "global", ownerId: "user:local",
      kind: "preference", content: "Prefer Chinese answers", sourceType: "user", trustLevel: "trusted" });
    const result = await callApi({ method: "POST", pathname: "/memories/consolidate",
      body: { memoryIds: [first.id, second.id], content: "Prefer concise Chinese answers" }, ...services });
    assert.equal(result.statusCode, 201, JSON.stringify(result.body));
    assert.equal(result.body.memory.ownerType, "global");
    assert.equal(result.body.memory.content, "Prefer concise Chinese answers");
    assert.equal(services.store.getMemory(first.id).promotion_status, "superseded");
    assert.ok(services.store.listMemoryAudit({ memoryId: result.body.memory.id })
      .some((entry) => entry.action === "consolidate"));
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("Memory candidate review API publishes confirmed content to startup recall", async () => {
  const services = await createServices();
  try {
    services.store.createAgent({ id: "agent:reviewer", name: "Reviewer" });
    const candidate = services.store.createMemory({ ownerType: "agent", ownerId: "agent:reviewer", kind: "fact",
      content: "Unreviewed fact", sourceType: "extracted", promotionStatus: "candidate", trustLevel: "untrusted" });
    const encoded = encodeURIComponent(candidate.id);
    const before = await callApi({ method: "GET", pathname: "/memory-recall",
      search: "?phase=startup&agentId=agent%3Areviewer&intent=Verified%20fact", ...services });
    assert.equal(before.body.memories.length, 0);
    const confirmed = await callApi({ method: "POST", pathname: `/memories/${encoded}/confirm`,
      body: { content: "Verified fact", expectedVersion: 1 }, ...services });
    assert.equal(confirmed.statusCode, 200);
    assert.equal(confirmed.body.memory.content, "Verified fact");
    const after = await callApi({ method: "GET", pathname: "/memory-recall",
      search: "?phase=startup&agentId=agent%3Areviewer&intent=Verified%20fact", ...services });
    assert.deepEqual(after.body.memories.map((item) => item.id), [candidate.id]);
    const stale = await callApi({ method: "POST", pathname: `/memories/${encoded}/confirm`,
      body: { expectedVersion: 1 }, ...services });
    assert.equal(stale.statusCode, 409);
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("GET /agents has no seeded role or role type", async () => {
  const services = await createServices();
  try {
    const initial = await callApi({ method: "GET", pathname: "/agents", ...services });
    assert.deepEqual(initial.body.agents, []);
    const role = services.store.createAgent({ name: "Corptie" });
    const agents = await callApi({ method: "GET", pathname: "/agents", ...services });
    assert.equal(agents.statusCode, 200);
    assert.equal(agents.body.agents[0].agentId, role.agentId);
    assert.match(role.agentId, /^agent:.+$/);
    for (const field of ["role", "agentKind", "roleKind"]) assert.ok(!(field in agents.body.agents[0]));
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("GET /agents returns the authoritative default title suggestion for each Agent", async () => {
  const services = await createServices();
  try {
    const role = services.store.createAgent({ name: "Corptie" });
    const agents = await callApi({
      method: "GET",
      pathname: "/agents",
      suggestAgentSessionTitle: (agent) => `${agent.name}_Session_2`,
      ...services
    });
    assert.equal(agents.statusCode, 200);
    assert.equal(
      agents.body.agents.find((agent) => agent.agentId === role.agentId).suggestedSessionTitle,
      "Corptie_Session_2"
    );
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("a role named Corptie can edit its configuration and be deleted", async () => {
  const services = await createServices();
  try {
    const role = services.store.createAgent({ name: "Corptie" });
    const pathname = `/agents/${encodeURIComponent(role.agentId)}`;
    const changed = await callApi({ method: "PATCH", pathname, ...services,
      body: { name: "我的Corptie", description: "changed", systemPrompt: "Write tests", skillIds: [] } });
    assert.equal(changed.statusCode, 200);
    assert.equal(changed.body.agent.name, "我的Corptie");
    assert.equal(changed.body.agent.systemPrompt, "Write tests");
    assert.equal(changed.body.agent.description, "changed");
    const deleted = await callApi({ method: "DELETE", pathname, ...services });
    assert.equal(deleted.statusCode, 200);
    assert.equal(services.store.getAgent(role.agentId), null);
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("POST /assistant/chat directs Project creation to the project form", async () => {
  const services = await createServices();
  try {
    const chat = await callApi({
      method: "POST",
      pathname: "/assistant/chat",
      body: { content: "建目标 重构 Corptie" },
      ...services
    });
    assert.equal(chat.statusCode, 200, JSON.stringify(chat.body));
    assert.equal(chat.body.messages.length, 2);
    assert.match(chat.body.messages[1].content, /新建项目/);
    assert.doesNotMatch(chat.body.messages[1].content, /Contributor|BOT/);
    assert.equal(services.store.listProjects().length, 0);

    // 缺 content → 400
    const bad = await callApi({ method: "POST", pathname: "/assistant/chat", body: {}, ...services });
    assert.equal(bad.statusCode, 400);
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("POST /agents creates a unified Agent without a role", async () => {
  const services = await createServices();
  try {
    const created = await callApi({
      method: "POST",
      pathname: "/agents",
      body: { name: "后端开发" },
      ...services
    });
    assert.equal(created.statusCode, 201);
    assert.equal(created.body.agent.name, "后端开发");
    assert.equal(Object.hasOwn(created.body.agent, "role"), false);
    assert.equal(Object.hasOwn(created.body.agent, "provider"), false);

    // 缺 name → 400
    const bad = await callApi({ method: "POST", pathname: "/agents", body: {}, ...services });
    assert.equal(bad.statusCode, 400);

    const missingIdempotencyKey = await callApi({
      method: "POST",
      pathname: "/agents",
      body: { name: "无业务请求标识" },
      headers: { "idempotency-key": "" },
      ...services
    });
    assert.equal(missingIdempotencyKey.statusCode, 400);
    assert.equal(missingIdempotencyKey.body.code, "IDEMPOTENCY_KEY_REQUIRED");
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("POST /agents deduplicates a repeated or concurrent business request", async () => {
  const services = await createServices();
  const auditEntries = [];
  try {
    const request = {
      method: "POST",
      pathname: "/agents",
      body: {
        name: "影音资源寻找专家",
        role: "assistant",
        description: "查找合法资源",
        capabilities: ["资源检索"]
      },
      headers: {
        "idempotency-key": "agent-form-42",
        "x-request-id": "request-42",
        "x-corptie-device-id": "device-local-1"
      },
      auditLog: (entry) => auditEntries.push(entry),
      ...services
    };

    const [first, concurrentReplay] = await Promise.all([
      callApi(request),
      callApi({
        ...request,
        headers: { ...request.headers, "x-request-id": "request-43" }
      })
    ]);
    const networkRetry = await callApi({
      ...request,
      headers: { ...request.headers, "x-request-id": "request-44" }
    });

    assert.deepEqual([first.statusCode, concurrentReplay.statusCode].sort(), [200, 201]);
    assert.equal(networkRetry.statusCode, 200);
    assert.equal(first.body.agent.agentId, concurrentReplay.body.agent.agentId);
    assert.equal(networkRetry.body.agent.agentId, first.body.agent.agentId);
    assert.equal(services.store.listAgents().filter((agent) => agent.name === "影音资源寻找专家").length, 1);
    assert.equal(auditEntries.filter((entry) => entry.outcome === "created").length, 1);
    assert.equal(auditEntries.filter((entry) => entry.outcome === "replayed").length, 2);
    assert.ok(auditEntries.every((entry) => entry.deviceId === "device-local-1"));
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("POST /agents rejects reuse of an idempotency key with different parameters", async () => {
  const services = await createServices();
  try {
    const headers = { "idempotency-key": "agent-form-conflict", "x-request-id": "request-a" };
    const first = await callApi({
      method: "POST", pathname: "/agents", body: { name: "First" }, headers, ...services
    });
    const conflict = await callApi({
      method: "POST",
      pathname: "/agents",
      body: { name: "Second" },
      headers: { ...headers, "x-request-id": "request-b" },
      ...services
    });

    assert.equal(first.statusCode, 201);
    assert.equal(conflict.statusCode, 409);
    assert.equal(conflict.body.code, "IDEMPOTENCY_CONFLICT");
    assert.equal(services.store.listAgents().filter((agent) => ["First", "Second"].includes(agent.name)).length, 1);
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("Agent API atomically persists and returns Skill assignments", async () => {
  const services = await createServices();
  try {
    const skill = services.store.createRegistrySkill({
      name: "investrace",
      description: "Investment workflow",
      sourceType: "local",
      source: services.directory,
      manifestName: "investrace"
    });
    const created = await callApi({
      method: "POST",
      pathname: "/agents",
      body: { name: "Investor", provider: "codex-app-server", skillIds: [skill.skillId] },
      ...services
    });
    assert.equal(created.statusCode, 201);
    assert.deepEqual(created.body.agent.skillIds, [skill.skillId]);

    const listed = await callApi({ method: "GET", pathname: "/agents", ...services });
    assert.deepEqual(
      listed.body.agents.find((agent) => agent.agentId === created.body.agent.agentId).skillIds,
      [skill.skillId]
    );

    const invalid = await callApi({
      method: "PATCH",
      pathname: `/agents/${encodeURIComponent(created.body.agent.agentId)}`,
      body: { name: "ShouldNotPersist", skillIds: ["skill:missing"] },
      ...services
    });
    assert.equal(invalid.statusCode, 404);
    assert.equal(services.store.getAgent(created.body.agent.agentId).name, "Investor");
    assert.deepEqual(
      services.store.listRegistrySkillIdsForAgent(created.body.agent.agentId),
      [skill.skillId]
    );
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("POST /agents gives every Agent an isolated default workspace", async () => {
  const services = await createServices();
  try {
    const first = await callApi({
      method: "POST",
      pathname: "/agents",
      body: { name: "Agent一" },
      ...services
    });
    const second = await callApi({
      method: "POST",
      pathname: "/agents",
      body: { name: "Agent二" },
      ...services
    });

    assert.equal(first.statusCode, 201);
    assert.equal(second.statusCode, 201);
    assert.notEqual(first.body.agent.workDir, second.body.agent.workDir);

  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("legacy Session creation rejects Task startup fields while any Agent can create a chat Session", async () => {
  const services = await createServices();
  try {
    const project = await callApi({
      method: "POST", pathname: "/projects", body: { name: "目标" }, ...services
    });
    const task = await callApi({
      method: "POST",
      pathname: "/worker-sessions",
      body: { projectId: project.body.id, title: "任务" },
      ...services
    });
    const assistantAsWorker = await callApi({
      ...services,
      method: "POST",
      pathname: "/sessions",
      body: { workerSessionId: task.body.id, agentId: "assistant" },
      launchSession: async () => { throw new Error("must not launch"); }
    });
    assert.equal(assistantAsWorker.statusCode, 400);
    assert.equal(assistantAsWorker.body.code, "UNKNOWN_START_FIELD");

    const contributor = await callApi({
      method: "POST", pathname: "/agents", body: { name: "贡献者" }, ...services
    });
    let launchedAgentId = null;
    const contributorAsAssistant = await callApi({
      ...services,
      method: "POST",
      pathname: `/agents/${contributor.body.agent.agentId}/sessions`,
      body: { providerId: "codex-app-server" },
      launchAgentSession: async ({ agent }) => {
        launchedAgentId = agent.agentId;
        return { id: "session:chat", agentId: agent.agentId, sessionKind: "assistantChat" };
      }
    });
    assert.equal(contributorAsAssistant.statusCode, 201);
    assert.equal(launchedAgentId, contributor.body.agent.agentId);
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("Task creation atomically persists the selected Agent and launches its Session", async () => {
  const services = await createServices();
  try {
    const performance = [];
    const agent = services.store.createAgent({
      name: "Selected contributor",
      role: "independentContributor",
      status: "available"
    });
    const project = await services.projectService.createProject({
      name: "Explicit_execution_mode",
    });
    let launchCount = 0;
    const launchSession = async ({ agent: launchedAgent, task, observePerformance }) => {
      launchCount += 1;
      assert.equal(launchedAgent.agentId, agent.agentId);
      assert.equal(task.role_id, agent.agentId);
      observePerformance("workspacePrepareMs", 12.34);
      observePerformance("providerSessionCreateMs", 56.78);
      services.store.upsertSession({
        id: task.id,
        title: task.title,
        agent: launchedAgent.name,
        agentId: launchedAgent.agentId,
        provider: "test-provider",
        status: "running",
        sessionKind: "worker",
        projectId: task.project_id,
        workerSessionId: task.id
      });
      return services.store.getSession(task.id);
    };

    const created = await callApi({
      method: "POST",
      pathname: "/worker-sessions",
      body: {
        projectId: project.id,
        title: "Createonce",
        mainAgentId: agent.agentId
      },
      launchSession,
      observeWorkerSessionPerformance: (measurement) => performance.push(measurement),
      ...services
    });

    assert.equal(created.statusCode, 201);
    assert.equal(created.body.mainAgentId, agent.agentId);
    assert.equal(launchCount, 1);
    const running = services.store.getWorkerSession(created.body.id);
    assert.equal(running.role_id, agent.agentId);
    assert.equal(running.execution_status, "running");
    assert.equal(running.legacy_session_id, created.body.session.id);
    assert.equal(services.store.listWorkerSessionsByProject(project.id).length, 1);
    assert.deepEqual(performance.map((measurement) => measurement.operation), ["workerSession.create"]);
    assert.equal(performance[0].outcome, "succeeded");
    assert.equal(performance[0].workerSessionId, created.body.id);
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("execution failure is explicit and retrying the existing Task does not create another item", async () => {
  const services = await createServices();
  try {
    const performance = [];
    const agent = services.store.createAgent({ name: "Retry contributor" });
    const project = await services.projectService.createProject({
      name: "Retry_without_duplicate",
    });
    const taskBody = {
      id: "session:ffd45a61-2443-4679-869e-22bc99bfcbb1",
      projectId: project.id,
      title: "Stableidentity",
      mainAgentId: agent.agentId
    };
    const failed = await callApi({
      method: "POST",
      pathname: "/worker-sessions",
      body: taskBody,
      launchSession: async () => {
        const error = new Error("Provider launch failed clearly");
        error.code = "PROVIDER_LAUNCH_FAILED";
        error.statusCode = 502;
        throw error;
      },
      observeWorkerSessionPerformance: (measurement) => performance.push(measurement),
      ...services
    });

    assert.equal(failed.statusCode, 502);
    assert.equal(failed.body.code, "PROVIDER_LAUNCH_FAILED");
    assert.match(failed.body.error, /Provider launch failed clearly/);
    assert.equal(services.store.listWorkerSessionsByProject(project.id).length, 0);
    assert.equal(services.store.getWorkerSession(taskBody.id).creation_state, "failed");
    assert.equal(services.store.getWorkerSession(taskBody.id).execution_status, "idle");
    assert.equal(performance[0].outcome, "failed");

    const retried = await callApi({
      method: "POST",
      pathname: "/worker-sessions",
      body: taskBody,
      launchSession: async ({ task }) => {
        services.store.upsertSession({
          id: task.id,
          title: task.title,
          agent: agent.name,
          agentId: agent.agentId,
          provider: "test-provider",
          status: "running",
          sessionKind: "worker",
          projectId: task.project_id,
          workerSessionId: task.id
        });
        return services.store.getSession(task.id);
      },
      ...services
    });

    assert.equal(retried.statusCode, 200);
    assert.equal(services.store.listWorkerSessionsByProject(project.id).length, 1);
    assert.equal(services.store.getWorkerSession(taskBody.id).legacy_session_id, taskBody.id);
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("Session 创建响应返回可直接增量写入客户端的完整分类与归属", async () => {
  const services = await createServices();
  try {
    const contributor = await callApi({
      method: "POST", pathname: "/agents", body: { name: "贡献者" }, ...services
    });
    const project = await callApi({
      method: "POST", pathname: "/projects",
      body: { name: "目标" },
      ...services
    });
    const task = await callApi({
      method: "POST",
      pathname: "/worker-sessions",
      body: { projectId: project.body.id, title: "任务" },
      ...services
    });
    const worker = await callApi({
      ...services,
      method: "POST",
      ...projectSessionStartRequest(
        services.store.getWorkerSession(task.body.id), contributor.body.agent.agentId,
        "codex-app-server", "projection", "自定义 Worker"
      ),
      launchSession: async ({ agent, task: launchedWorkerSession, title }) => {
        assert.equal(title, "自定义 Worker");
        services.store.upsertSession({
          id: launchedWorkerSession.id,
          title,
          agent: agent.name,
          agentId: agent.agentId,
          provider: "codex-app-server",
          status: "running",
          sessionKind: "worker",
          projectId: launchedWorkerSession.project_id,
          workerSessionId: launchedWorkerSession.id
        });
        return services.store.getSession(launchedWorkerSession.id);
      }
    });
    assert.equal(worker.statusCode, 201);
    assert.equal(worker.body.session.sessionKind, "worker");
    assert.equal(worker.body.session.workerSessionId, task.body.id);
    assert.equal(worker.body.session.agentId, contributor.body.agent.agentId);
    // The launch command carries its title, but reusing an existing reservation preserves its saved name.
    assert.equal(worker.body.session.id, task.body.id);
    assert.equal(worker.body.session.title, task.body.title);
    assert.equal(Object.hasOwn(worker.body.session, "avatarPath"), false);

    const assistant = await callApi({
      ...services,
      method: "POST",
      pathname: `/agents/${encodeURIComponent(contributor.body.agent.agentId)}/sessions`,
      body: { providerId: "codex-app-server", title: "自定义 Chat", model: "gateway/model" },
      launchAgentSession: async ({ agent, title, model }) => {
        assert.equal(title, "自定义 Chat");
        assert.equal(model, "gateway/model");
        services.store.upsertSession({
          id: "assistant-session",
          title,
          agent: agent.name,
          agentId: agent.agentId,
          provider: "codex-app-server",
          status: "running",
          sessionKind: "assistantChat"
        });
        return services.store.getSession("assistant-session");
      }
    });
    assert.equal(assistant.statusCode, 201);
    assert.equal(assistant.body.session.sessionKind, "assistantChat");
    assert.equal(assistant.body.session.workerSessionId, null);
    assert.equal(assistant.body.session.agentId, contributor.body.agent.agentId);
    assert.equal(assistant.body.session.title, "自定义 Chat");
    assert.equal(Object.hasOwn(assistant.body.session, "avatarPath"), false);

    const rejectedWorkerAvatar = await callApi({
      ...services,
      method: "POST",
      pathname: "/sessions",
      body: {
        workerSessionId: task.body.id,
        agentId: contributor.body.agent.agentId,
        avatarPath: "/tmp/worker-avatar.png"
      },
      launchSession: async () => { throw new Error("must not launch"); }
    });
    assert.equal(rejectedWorkerAvatar.statusCode, 400);
    assert.equal(rejectedWorkerAvatar.body.code, "SESSION_AVATAR_UNSUPPORTED");

    const rejectedAssistantAvatar = await callApi({
      ...services,
      method: "POST",
      pathname: `/agents/${encodeURIComponent(contributor.body.agent.agentId)}/sessions`,
      body: { avatarPath: "/tmp/chat-avatar.png" },
      launchAgentSession: async () => { throw new Error("must not launch"); }
    });
    assert.equal(rejectedAssistantAvatar.statusCode, 400);
    assert.equal(rejectedAssistantAvatar.body.code, "SESSION_AVATAR_UNSUPPORTED");
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("PATCH /agents/:id 编辑 Agent", async () => {
  const services = await createServices();
  try {
    const created = await callApi({
      method: "POST",
      pathname: "/agents",
      body: { name: "后端开发", provider: "codex" },
      ...services
    });
    const id = created.body.agent.agentId;

    const updated = await callApi({
      method: "PATCH",
      pathname: `/agents/${id}`,
      body: { name: "后端开发2", description: "负责后端", systemPrompt: "你是后端专家", status: "inactive" },
      ...services
    });
    assert.equal(updated.statusCode, 200);
    assert.equal(updated.body.agent.name, "后端开发2");
    assert.equal(updated.body.agent.description, "负责后端");
    assert.equal(updated.body.agent.systemPrompt, "你是后端专家");
    assert.equal(updated.body.agent.status, "available");

    // 不存在的 id → 404
    const missing = await callApi({ method: "PATCH", pathname: "/agents/nope", body: { name: "x" }, ...services });
    assert.equal(missing.statusCode, 404);
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("GET /agents reports availability independently of Session Provider selection", async () => {
  const services = await createServices();
  try {
    const created = await callApi({
      method: "POST",
      pathname: "/agents",
      body: { name: "ProviderneutralAgent" },
      resolveAgentAvailability: () => ({ status: "available" }),
      ...services
    });
    assert.equal(created.body.agent.status, "available");
    assert.equal(created.body.agent.statusReason, null);
    assert.equal(services.store.getAgent(created.body.agent.agentId).status, "available");
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});

test("DELETE /agents/:id 删除 Agent", async () => {
  const services = await createServices();
  try {
    const created = await callApi({
      method: "POST",
      pathname: "/agents",
      body: { name: "待删除" },
      ...services
    });
    const id = created.body.agent.agentId;

    const deleted = await callApi({ method: "DELETE", pathname: `/agents/${id}`, ...services });
    assert.equal(deleted.statusCode, 200);
    assert.equal(deleted.body.ok, true);

    const list = await callApi({ method: "GET", pathname: "/agents", ...services });
    assert.equal(list.body.agents.some((a) => a.agentId === id), false);
  } finally {
    await services.store.close();
    await rm(services.directory, { recursive: true, force: true });
  }
});


test("Role avatar create, replay, selection, upload and removal share the server contract", async () => {
  const services = await createServices();
  const previousHome = process.env.CORPTIE_HOME;
  process.env.CORPTIE_HOME = join(services.directory, "avatar-home");
  try {
    const reference = "corptie-role-avatar://v1/ink-boy";
    const request = { method: "POST", pathname: "/agents", body: { name: "AvatarRole", avatarPath: reference },
      headers: { "idempotency-key": "avatar-create" }, ...services };
    const created = await callApi(request);
    assert.equal(created.statusCode, 201);
    assert.equal(created.body.agent.avatarPath, reference);
    const replay = await callApi(request);
    assert.equal(replay.body.agent.agentId, created.body.agent.agentId);
    assert.equal(replay.body.agent.avatarPath, reference);
    const changedRetry = await callApi({ ...request, body: { ...request.body, avatarPath: "corptie-role-avatar://v1/pixel-robot" } });
    assert.equal(changedRetry.statusCode, 409);
    const path = `/agents/${encodeURIComponent(created.body.agent.agentId)}`;
    const source = join(services.directory, "upload.png");
    await writeFile(source, "test-image-bytes");
    const upload = await callApi({ method: "PATCH", pathname: path, body: { avatarPath: source }, ...services });
    assert.equal(upload.statusCode, 200);
    assert.equal(await readFile(upload.body.agent.avatarPath, "utf8"), "test-image-bytes");
    const renamed = await callApi({ method: "PATCH", pathname: path, body: { name: "AvatarRenamed" }, ...services });
    assert.equal(renamed.body.agent.avatarPath, upload.body.agent.avatarPath);
    const clear = await callApi({ method: "PATCH", pathname: path, body: { avatarPath: null }, ...services });
    assert.ok(builtinRoleAvatarId(clear.body.agent.avatarPath));
    const choose = await callApi({ method: "PATCH", pathname: path, body: { avatarPath: reference }, ...services });
    assert.equal(choose.body.agent.avatarPath, reference);
    const invalid = await callApi({ method: "PATCH", pathname: path, body: { avatarPath: "corptie-role-avatar://v1/missing" }, ...services });
    assert.equal(invalid.statusCode, 400);
    assert.equal(services.store.getAgent(created.body.agent.agentId).avatarPath, reference);
  } finally {
    if (previousHome === undefined) delete process.env.CORPTIE_HOME; else process.env.CORPTIE_HOME = previousHome;
    await services.store.close(); await rm(services.directory, { recursive: true, force: true });
  }
});

test("Role avatar upload failure resumes the same creation receipt without redrawing or duplicating", async () => {
  const services = await createServices();
  const previousHome = process.env.CORPTIE_HOME;
  process.env.CORPTIE_HOME = join(services.directory, "avatar-home");
  try {
    const source = join(services.directory, "late.png");
    const request = { method: "POST", pathname: "/agents", body: { name: "UploadRetry", avatarPath: source },
      headers: { "idempotency-key": "avatar-upload-retry" }, ...services };
    const failed = await callApi(request);
    assert.equal(failed.statusCode, 400);
    assert.equal(failed.body.code, "ENOENT");
    const role = services.store.listRoles().find(item => item.name === "UploadRetry");
    assert.ok(role.avatarPath.startsWith("corptie-role-avatar://"));
    await writeFile(source, "recovered-image");
    const responses = await Promise.all([callApi(request), callApi(request)]);
    assert.ok(responses.every(item => item.statusCode === 200));
    assert.ok(responses.every(item => item.body.agent.agentId === role.roleId));
    assert.equal(responses[0].body.agent.avatarPath, responses[1].body.agent.avatarPath);
    assert.equal(await readFile(responses[0].body.agent.avatarPath, "utf8"), "recovered-image");
    assert.equal(services.store.listRoles().filter(item => item.name === "UploadRetry").length, 1);
    assert.equal(services.store.getRole(role.roleId).avatarPath, responses[0].body.agent.avatarPath);
  } finally {
    if (previousHome === undefined) delete process.env.CORPTIE_HOME; else process.env.CORPTIE_HOME = previousHome;
    await services.store.close(); await rm(services.directory, { recursive: true, force: true });
  }
});

test("desktop branch options require the desktop principal and POST /projects defaults a blank name to the repository", async t => {
  const services = await createServices();
  t.after(async () => { await services.store.close(); await rm(services.directory,{recursive:true,force:true}); });
  const repo = join(services.directory, "ProjectRepo");
  await mkdir(repo);
  const git = (...args) => execFileAsync("git", ["-C", repo, ...args]);
  await git("init", "-b", "main");
  await git("-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "--allow-empty", "-m", "Initial");
  await git("branch","develop");
  const snapshot = await createGitWorkspaceSnapshot(repo);
  services.store.upsertGitWorkspaceSnapshot(snapshot);
  const workspaceId = services.store.getGitRepository(snapshot.repository.id).workspaceId;
  const request = { desktop:true, method:"POST", pathname:"/projects/git/options", body:{workspaceId}, ...services };
  assert.equal((await callApi({...request,headers:{origin:"https://example.invalid"}})).statusCode,403);
  const options = await callApi(request);
  assert.equal(options.statusCode,200);
  assert.equal(options.body.defaultName,"ProjectRepo");
  assert.ok(options.body.branches.find(row=>row.name==="develop"));
  const created = await callApi({...request, pathname:"/projects",body:{workspaceId,name:" ",maintenance:{mode:"local",branch:"develop"}}});
  assert.equal(created.statusCode,201);
  assert.equal(created.body.name,"ProjectRepo");
  assert.equal(created.body.maintenanceBranch,"develop");
  assert.equal(created.body.maintenanceBranchIsMain,false);
  assert.equal((await git("branch","--show-current")).stdout.trim(),"main");
});
