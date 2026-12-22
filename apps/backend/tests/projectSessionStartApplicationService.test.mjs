import {projectWorkspaceTestStore} from "./helpers/projectWorkspaceTestStore.mjs";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ProjectSessionStartApplicationService } from "../src/application/projectSessionStartApplicationService.mjs";
import { ProjectApplicationService } from "../src/application/projectApplicationService.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { AGENT_PROVIDER_CAPABILITIES } from "../src/agent-provider/contracts.mjs";
import startSchema from "../src/contracts/project-session-start-command.schema.json" with { type: "json" };

const REQUIRED = new Set([
  AGENT_PROVIDER_CAPABILITIES.SESSION_CREATE,
  AGENT_PROVIDER_CAPABILITIES.WORKSPACE_BIND,
  AGENT_PROVIDER_CAPABILITIES.SESSION_RESUME,
  AGENT_PROVIDER_CAPABILITIES.CONVERSATION_SEND
]);

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "corptie-start-application-"));
  const store = new CorptieStore({
    dbPath: join(directory, "db.sqlite"), configPath: join(directory, "config.json")
  });
  try {
    return await initializeFixture(store, directory);
  } catch (error) {
    await cleanup({ store, directory });
    throw error;
  }
}

async function initializeFixture(store, directory) {
  await store.initialize();
  const projectService = new ProjectApplicationService({ store:projectWorkspaceTestStore(store) });
  const worker = store.createAgent({
    id: "agent:worker", name: "Worker", role: "independentContributor"
  });
  const now = new Date().toISOString();
  store.createWorkspace({ workspaceId: "workspace:one", kind: "linkedLocal", ownership: "userManaged", rootPath: directory });
  store.db.run(
    "INSERT INTO git_repositories (repository_id, workspace_id, common_git_dir, discovered_at, last_validated_at) VALUES (?, ?, ?, ?, ?)",
    ["repository:one", "workspace:one", join(directory, ".git"), now, now]
  );
  const project = (await projectService.createProject({
    id: "work:one", name: "One", contributorAgentIds: [worker.agentId],
    workspaceId: "workspace:one"
  }));
  const task = (await projectService.createWorkerSession({
    id: "session:one", projectId: project.id, title: "Task"
  }));
  store.createSession({
    id: "provider:source", title: "Source", provider: "codex-app-server",
    agentId: worker.agentId, sessionKind: "projectChat", projectId: project.id, cwd: directory
  });
  store.createLogicalSessionRoute({
    logicalSessionId: "session:source", legacySessionId: "provider:source",
    providerThreadId: "thread:source", providerSessionId: "provider:source",
    sessionKind: "projectChat", projectId: project.id, providerId: "codex-app-server", boundCwd: directory, sessionName: "Source"
  });
  const calls = [];
  const coordinator = {
    async start(command) { calls.push(command); return { status: "ready" }; },
  };
  const providerRegistry = { supports: (_providerId, capability) => REQUIRED.has(capability) };
  const service = new ProjectSessionStartApplicationService({
    store:projectWorkspaceTestStore(store), coordinator, providerRegistry, resolveProviderId: (value) => value
  });
  return { directory, store, projectService, project, task, worker, service, calls };
}

function command(patch = {}) {
  return {
    workerSessionId: "session:one",
    assigneeAgentId: "agent:worker",

    providerId: "codex-app-server",
    idempotencyKey: "start:one",
    sourceSessionId: "session:source",
    ...patch
  };
}

async function cleanup(f) {
  await f.store.close();
  await rm(f.directory, { recursive: true, force: true });
}

test("strict ProjectSessionStartCommand reaches the coordinator without aliases or resource objects", async () => {
  const f = await fixture();
  try {
    await f.service.start(command());
    assert.deepEqual(f.calls, [{ ...command(), dispatchInitialTurn: true }]);
    assert.equal(Object.hasOwn(f.calls[0], "agentId"), false);
    assert.equal(Object.hasOwn(f.calls[0], "requestedAgentId"), false);
    assert.equal(Object.hasOwn(f.calls[0], "agent"), false);
  } finally { await cleanup(f); }
});

