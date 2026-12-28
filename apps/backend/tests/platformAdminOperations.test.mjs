import {projectWorkspaceTestStore} from './helpers/projectWorkspaceTestStore.mjs';
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AsyncArtifactService } from "../src/application/asyncArtifactService.mjs";
import { HostToolCatalog } from "../src/application/hostToolCatalog.mjs";
import { ProjectApplicationService } from "../src/application/projectApplicationService.mjs";
import { PlatformConfirmationService } from "../src/application/platformConfirmationService.mjs";
import { platformDynamicTools, callPlatformDynamicTool } from "../src/application/platformDynamicTools.mjs";
import { PlatformOperationService } from "../src/application/platformOperationService.mjs";
import { CollaborationCore } from "../src/collaboration/collaborationCore.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { resolvePlatformAdminSession } from "../src/utils/platformAdminSession.mjs";

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "corptie-platform-admin-"));
  const store = new CorptieStore({ dbPath: join(directory, "db.sqlite"), configPath: join(directory, "config.json") });
  await store.initialize();
  store.createAgent({ id: "agent:admin-test", name: "Corptie" });
  const projectService = new ProjectApplicationService({ store:projectWorkspaceTestStore(store) });
  const contributor = store.createAgent({
    name: "Platform fixture contributor", role: "independentContributor"
  });
  const core = new CollaborationCore(store);
  const artifactService = new AsyncArtifactService({ store: projectWorkspaceTestStore(store), contentRoot: store.layout.artifactsDirectory });
  await artifactService.initialize({ performMaintenance: false });
  const confirmationService = new PlatformConfirmationService({ store });
  const started = [];
  const service = new PlatformOperationService({
    store: projectWorkspaceTestStore(store), projectService, artifactService, collaborationCore: core, confirmationService,
    sessionService: { listSessions: () => [], sendMessage: () => ({}) },
    listSessions: () => store.listSessions(),
    createSession: async (input) => { started.push(input); return { id: "provider:started", ...input }; },
    createWorkerSession: async ({ taskInput }) => ({
      task: await projectService.createWorkerSession(taskInput),
      session: { id: "provider:task-session" },
      start: { status: "ready" }
    })
  });
  return {
    directory, store, projectService, core, artifactService, confirmationService, service, started,
    contributorAgentId: contributor.agentId
  };
}

function bindSession(f, { id, logicalId, agentId, kind = "assistantChat", projectId = null, workerSessionId = null, capabilities = [] }) {
  f.store.createSession({ id, title: logicalId, agentId, sessionKind: kind, projectId, workerSessionId });
  f.store.createLogicalSessionRoute({ logicalSessionId: logicalId, legacySessionId: id, providerThreadId: `thread:${id}`, providerSessionId: id, providerId: "codex-app-server", boundCwd: f.directory, sessionName: logicalId });
  f.core.bindSession({ agentId, sessionId: id });
  for (const capability of capabilities) f.store.grantSessionCapability(id, capability);
}