test("strict ProjectSessionStartCommand preserves an explicit deferred initial Turn", async () => {
  const f = await fixture();
  try {
    await f.service.start(command({ dispatchInitialTurn: false }));
    assert.equal(f.calls[0].dispatchInitialTurn, false);
    await assert.rejects(
      () => f.service.start(command({ idempotencyKey: "start:invalid", dispatchInitialTurn: "false" })),
      { code: "INVALID_INPUT" }
    );
    await assert.rejects(
      () => f.service.start(command({
        idempotencyKey: "start:prompt-deferred",
        dispatchInitialTurn: false,
        initialPrompt: "conflict prompt"
      })),
      { code: "INVALID_INPUT" }
    );
  } finally { await cleanup(f); }
});

test("strict ProjectSessionStartCommand preserves a custom initial prompt", async () => {
  const f = await fixture();
  try {
    await f.service.start(command({ initialPrompt: "  resolve this conflict  " }));
    assert.equal(f.calls[0].initialPrompt, "resolve this conflict");
    assert.equal(f.calls[0].dispatchInitialTurn, true);
  } finally { await cleanup(f); }
});

test("missing assignee and unknown legacy fields fail before coordinator allocation", async () => {
  const f = await fixture();
  try {
    await assert.rejects(() => f.service.start(command({ assigneeAgentId: undefined })), {
      code: "START_ASSIGNEE_REQUIRED"
    });
    await assert.rejects(() => f.service.start({ ...command(), requestedAgentId: "agent:worker" }), {
      code: "UNKNOWN_START_FIELD"
    });
    assert.equal(f.calls.length, 0);
  } finally { await cleanup(f); }
});

test("all providers require namespaced roles and normal session authorization", async () => {
  const f = await fixture();
  try {
    const pattern = new RegExp(startSchema.properties.assigneeAgentId.pattern);
    for (const assigneeAgentId of ["assistant", "assistant:one", "Assistant", "role:worker", "agent:", "session:source"]) {
      assert.equal(pattern.test(assigneeAgentId), false);
      await assert.rejects(f.service.start(command({ assigneeAgentId })), { code: "INVALID_AGENT_ID" });
    }
    assert.equal(pattern.test(f.worker.agentId), true);
    await assert.rejects(f.service.start(command({ assigneeAgentId: "agent:missing" })), { code: "AGENT_NOT_FOUND" });
    const role = { assigneeAgentId: f.worker.agentId, dispatchInitialTurn: false };
    await assert.rejects(f.service.start(command({ ...role, sourceSessionId: "logical:missing" })),
      { code: "SOURCE_SESSION_NOT_FOUND" });
    assert.equal(f.calls.length, 0);
    const providers = ["codex-app-server", "claude-sdk", "openclacky", "antigravity"];
    for (const providerId of providers) {
      f.service.providerRegistry.supports = () => false;
      await assert.rejects(f.service.start(command({ ...role, providerId })), { code: "PROVIDER_CAPABILITY_UNAVAILABLE" });
      f.service.providerRegistry.supports = () => true;
      await f.service.start(command({ ...role, providerId }));
      assert.equal(f.calls.at(-1).assigneeAgentId, f.worker.agentId);
    }
    assert.deepEqual(f.calls.map(call => call.providerId), providers);
  } finally { await cleanup(f); }
});

test("Project authorization failures create no startup operation", async () => {
  const f = await fixture();
  try {
    const other = (await f.projectService.createProject({
      id: "work:other", name: "Other", contributorAgentIds: [f.worker.agentId]
    }));
    f.store.createSession({ id: "provider:other", title: "OtherChat", provider: "codex-app-server",
      agentId: f.worker.agentId, sessionKind: "projectChat", projectId: other.id, cwd: f.directory });
    f.store.createLogicalSessionRoute({ logicalSessionId: "session:other", legacySessionId: "provider:other",
      providerId: "codex-app-server", providerThreadId: "thread:other", boundCwd: f.directory });
    await assert.rejects(() => f.service.start(command({ sourceSessionId: "session:other" })), { code: "TASK_OUTSIDE_PROJECT" });
    assert.equal(f.store.selectOne("SELECT COUNT(*) AS count FROM project_session_startup_operations").count, 0);
  } finally { await cleanup(f); }
});

test("Roles outside the Project contributor list may execute", async () => {
  const f = await fixture();
  try {
    const outside = f.store.createAgent({
      id: "agent:outside", name: "Outside", role: "independentContributor"
    });
    await f.service.start(command({ assigneeAgentId: outside.agentId }));

  } finally { await cleanup(f); }
});