test("platform administration is granted to and revoked from the exact Session", async () => {
  const f = await fixture();
  try {
    const ordinary = f.store.createAgent({ name: "Ordinary Assistant", role: "agent:admin-test" });
    bindSession(f, { id: "provider:platform", logicalId: "session:platform", agentId: "agent:admin-test", capabilities: ["platform.manage"] });
    bindSession(f, { id: "provider:ordinary", logicalId: "session:ordinary", agentId: ordinary.agentId });
    assert.equal(resolvePlatformAdminSession(f.store, { actorId: "agent:admin-test", sessionId: "provider:platform" }).actorSessionId, "provider:platform");
    assert.throws(() => resolvePlatformAdminSession(f.store, { actorId: "agent:admin-test", sessionId: "provider:ordinary", agentKind: "platformAssistant" }), { code: "PLATFORM_ADMIN_SESSION_REQUIRED" });
    f.store.grantSessionCapability("provider:ordinary", "platform.manage", "provider:platform");
    assert.equal(resolvePlatformAdminSession(f.store, { sessionId: "provider:ordinary" }).actorSessionId, "provider:ordinary");
    f.store.revokeSessionCapability("provider:ordinary", "platform.manage");
    assert.throws(() => resolvePlatformAdminSession(f.store, { actorId: ordinary.agentId, sessionId: "provider:ordinary" }), { code: "PLATFORM_ADMIN_SESSION_REQUIRED" });
  } finally { await f.artifactService.close(); await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("platform Artifact create is explicitly Project-scoped, Session-attributed, atomic, strict, and idempotent", async () => {
  const f = await fixture();
  try {
    bindSession(f, { id: "provider:platform", logicalId: "session:platform", agentId: "agent:admin-test", capabilities: ["platform.manage"] });
    const project = await f.projectService.createProject({
      name: "ArtifactProject"
    });
    const other = await f.projectService.createProject({
      name: "OtherProject"
    });
    const wrongWorkerSession = await f.projectService.createWorkerSession({ projectId: other.id, title: "Wrong" });
    const foreign = f.store.createSession({id:wrongWorkerSession.id, sessionKind:"worker", title:"Wrong",
      workerSessionId: wrongWorkerSession.id, projectId:other.id, agentId:f.contributorAgentId});
    const input = { actorId: "agent:admin-test", sessionId: "provider:platform", tool: "corptie_platform_artifacts_manage", arguments: { action: "create", project_id: project.id, title: "Platform evidence", source: { type: "text", text: "immutable" }, visibility: "project_private", idempotency_key: "artifact-create-1" } };
    const created = await f.service.execute(input);
    assert.equal(created.actorSessionId, "provider:platform");
    assert.match(created.auditId, /^platform_operation:/);
    assert.equal(created.target.id, created.result.artifactId);
    assert.equal(created.result.sourceSessionId, "provider:platform");
    assert.equal(f.store.listArtifactAudit(project.id, created.result.artifactId)[0].sessionId, "provider:platform");
    const replay = await f.service.execute(input);
    assert.equal(replay.idempotentReplay, true);
    assert.equal(replay.result.artifactId, created.result.artifactId);
    await assert.rejects(() => f.service.execute({ ...input, arguments: { ...input.arguments, title: "Changed" } }), { code: "IDEMPOTENCY_CONFLICT" });
    await assert.rejects(() => f.service.execute({ ...input, arguments: { ...input.arguments, idempotency_key: "bad-ref", visibility: "session_private", bound_session_id: foreign.id } }), { code: "ARTIFACT_CROSS_PROJECT_FORBIDDEN" });
    assert.equal(f.store.listArtifactsByProject(project.id).length, 1);
    await assert.rejects(() => f.service.execute({ ...input, arguments: { ...input.arguments, idempotency_key: "unknown", invented: true } }), { code: "UNKNOWN_FIELD" });
  } finally { await f.artifactService.close(); await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("platform file delivery keeps the selected Project boundary and rejects path imports", async () => {
  const f = await fixture();
  try {
    const actorId = "agent:admin-test", sessionId = "provider:platform";
    bindSession(f, { id: sessionId, logicalId: "session:platform", agentId: actorId, capabilities: ["platform.manage"] });
    const project = name => f.projectService.createProject({ name });
    const target = await project("Reports"), other = await project("Another");
    const send = args => f.service.execute({ actorId, sessionId, tool: "corptie_platform_artifacts_manage",
      arguments: { project_id: target.id, ...args } });
    const { result: file } = await send({ action: "stage", filename: "report.html" });
    await writeFile(file.path, "report");
    const request = { action: "create", title: "report.html", source: { type: "file", file_id: file.file_id },
      idempotency_key: "create-by-file" };
    await assert.rejects(send({ ...request, project_id: other.id }), { code: "ARTIFACT_STAGE_MISSING" });
    const { result } = await send(request);
    assert.equal(result.byteLength, 6);
    assert.equal(result.projectId, target.id);
    assert.equal((await send(request)).result.link, result.link);
    await assert.rejects(send({ action: "import", source_path: file.path }));
  } finally { await f.artifactService.close(); await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("high-impact Artifact actions consume a Session-and-digest-bound server confirmation exactly once", async () => {
  const f = await fixture();
  try {
    bindSession(f, { id: "provider:platform", logicalId: "session:platform", agentId: "agent:admin-test", capabilities: ["platform.manage"] });
    const project = await f.projectService.createProject({
      name: "ConfirmedProject"
    });
    const created = await f.service.execute({ actorId: "agent:admin-test", sessionId: "provider:platform", tool: "corptie_platform_artifacts_manage", arguments: { action: "create", project_id: project.id, title: "Status", source: { type: "text", text: "v1" }, idempotency_key: "create-confirmed" } });
    const arguments_ = { action: "supersede", project_id: project.id, artifact_id: created.result.artifactId };
    await assert.rejects(() => f.service.execute({ actorId: "agent:admin-test", sessionId: "provider:platform", tool: "corptie_platform_artifacts_manage", arguments: { ...arguments_, confirmed: true } }), { code: "UNKNOWN_FIELD" });
    const staged = f.confirmationService.issue({ actorId: "agent:admin-test", sessionId: "provider:platform", tool: "corptie_platform_artifacts_manage", arguments: arguments_ });
    f.confirmationService.resolve(staged.confirmationId, true);
    const superseded = await f.service.execute({ actorId: "agent:admin-test", sessionId: "provider:platform", tool: "corptie_platform_artifacts_manage", arguments: { ...arguments_, confirmation_id: staged.confirmationId } });
    assert.equal(superseded.result.status, "superseded");
    await assert.rejects(() => f.service.execute({ actorId: "agent:admin-test", sessionId: "provider:platform", tool: "corptie_platform_artifacts_manage", arguments: { ...arguments_, confirmation_id: staged.confirmationId } }), { code: "PLATFORM_CONFIRMATION_REPLAYED" });
  } finally { await f.artifactService.close(); await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("platform collaboration discovers exact Sessions, starts Workers, and rejects retired request actions", async () => {
  const f = await fixture();
  try {
    const workerAgent = f.store.createAgent({ name: "Worker", role: "independentContributor" });
    const project = await f.projectService.createProject({ name: "Target" });
    const task = await f.projectService.createWorkerSession({ projectId: project.id, title: "TargetProject", mainAgentId: workerAgent.agentId });
    bindSession(f, { id: "provider:platform", logicalId: "session:platform", agentId: "agent:admin-test", capabilities: ["platform.manage"] });
    bindSession(f, { id: task.id, logicalId: task.id, agentId: workerAgent.agentId, kind: "worker", projectId: project.id, workerSessionId: task.id });
    const discovered = await f.service.execute({ actorId: "agent:admin-test", sessionId: "provider:platform", tool: "corptie_platform_collaboration_manage", arguments: { action: "discover_sessions", project_id: project.id } });
    assert.deepEqual(discovered.result.sessions.map((entry) => entry.sessionId), [task.id]);
    await f.service.execute({ actorId: "agent:admin-test", sessionId: "provider:platform", tool: "corptie_platform_collaboration_manage", arguments: { action: "start_worker", worker_session_id: task.id, agent_id: workerAgent.agentId, resource_version: task.ownership_revision, provider_id: "claude-sdk", idempotency_key: "start-worker" } });
    assert.equal(f.started[0].workerSessionId, task.id);
    await assert.rejects(f.service.execute({ actorId: "agent:admin-test", sessionId: "provider:platform",
      tool: "corptie_platform_collaboration_manage", arguments: { action: "request", session_id: task.id }
    }), { code: "INVALID_ACTION" });
    await assert.rejects(f.service.execute({ actorId: "agent:admin-test", sessionId: "provider:platform",
      tool: "corptie_platform_sessions_manage", arguments: { action: "send", session_id: task.id, message: "peer" }
    }), { code: "INVALID_ACTION" });
  } finally { await f.artifactService.close(); await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

test("Tool Host materializes platform tools provider-neutrally and execution rechecks the Session grant", async () => {
  const f = await fixture();
  try {
    const ordinary = f.store.createAgent({ name: "Ordinary", role: "agent:admin-test" });
    bindSession(f, { id: "provider:platform", logicalId: "session:platform", agentId: "agent:admin-test", capabilities: ["platform.manage"] });
    bindSession(f, { id: "provider:ordinary", logicalId: "session:ordinary", agentId: ordinary.agentId });
    const catalog = new HostToolCatalog([{ id: "platform", tools: platformDynamicTools, authorize: ({ actorId, metadata }) => {
      if (!metadata?.sessionId) return true;
      try { resolvePlatformAdminSession(f.store, { actorId, sessionId: metadata.sessionId }); return true; } catch { return false; }
    }, execute: (input) => callPlatformDynamicTool(f.service, input) }]);
    assert.ok(catalog.definitions({ actorId: "agent:admin-test" }).some((tool) => tool.name === "corptie_platform_artifacts_manage"));
    assert.ok(catalog.definitions({ actorId: ordinary.agentId }).some((tool) => tool.name === "corptie_platform_artifacts_manage"));
    await assert.rejects(() => catalog.execute({ actorId: ordinary.agentId, tool: "corptie_platform_collaboration_manage", metadata: { sessionId: "provider:ordinary", sessionKind: "assistantChat" }, arguments: { action: "discover_sessions" } }), { code: "SESSION_TOOL_FORBIDDEN" });
    await assert.rejects(() => catalog.execute({ actorId: "agent:admin-test", tool: "corptie_platform_collaboration_manage", metadata: { sessionId: "provider:ordinary", sessionKind: "assistantChat" }, arguments: { action: "discover_sessions" } }), { code: "SESSION_TOOL_FORBIDDEN" });
  } finally { await f.artifactService.close(); await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});

for(const [tool,action,method,args] of [
  ['corptie_platform_projects_manage','delete','deleteProject',{project_id:'work:pending'}],
  ['corptie_platform_worker_sessions_manage','delete','deleteWorkerSession',{worker_session_id:'session:pending'}],
  ['corptie_platform_worker_sessions_manage','remove_dependency','removeDependency',{worker_session_id:'session:pending',target_worker_session_id:'session:target'}]
])test(`platform ${method} waits for the mutation and never records success for rejected writes`,async()=>{
  const f=await fixture();
  try{
    bindSession(f,{id:'provider:platform',logicalId:'session:platform',agentId:'agent:admin-test',capabilities:['platform.manage']});
    let release,entered;const held=new Promise(resolve=>{release=resolve;}),started=new Promise(resolve=>{entered=resolve;});
    f.projectService[method]=async()=>{entered();await held;throw Object.assign(new Error('mutation rejected'),{code:"STORE_WRITE_COMMITTED_RESULT_UNAVAILABLE", committed: true});};
    const pending=f.service.execute({actorId:'agent:admin-test',sessionId:'provider:platform',tool,arguments:{action,...args}});
    const rejected=assert.rejects(pending,{code:"STORE_WRITE_COMMITTED_RESULT_UNAVAILABLE", committed: true});
    await started;
    assert.equal(f.store.selectOne('SELECT COUNT(*) n FROM platform_admin_operations').n,0);
    release();await rejected;
    assert.equal(f.store.selectOne('SELECT COUNT(*) n FROM platform_admin_operations').n,0);
  }finally{await f.store.close();await rm(f.directory,{recursive:true,force:true});}
});

test("ordinary Project Sessions can create, list and inspect only their own Project's tasks", async () => {
  const f = await fixture();
  try {
    const project = await f.projectService.createProject({ name: "Scoped" });
    const other = await f.projectService.createProject({ name: "Outside" });
    const foreign = await f.projectService.createWorkerSession({projectId: other.id, title: "Foreign"});
    const sessionId = "provider:scoped";
    bindSession(f, { id:sessionId, logicalId:"session:scoped", agentId:f.contributorAgentId, kind:"projectChat", projectId:project.id });
    const act = (action, args = {}) => f.service.execute({ sessionId, tool:"corptie_platform_worker_sessions_manage",
      arguments: {action, ...args} });
    const created = await act("create", {project_id:project.id, title:"Local", agent_id:f.contributorAgentId, idempotency_key:"scoped-create"});
    assert.equal(created.actorSessionId, sessionId);
    const id = created.result.id;
    assert.deepEqual((await act("list")).result.map(task => task.id), [id]);
    assert.equal((await act("get", {worker_session_id:id})).result.id, id);
    await assert.rejects(act("get", {worker_session_id:foreign.id}), {code:"TASK_OUTSIDE_PROJECT"});
    await assert.rejects(act("list", {project_id:other.id}), {code:"TASK_OUTSIDE_PROJECT"});
    await assert.rejects(act("delete", {worker_session_id:id}), {code:"PLATFORM_ADMIN_SESSION_REQUIRED"});
  } finally {
    await f.artifactService.close();
    await f.store.close();
    await rm(f.directory, {recursive:true, force:true});
  }
});