test("Provider capability absence is a stable provider-neutral business error", async () => {
  const f = await fixture();
  try {
    f.service.providerRegistry.supports = (_providerId, capability) => (
      capability !== AGENT_PROVIDER_CAPABILITIES.WORKSPACE_BIND
    );
    await assert.rejects(() => f.service.start(command()), {
      code: "PROVIDER_CAPABILITY_UNAVAILABLE",
      stage: "provider_validation"
    });
  } finally { await cleanup(f); }
});

test("non-Git Workspace selects managed Sandbox without requiring Provider Worktree binding", async () => {
  const f = await fixture();
  try {
    f.store.db.run("DELETE FROM git_repositories WHERE repository_id='repository:one'");
    const managedCalls = [];
    f.service.managedSandboxCoordinator = {
      async start(startCommand, authorization) {
        managedCalls.push({ startCommand, authorization });
        return { status: "ready" };
      }
    };
    f.service.providerRegistry.supports = (_providerId, capability) => (
      capability !== AGENT_PROVIDER_CAPABILITIES.WORKSPACE_BIND
    );

    await f.service.start(command());

    assert.equal(f.calls.length, 0);
    assert.equal(managedCalls.length, 1);
    assert.equal(managedCalls[0].authorization.executionStrategy, "managedSandbox");
    assert.equal(managedCalls[0].authorization.workspaceId, "workspace:one");
    assert.equal(managedCalls[0].authorization.workspaceRootPath, f.directory);
  } finally { await cleanup(f); }
});

test("desktop manual startup and recovery use the target Task without a selected Session", async () => {
  const f = await fixture();
  try {
    await f.service.start(command({ sourceSessionId: "user:local-macos", dispatchInitialTurn: false }));
    const result = await f.service.workerSessionStartup({ workerSessionId: f.task.id, sourceSessionId: "user:local-macos" });
    assert.equal(result.projectId, f.project.id);
    assert.equal(result.parentWorkerSessionId, null);
    assert.equal(f.calls[0].workerSessionId, f.task.id);
    assert.equal(f.calls[0].dispatchInitialTurn, false);
  } finally { await cleanup(f); }
});

test("desktop create retries the same failed root Task without a Session header", async () => {
  const { handleEntityHttpRequest } = await import("../src/application/entityHttpApi.mjs");
  const f = await fixture();
  try {
    const id = "session:79c4366b-c2f7-4d05-96d1-df2044633134";
    let starts = 0;
    const post = (headers = {}) => new Promise(resolve => {
      const body = { id, projectId: f.project.id, title: "Manual", mainAgentId: f.worker.agentId,
        idempotencyKey: id, providerId: "codex-app-server" };
      handleEntityHttpRequest({
        request: { method: "POST", headers, socket: { remoteAddress: "127.0.0.1" },
          async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)); } },
        url: new URL("http://localhost/desktop/worker-sessions/create"),
        response: { writeHead(status) { this.status = status; }, end(json) { resolve({ status: this.status, body: JSON.parse(json) }); } },
        readSettings: () => ({}), projectService: f.projectService,
        startProjectSession: async command => {
          await f.service.authorize(command);
          if (++starts === 1) throw Object.assign(new Error("Simulated startup failure"), { code: "START_FAILED" });
          const session = f.store.createSession({ id, title: "Manual", provider: command.providerId,
            agentId: f.worker.agentId, sessionKind: "worker", projectId: f.project.id, workerSessionId: id });
          f.store.createLogicalSessionRoute({ logicalSessionId: id, legacySessionId: id, sessionKind: "worker",
            projectId: f.project.id, providerId: command.providerId, providerThreadId: "thread:manual", boundCwd: f.directory });
          return { status: "ready", session };
        }
      });
    });
    assert.equal((await post({ origin: "https://example.invalid" })).status, 403);
    assert.equal((await post()).body.code, "START_FAILED");
    assert.equal(f.store.getWorkerSession(id).creation_state, "failed");
    assert.equal((await post()).status, 200);
    assert.equal((await post()).status, 200);
    assert.equal(starts, 2);
    assert.equal(f.store.getWorkerSession(id).parent_logical_session_id, null);
    assert.equal(f.store.listSessionsByWorkerSession(id).length, 1);
  } finally { await cleanup(f); }
});
