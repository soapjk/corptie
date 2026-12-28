import { projectWorkspaceTestStore } from "./helpers/projectWorkspaceTestStore.mjs";
import { seedCoordinationStartupReceipt } from "./helpers/coordinationStartupTestReceipt.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import Ajv from "ajv";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { ProjectApplicationService } from "../src/application/projectApplicationService.mjs";
import { createSessionCollaborationComposition } from "../src/application/sessionCollaborationComposition.mjs";
import { CollaborationCore } from "../src/collaboration/collaborationCore.mjs";
import { collaborationDynamicTools, callCollaborationDynamicTool } from "../src/collaboration/collaborationDynamicTools.mjs";
import { handleCollaborationHttpRequest } from "../src/collaboration/collaborationHttpApi.mjs";
import { resolvePlatformAdminSession } from "../src/utils/platformAdminSession.mjs";
import { createHostToolCatalog } from "../src/application/hostToolCatalogComposition.mjs";
import { PlatformOperationService } from "../src/application/platformOperationService.mjs";
import { TaskWorktreeHierarchyService } from "../src/application/taskWorktreeHierarchyService.mjs";

async function fixture(t, providerId = "codex-app-server", workspacePath = "/tmp") {
  const directory = await mkdtemp(join(tmpdir(), "corptie-child-task-"));
  const store = new CorptieStore({ dbPath: join(directory, "db.sqlite"), dataRoot: directory, configPath: join(directory, "config.json"), manageProcessEnvironment: false });
  await store.initialize({ resolveDataPath: false, initializeRuntimeIndexes: false });
  store.testDefaultProviderId=providerId;
  const namedStore=projectWorkspaceTestStore(store);
  t.after(async () => { await store.close(); await rm(directory, { recursive: true, force: true }); });
  const core = new CollaborationCore(store), projectService = new ProjectApplicationService({ store: namedStore });
  const agent = store.createAgent({ name: "Worker", role: "independentContributor" });
  const project = await projectService.createProject({ name: "Child_test" });
  const root = store.createWorkerSession({ id: "session:source", projectId: project.id, title: "Parent", mainAgentId: agent.agentId });
  const open = (id, workerSessionId, kind = "worker") => {
    const sessionId = workerSessionId ?? `provider:${id}`;
    store.createSession({ id: sessionId, agentId: agent.agentId, title: id, provider: providerId,
      projectId: project.id, workerSessionId, sessionKind: kind });
    store.createLogicalSessionRoute({ logicalSessionId: workerSessionId ?? `session:${id}`, legacySessionId: sessionId,
      providerThreadId: id, providerSessionId: `provider:${id}`, providerId, boundCwd: workspacePath, sessionName: id });
    core.bindSession({ agentId: agent.agentId, sessionId });
    return { sessionId };
  };
  const source = open("source", root.id);
  let sequence = 0;
  const evidence = (metadata = source, text = "请创建一个子任务", sourceType = "desktop") => {
    const logical = store.getLogicalSessionByLegacySessionId(metadata.sessionId), id = `create-${++sequence}`;
    const message = store.createUserMessageDelivery({ deliveryId: `delivery:${id}`, messageId: id,
      sessionId: metadata.sessionId, binding: logical.activeBinding, agentId: agent.agentId, text, source: { type: sourceType } });
    store.updateMessageDelivery(message.delivery.deliveryId, { status: "accepted", providerTurnId: id, providerAcknowledgedAt: new Date().toISOString() });
    for (const turn of store.listUnsettledSessionTurns(metadata.sessionId)) {
      store.upsertSessionTurn({ sessionId: metadata.sessionId, ...logical.activeBinding,
        turnId: turn.turn_id, executionStatus: "completed" });
    }
    store.upsertSessionTurn({ sessionId: metadata.sessionId, ...logical.activeBinding,
      turnId: id, executionStatus: "running", startedAt: new Date().toISOString() });
    return store.getSessionEvent(`user-message:${id}`);
  };
  const starts = [], proofs = new Map();
  const starter = {
    async start(command) {
      starts.push(command);
      const metadata = open(`child-${starts.length}`, command.workerSessionId);
      // Real Git and Sandbox coordinators publish ready with their binding.
      store.setWorkerSessionCreationState(command.workerSessionId, "ready");
      const session = store.getSession(metadata.sessionId), task = store.getWorkerSession(command.workerSessionId);
      const proof = seedCoordinationStartupReceipt(store, {workerSessionId: task.id, sessionId: session.id, sourceSessionId: command.sourceSessionId, idempotencyKey: command.idempotencyKey});
      proofs.set(store.getLogicalSessionByLegacySessionId(session.id).logicalSessionId, proof);
      return proof;
    },
    getSessionBinding(id) { return proofs.get(id); }
  };
  let startupService = null;
  const service = createSessionCollaborationComposition({ store: namedStore, projectService, collaborationCore: core,
    getProjectSessionStartApplicationService: () => startupService, defaultProviderId: providerId });
  // Match server order: collaboration is constructed before startup service.
  startupService = starter;
  const input = (patch = {}) => ({ title: "Child", agentId: agent.agentId, parentWorkerSessionId: root.id,
    idempotencyKey: "child:one", ...patch });
  return { store, namedStore, core, projectService, project, root, agent, service, source, open, evidence, starts, starter, proofs, input };
}

test("ordinary Worker creates and replays a child without platform administration on every Provider", async t => {
  for (const providerId of ["codex-app-server", "claude-sdk", "openclacky"]) await t.test(providerId, async t => {
    const f = await fixture(t, providerId), input = f.input();
    assert.throws(() => resolvePlatformAdminSession(f.store, { actorId: f.agent.agentId, sessionId: f.source.sessionId }), { code: "PLATFORM_ADMIN_SESSION_REQUIRED" });
    const [created, concurrent] = await Promise.all([f.service.createWorkerSessionAndSession(f.source, f.agent.agentId, input), f.service.createWorkerSessionAndSession(f.source, f.agent.agentId, input)]);
    assert.equal(created.task.parentWorkerSessionId, f.root.id);
    assert.equal(created.task.id, concurrent.task.id);
    assert.equal(created.startupStatus, "ready");
    assert.equal(f.starts.length, 1);
    assert.equal(f.starts[0].dispatchInitialTurn, false);
    f.store.updateWorkerSession(f.root.id, { });
    const replay = await f.service.createWorkerSessionAndSession(f.source, f.agent.agentId, input);
    assert.equal(replay.task.id, created.task.id); assert.equal(f.starts.length, 1);
    f.evidence();
    const renewed = await f.service.createWorkerSessionAndSession(f.source, f.agent.agentId, input);
    assert.equal(renewed.task.id, created.task.id);
    assert.equal(f.store.getWorkerSessionCreationOrigin(created.task.id).creationContextMessageId, null);
    assert.equal(f.store.getWorkerSessionCreationOrigin(created.task.id).creatorSessionId,"session:source");
    f.store.updateWorkerSession(created.task.id, { title: "Automatically_updated_title"});
    assert.equal((await f.service.createWorkerSessionAndSession(f.source, f.agent.agentId, input)).task.id, created.task.id);
    assert.equal(f.starts.length, 1);
    assert.equal("priority" in replay.task, false);
    assert.equal(replay.task.creation_intent_json, undefined);
    await assert.rejects(f.service.createWorkerSessionAndSession(f.source, f.agent.agentId, { ...input, parentWorkerSessionId: null }), { code: "IDEMPOTENCY_CONFLICT" });
    await assert.rejects(f.service.createWorkerSessionAndSession(f.source, f.agent.agentId, { ...input, title: "Other" }), { code: "IDEMPOTENCY_CONFLICT" });
  });
});

test("autonomous single and batch creation need no user message or turn evidence on every Provider",async t=>{
  for(const provider of ["codex-app-server","claude-sdk","openclacky"]) await t.test(provider,async t=>{
    const f=await fixture(t,provider);
    const input={title:"Autonomous",agentId:f.agent.agentId,parentWorkerSessionId:f.root.id,
      idempotencyKey:"autonomous:one"};
    const single=await f.service.createWorkerSessionAndSession(f.source,f.agent.agentId,input);
    assert.equal(single.task.parentWorkerSessionId,f.root.id);
    const batch=await f.service.createChildWorkerSessionsBatch(f.source,f.agent.agentId,{
      parentWorkerSessionId:f.root.id,items:Array.from({length:3},(_,index)=>({title:`Autonomous_${index}`,agentId:f.agent.agentId,idempotencyKey:`autonomous:batch:${index}`}))});
    assert.equal(batch.succeeded,3);assert.equal(f.starts.length,4);
    assert.equal((await f.service.capabilities(f.source,f.agent.agentId)).taskCreation.requiresExplicitUserIntent,false);
    assert.ok(batch.results.every(item=>f.store.getWorkerSessionCreationOrigin(item.result.task.id).creationContextMessageId===null));
    const independent=await f.service.createWorkerSessionAndSession(f.source,null,{
      title:"Independent",agentId:f.agent.agentId,idempotencyKey:"independent:no-user"});
    assert.equal(independent.task.parentWorkerSessionId,null);
    assert.equal(f.store.getWorkerSessionCreationOrigin(independent.task.id).creationContextMessageId,null);
    const next={sessionId:independent.task.id};
    await assert.rejects(f.service.createWorkerSessionAndSession(next,null,{
      title:"Recursive",agentId:f.agent.agentId,idempotencyKey:"recursive"}),{code:"AUTOMATIC_TASK_RECURSION_FORBIDDEN"});
    assert.equal(f.starts.length,5);
  });
});

test("independent and child schemas reject model-supplied turn evidence",()=>{
  const ajv=new Ajv({strict:false});
  const single=ajv.compile(collaborationDynamicTools.find(tool=>tool.name==="corptie_collaboration_tasks_create").inputSchema);
  const input={title:"Child",agent_id:"agent:a",parent_worker_session_id:"session:p",idempotency_key:"stable"};
  assert.equal(single(input),true);
  assert.equal(single({...input,parent_worker_session_id:null}),false);
  const batch=ajv.compile(collaborationDynamicTools.find(tool=>tool.name==="corptie_child_create").inputSchema);
  const child={title:"Child",role_id:"agent:a",text:"Implement",idempotency_key:"stable"};
  assert.equal(batch({items:[child]}),true);
  assert.equal(batch({items:[{...child,priority:"high"}]}),false);
  const root={title:"Root",agent_id:"agent:a",idempotency_key:"key"};
  assert.equal(single(root),true);
  for (const [key,value] of Object.entries({ logical_session_id:"session:p", user_message_event_id:"event",
    user_message_sequence:1, turn_id:"turn" })) {
    assert.equal(single({...root,[key]:value}),false);
    assert.equal(batch({items:[{...child,[key]:value}]}),false);
  }
  assert.equal(single({...root,priority:"medium"}),false);
});

test("child creation does not treat expired, planning or Automation message context as an authorization grant",async t=>{
  const f=await fixture(t);
  for(const [index,source] of ["desktop","automation","collaboration"].entries()) {
    f.evidence(f.source,"分析并实现当前任务",source);
    const result=await f.service.createWorkerSessionAndSession(f.source,f.agent.agentId,f.input({
      title:`Autonomous_source_${index}`,idempotencyKey:`source:${index}`}));
    assert.equal(f.store.getWorkerSessionCreationOrigin(result.task.id).creationContextMessageId,null);
  }
  const input=f.input({title:"Autonomous_expired",idempotencyKey:"expired"});
  const expired = f.evidence();
  f.store.db.run("UPDATE session_events SET created_at='2000-01-01T00:00:00Z' WHERE event_id=?",[expired.eventId]);
  const independent=await f.service.createWorkerSessionAndSession(f.source,null,{...input,parentWorkerSessionId:null,idempotencyKey:"long"});
  assert.equal(f.store.getWorkerSessionCreationOrigin(independent.task.id).creationContextMessageId,expired.eventId);
  assert.equal((await f.service.createWorkerSessionAndSession(f.source,f.agent.agentId,input)).task.parentWorkerSessionId,f.root.id);
});

test("production collaboration composition fails closed on invalid proofs and recovers the same pair without restart", async t => {
  for (const invalid of ["missing", "pending", "wrong-task", "wrong-session"]) await t.test(invalid, async t => {
    const f = await fixture(t), input = f.input(), start = f.starter.start;
    let restore;
    f.starter.start = async command => {
      const proof=await start(command),id=proof.receipt.startupOperationId;
      if(invalid==='missing'){
        const row=f.store.selectOne('SELECT * FROM project_session_startup_receipts WHERE startup_operation_id=?',[id]);
        f.store.db.run('DELETE FROM project_session_startup_receipts WHERE startup_operation_id=?',[id]);
        restore=()=>f.store.db.run(`INSERT INTO project_session_startup_receipts(${Object.keys(row).join(',')}) VALUES(${Object.keys(row).map(()=>'?').join(',')})`,Object.values(row));
      }else if(invalid==='pending'){
        f.store.db.run("UPDATE project_session_startup_bindings SET status='binding' WHERE startup_operation_id=?",[id]);
        restore=()=>f.store.db.run("UPDATE project_session_startup_bindings SET status='ready' WHERE startup_operation_id=?",[id]);
      }else{
        const field=invalid==='wrong-task'?'worker_session_id':'legacy_session_id',old=invalid==='wrong-task'?proof.task.id:proof.session.id;
        f.store.db.run(`UPDATE project_session_startup_operations SET ${field}=? WHERE startup_operation_id=?`,[invalid==='wrong-task'?f.root.id:f.source.sessionId,id]);
        restore=()=>f.store.db.run(`UPDATE project_session_startup_operations SET ${field}=? WHERE startup_operation_id=?`,[old,id]);
      }
      return proof;
    };
    let recovery;
    await assert.rejects(f.service.createWorkerSessionAndSession(f.source, f.agent.agentId, input), error => {
      recovery = error.creationRecovery;
      return error.code === (invalid === "pending" ? "START_REFERENCE_INVALID" : "START_READY_COMMIT_CONFLICT") && Boolean(recovery?.workerSessionId);
    });
    const task = f.store.getWorkerSession(recovery.workerSessionId), sessionId = task.legacy_session_id;
    assert.ok(sessionId);
    assert.equal(f.starts.length, 1);
    assert.equal(f.starts[0].dispatchInitialTurn, false);
    assert.equal(f.store.listWorkerSessions().length, 2);
    restore();
    const replay = await f.service.createWorkerSessionAndSession(f.source, f.agent.agentId, input);
    assert.equal(replay.task.id, task.id);
    assert.equal(replay.task.legacy_session_id, sessionId);
    assert.equal(replay.startupStatus, "ready");
    assert.equal(replay.idempotentReplay, true);
    assert.equal(f.starts.length, 1);
    assert.equal(f.store.listWorkerSessions().length, 2);
    const logicalId = f.store.getLogicalSessionByLegacySessionId(sessionId).logicalSessionId;
    assert.equal(f.store.selectOne("SELECT COUNT(*) AS n FROM message_deliveries WHERE session_id IN (?,?)", [sessionId, logicalId]).n, 0);
  });
});

test("Project Chat may choose a same-Project root and both worker projections can discover each other", async t => {
  const f = await fixture(t), chat = f.open("chat", null, "projectChat");
  const input = f.input();
  const created = await f.service.createWorkerSessionAndSession(chat, f.agent.agentId, input);
  const parentSession = { sessionId: f.store.getWorkerSession(f.root.id).legacy_session_id };
  assert.equal((await f.service.getWorkerSession(parentSession, f.agent.agentId, created.task.id)).parentWorkerSessionId, f.root.id);
  assert.equal((await f.service.getWorkerSession(parentSession, f.agent.agentId, created.task.id)).referencesAvailable, true);
  const childSession = { sessionId: f.store.getWorkerSession(created.task.id).legacy_session_id };
  assert.equal((await f.service.getWorkerSession(childSession, f.agent.agentId, f.root.id)).id, f.root.id);
  assert.equal((await f.service.getWorkerSession(childSession, f.agent.agentId, f.root.id)).referencesAvailable, true);
  const outsider = f.store.createWorkerSession({ projectId: f.project.id, title: "Unrelated" });
  assert.equal((await f.service.getWorkerSession(childSession, f.agent.agentId, outsider.id)).id, outsider.id);
});

test("roots can choose another parent while nested TaskSessions cannot create children", async t => {
  const f = await fixture(t), initial = f.store.listWorkerSessions().length;
  const other = f.store.createWorkerSession({ projectId: f.project.id, title: "Other_root" });
  const assigned = await f.service.createWorkerSessionAndSession(f.source, null, f.input({ parentWorkerSessionId: other.id }));
  assert.equal(assigned.task.parentWorkerSessionId,other.id);
  assert.equal(f.store.listWorkerSessions().length,initial+2);
  const child = f.store.createWorkerSession({ projectId: f.project.id, title: "Existing_child", parentWorkerSessionId: f.root.id }, {}, { expectedParentResourceVersion: f.store.getWorkerSession(f.root.id).ownership_revision });
  const childSource = f.open("child-source", child.id);
  await assert.rejects(f.service.createWorkerSessionAndSession(childSource, f.agent.agentId, { ...f.input(), parentWorkerSessionId: child.id }), {code:"CHILD_TASK_MANAGEMENT_FORBIDDEN"});
  const capabilities = await f.service.capabilities(childSource, f.agent.agentId);
  assert.equal(capabilities.taskHierarchyCapabilities.createChild, false);
  assert.equal(capabilities.taskCreation.independent, false);
  assert.ok(!capabilities.actions.includes("tasks.create"));
  assert.ok(!capabilities.actions.includes("tasks.create_child"));
  await assert.rejects(f.service.createWorkerSessionAndSession(childSource,null,f.input({parentWorkerSessionId:other.id})),{code:"CHILD_TASK_MANAGEMENT_FORBIDDEN"});
  assert.equal(f.starts.length, 1);
  const event = f.evidence(childSource, "请独立创建新任务");
  const result = await f.service.createWorkerSessionAndSession(childSource, f.agent.agentId,
    { title: "Independent", agentId: f.agent.agentId, idempotencyKey: "independent:child" });
  assert.equal(result.task.parentWorkerSessionId, null);
  const origin = f.store.getWorkerSessionCreationOrigin(result.task.id);
  assert.equal(origin.creatorSessionId, child.id);
  assert.equal(origin.creationContextMessageId, event.eventId);
  assert.equal(f.starts.length, 2);
});

test("failed startup retains the original Task, recovery details and frozen default model", async t => {
  const f = await fixture(t), input = f.input();
  await f.store.updateSettings({ newSessionDefaults: { taskCreation: { providerId: "claude-sdk", model: "first-model", reasoningLevel: "high" } } });
  const start = f.starter.start;
  f.starter.start = async () => { throw Object.assign(new Error("Provider unavailable"), { code: "PROVIDER_CAPABILITY_UNAVAILABLE" }); };
  let workerSessionId;
  await assert.rejects(f.service.createWorkerSessionAndSession(f.source, f.agent.agentId, input), error => {
    workerSessionId = error.creationRecovery?.workerSessionId; return error.code === "PROVIDER_CAPABILITY_UNAVAILABLE" && Boolean(workerSessionId);
  });
  assert.match(workerSessionId, /^session:[0-9a-f-]{36}$/);
  const reservation = f.store.getWorkerSession(workerSessionId);
  assert.equal(reservation.logical_session_id, workerSessionId);
  assert.equal(reservation.session_kind, "worker");
  assert.equal(reservation.parent_logical_session_id, f.root.id);
  assert.equal(reservation.legacy_session_id, null);
  await f.store.updateSettings({ newSessionDefaults: { taskCreation: { providerId: "codex-app-server", model: "changed-model" } } });
  f.starter.start = start;
  const created = await f.service.createWorkerSessionAndSession(f.source, f.agent.agentId, input);
  assert.equal(created.task.id, workerSessionId);
  const projected = f.store.getWorkerSession(workerSessionId);
  assert.equal(projected.legacy_session_id, workerSessionId);
  assert.equal(f.store.getLogicalSession(workerSessionId).activeBinding.providerSessionId, "provider:child-1");
  assert.equal(f.store.getLogicalSessionByLegacySessionId(projected.legacy_session_id).logicalSessionId, workerSessionId);
  assert.equal(f.store.getSession(projected.legacy_session_id).workerSessionId, workerSessionId);
  assert.equal(f.store.listWorkerSessions().length, 2);
  assert.equal(f.starts[0].providerId, "claude-sdk"); assert.equal(f.starts[0].model, "first-model");
  f.proofs.clear();
  f.starter.getSessionBinding=undefined;
  assert.equal((await f.service.createWorkerSessionAndSession(f.source, f.agent.agentId, input)).task.id,created.task.id,"Worker uses the durable startup receipt even when the host proof cache is absent");
  f.store.db.run("UPDATE project_session_startup_bindings SET status='retired' WHERE worker_session_id=?",[created.task.id]);
  await assert.rejects(f.service.createWorkerSessionAndSession(f.source, f.agent.agentId, input), { code: "START_REFERENCE_INVALID" });
});

test("independent creation accepts the bound Session without a role header or current user event", async t => {
  const f = await fixture(t), input = f.input(), tool = collaborationDynamicTools.find(tool => tool.name === "corptie_collaboration_tasks_create");
  const validate = new Ajv({ strict: false }).compile(tool.inputSchema);
  const wire = { title: input.title, agent_id: input.agentId, idempotency_key: input.idempotencyKey };
  const binding = f.store.getLogicalSession(f.root.id).activeBinding;
  let providerBindingId = "binding:stale";
  assert.equal(validate(wire), true);
  assert.equal(validate({ ...wire, parent_worker_session_id: input.parentWorkerSessionId }), true);
  const client = { post: (path, body) => new Promise(resolve => {
    const request = Readable.from([Buffer.from(JSON.stringify(body))]);
    Object.assign(request, { method: "POST", headers: { "x-corptie-session-id": f.source.sessionId,
      "x-corptie-provider-binding-id": providerBindingId } });
    const response = { writeHead(status) { this.status = status; }, end(text) { resolve({ status: this.status, body: JSON.parse(text) }); } };
    handleCollaborationHttpRequest({ request, response, url: new URL(path, "http://localhost"), core: f.core, sessionCollaborationService: f.service });
  }) };
  assert.equal((await callCollaborationDynamicTool(client, tool.name, wire)).status, 409);
  providerBindingId = binding.bindingId;
  assert.equal((await callCollaborationDynamicTool(client, tool.name, wire)).status, 201);
  f.evidence(f.source, "计划任务", "automation");
  assert.equal((await callCollaborationDynamicTool(client, tool.name, wire)).status, 201);
  const event = f.evidence(f.source, "创建一个独立任务");
  assert.equal((await client.post("/internal/collaboration/worker-sessions", { title: input.title,
    agentId: input.agentId, idempotencyKey: wire.idempotency_key, userMessageEventId: event.eventId })).status, 400);
  assert.equal(f.starts.length, 1);
  const result = await callCollaborationDynamicTool(client, tool.name, wire);
  assert.equal(result.status, 201, JSON.stringify(result.body));
  assert.equal(result.body.task.parentWorkerSessionId, null);
  assert.equal(Object.hasOwn(result.body.task, "verification_criteria"), false);
  assert.equal(f.starts.length, 1);
  const parent = f.store.createWorkerSession({projectId:f.project.id,title:"Another_root"});
  const child = await callCollaborationDynamicTool(client, tool.name,
    {...wire, parent_worker_session_id:parent.id, idempotency_key:"peer-child"});
  assert.equal(child.status, 201, JSON.stringify(child.body));
  assert.equal(child.body.task.parentWorkerSessionId, parent.id);
  assert.equal(f.starts.length, 2);
});

test("ordinary Session discovers the child-capable tool but not platform administration", async t => {
  const f = await fixture(t);
  const platform = { store: f.store, canAccess: PlatformOperationService.prototype.canAccess };
  const catalog = createHostToolCatalog({ sessionCollaborationV2Enabled: true,
    getProjectCodeApplicationService: () => null, getPlatformOperationService: () => platform });
  const names = catalog.definitions({ actorId: f.agent.agentId, metadata: f.source }).map(tool => tool.name);
  assert.ok(names.includes("corptie_collaboration_tasks_create"));
  assert.ok(names.includes("corptie_child_create"));
  assert.equal(names.some(name => name.startsWith("corptie_platform_")), false);
  const scoped = catalog.definitions({ metadata: { ...f.source, projectId: f.project.id } }).map(tool => tool.name);
  assert.ok(scoped.includes("corptie_platform_worker_sessions_manage"));
  assert.ok(!scoped.includes("corptie_platform_projects_manage"));
  const operation = { ...f.source, tool: "corptie_platform_worker_sessions_manage", action: "list", projectId: f.project.id };
  assert.equal(resolvePlatformAdminSession(f.store, operation).projectScope, f.project.id);
  assert.throws(() => resolvePlatformAdminSession(f.store, { ...operation, action: "delete" }), { code: "PLATFORM_ADMIN_SESSION_REQUIRED" });
  assert.throws(() => resolvePlatformAdminSession(f.store, { ...operation, projectId: "other" }), { code: "TASK_OUTSIDE_PROJECT" });
  platform.canAccess = () => true;
  assert.ok(catalog.definitions({ actorId: f.agent.agentId, metadata: f.source }).some(tool => tool.name === "corptie_platform_worker_sessions_manage"));
  assert.equal((await f.service.capabilities(f.source, f.agent.agentId)).actions.includes("tasks.create_child"), true);
});

test("cross-Project parents and missing roles never persist a Task", async t => {
  const f = await fixture(t), chat = f.open("chat-denial", null, "projectChat");
  const otherProject = (await f.projectService.createProject({ name: "Other_project" }));
  const otherRoot = f.store.createWorkerSession({ projectId: otherProject.id, title: "Other_parent" });
  const before = f.store.listWorkerSessions().length;
  await assert.rejects(f.service.createWorkerSessionAndSession(chat, f.agent.agentId, { ...f.input(), parentWorkerSessionId: otherRoot.id }), { code: "TASK_PARENT_OUTSIDE_SCOPE" });
  await assert.rejects(f.service.createWorkerSessionAndSession(f.source, f.agent.agentId, f.input({ agentId: "agent:missing" })), { code: "AGENT_NOT_FOUND" });
  assert.equal(f.store.listWorkerSessions().length, before);
  assert.equal(f.starts.length, 0);
});

test("independent creation replay preserves the original user turn across later messages", async t => {
  const f = await fixture(t);
  const first = f.evidence(f.source, "创建一个独立任务");
  const input = f.input({parentWorkerSessionId:null});
  const created = await f.service.createWorkerSessionAndSession(f.source, null, input);
  f.evidence(f.source, "另一条消息");
  const replay = await f.service.createWorkerSessionAndSession(f.source, null, input);
  assert.equal(replay.task.id, created.task.id);
  assert.equal(f.store.getWorkerSessionCreationOrigin(created.task.id).creationContextMessageId, first.eventId);
  assert.equal(f.starts.length, 1);
});

test("asynchronous preflight cannot persist after its source Session is archived", async t => {
  const f = await fixture(t), original = TaskWorktreeHierarchyService.prototype.validateCreate;
  TaskWorktreeHierarchyService.prototype.validateCreate = async function (...args) {
    await original.apply(this, args);
    f.store.db.run("UPDATE logical_sessions SET archived=1 WHERE logical_session_id='session:source'");
  };
  try {
    await assert.rejects(f.service.createWorkerSessionAndSession(f.source, f.agent.agentId, f.input()), { code: "STALE_SESSION_ROUTE" });
    assert.equal(f.store.listWorkerSessions().length, 1);
    assert.equal(f.starts.length, 0);
    assert.equal((await f.service.capabilities(f.source, f.agent.agentId)).taskCreation.child, false);
  } finally { TaskWorktreeHierarchyService.prototype.validateCreate = original; }
});

test("Git preflight rejection is not downgraded to an independent Task", async t => {
  const f = await fixture(t), original = TaskWorktreeHierarchyService.prototype.validateCreate;
  TaskWorktreeHierarchyService.prototype.validateCreate = async () => { throw Object.assign(new Error("Parent is dirty"), { code: "PARENT_WORKTREE_DIRTY" }); };
  try {
    await assert.rejects(f.service.createWorkerSessionAndSession(f.source, f.agent.agentId, f.input()), { code: "PARENT_WORKTREE_DIRTY" });
    assert.equal(f.store.listWorkerSessions().length, 1);
    assert.equal(f.starts.length, 0);
  } finally { TaskWorktreeHierarchyService.prototype.validateCreate = original; }
});

test("parent Sessions decide child count without a natural-language numeric quota", async t => {
  const f = await fixture(t), input = f.input();
  await f.service.createWorkerSessionAndSession(f.source, f.agent.agentId, input);
  await f.service.createWorkerSessionAndSession(f.source, f.agent.agentId,
    { ...input, title: "Another_child", idempotencyKey: "child:extra" });
  assert.equal(f.store.listWorkerSessions().length, 3);
  f.evidence(f.source, "请创建两个子任务");
  const batch = { ...f.input(), idempotencyKey: "batch:one", title: "Batch_one" };
  await f.service.createWorkerSessionAndSession(f.source, f.agent.agentId, batch);
  await f.service.createWorkerSessionAndSession(f.source, f.agent.agentId, { ...batch, title: "Batch_two", idempotencyKey: "batch:two" });
  await f.service.createWorkerSessionAndSession(f.source, f.agent.agentId, { ...batch, title: "Batch_three", idempotencyKey: "batch:three" });
  assert.equal(f.store.listWorkerSessions().length, 6);
});

function batchInput(f, count = 3, prefix = "batch") {
  return { parentWorkerSessionId: f.root.id,
    items: Array.from({ length: count }, (_, index) => ({ title: `Child_${prefix}_${index}`, agentId: f.agent.agentId,
      idempotencyKey: `${prefix}:${index}`})) };
}

test("batch child creation service validates and starts each child", async t => {
  const f = await fixture(t), input = batchInput(f);
  const created = await f.service.createChildWorkerSessionsBatch(f.source, f.agent.agentId, input);
  assert.equal(created.succeeded, 3);
  assert.equal(f.starts.length, 3);
  assert.ok(created.results.every(result => !Object.hasOwn(result.result.task, "verification_criteria")));
  const before = f.store.listWorkerSessions().length;
  await assert.rejects(f.service.createChildWorkerSessionsBatch(f.source, f.agent.agentId, { ...input, items: Array(11).fill(input.items[0]) }));
  assert.equal(f.store.listWorkerSessions().length, before);
});

test("batch items preserve configured defaults and explicit Provider override", async t => {
  const f = await fixture(t), input = batchInput(f, 2);
  await f.store.updateSettings({ newSessionDefaults: { taskCreation: { providerId: "claude-sdk", model: "configured-model", reasoningLevel: "high" } } });
  input.items[1].providerId = "openclacky";
  const result = await f.service.createChildWorkerSessionsBatch(f.source, f.agent.agentId, input);
  assert.equal(result.succeeded, 2);
  assert.equal(f.starts[0].providerId, "claude-sdk"); assert.equal(f.starts[0].model, "configured-model");
  assert.equal(f.starts[0].reasoningLevel, "high"); assert.equal(f.starts[1].providerId, "openclacky");
});

test("one batch creates up to ten children on every Provider and replay is per item, not batch position", async t => {
  for (const provider of ["codex-app-server", "claude-sdk", "openclacky"]) await t.test(provider, async t => {
    const f = await fixture(t, provider), input = batchInput(f, 10);
    const [first, duplicate] = await Promise.all([f.service.createChildWorkerSessionsBatch(f.source, f.agent.agentId, input),
      f.service.createChildWorkerSessionsBatch(f.source, f.agent.agentId, input)]);
    assert.equal(first.status, "completed"); assert.equal(first.succeeded, 10); assert.equal(duplicate.succeeded, 10);
    assert.equal(f.starts.length, 10); assert.equal(f.store.listWorkerSessions().length, 11);
    assert.deepEqual(first.results.map(r => r.result.task.id), duplicate.results.map(r => r.result.task.id));
    assert.ok(first.results.every(r => r.result.task.parentWorkerSessionId === f.root.id && r.result.startupStatus === "ready"));
    const replay = await f.service.createChildWorkerSessionsBatch(f.source, f.agent.agentId, { ...input, items: [...input.items].reverse() });
    assert.equal(replay.succeeded, 10); assert.equal(f.starts.length, 10);
    assert.deepEqual(replay.results.map(r => r.result.task.id), first.results.map(r => r.result.task.id).reverse());
    const more = await f.service.createChildWorkerSessionsBatch(f.source, f.agent.agentId, { ...input, items: [{
      title: "Extra_child", agentId: f.agent.agentId, idempotencyKey: "extra:eleven" }] });
    assert.equal(more.succeeded, 1); assert.equal(f.starts.length, 11);
    const caps = (await f.service.capabilities(f.source, f.agent.agentId));
    assert.equal(caps.taskCreation.maxChildBatchSize, 100); assert.equal(caps.taskCreation.childCountPolicy, "session_decides");
    assert.ok(caps.actions.includes("tasks.create_child"));
  });
});

test("invalid batch envelopes, duplicate keys and foreign parents reject before creating anything", async t => {
  const f = await fixture(t), input = batchInput(f);
  for (const items of [[], Array.from({ length: 11 }, () => input.items[0]), [null]]) {
    await assert.rejects(f.service.createChildWorkerSessionsBatch(f.source, f.agent.agentId, { ...input, items }));
  }
  await assert.rejects(f.service.createChildWorkerSessionsBatch(f.source, f.agent.agentId, { ...input,
    items: [input.items[0], input.items[0]] }), { code: "DUPLICATE_TASK_BATCH_KEY" });
  await assert.rejects(f.service.createChildWorkerSessionsBatch(f.source, f.agent.agentId, { ...input,
    parentWorkerSessionId: "session:outside" }), { code: "TASK_PARENT_OUTSIDE_SCOPE" });
  assert.equal(f.store.listWorkerSessions().length, 1); assert.equal(f.starts.length, 0);
});

test("batch partial startup failure retries the same child without restarting successful siblings", async t => {
  const f = await fixture(t), input = batchInput(f), original = f.starter.start;
  let failed = false;
  f.starter.start = async command => {
    if (f.store.getWorkerSession(command.workerSessionId).title.endsWith("_1") && !failed) {
      failed = true;
      throw Object.assign(new Error("Temporary Provider failure"), { code: "PROVIDER_UNAVAILABLE" });
    }
    return original(command);
  };
  const first = await f.service.createChildWorkerSessionsBatch(f.source, f.agent.agentId, input);
  assert.equal(first.status, "partial"); assert.equal(first.succeeded, 2); assert.equal(first.failed, 1);
  const failure = first.results[1];
  assert.equal(failure.error.code, "PROVIDER_UNAVAILABLE");
  assert.ok(failure.error.creationRecovery.workerSessionId);
  assert.equal(f.store.listWorkerSessions().length, 3); // failed Task remains hidden but recoverable
  const retry = await f.service.createChildWorkerSessionsBatch(f.source, f.agent.agentId, { ...input, items: [input.items[1]] });
  assert.equal(retry.succeeded, 1); assert.equal(retry.results[0].result.task.id, failure.error.creationRecovery.workerSessionId);
  assert.equal(f.starts.length, 3); assert.equal(f.store.listWorkerSessions().length, 4);
  const changed = await f.service.createChildWorkerSessionsBatch(f.source, f.agent.agentId, { ...input,
    items: [{ ...input.items[0], title: "Changed_definition" }] });
  assert.equal(changed.results[0].error.code, "IDEMPOTENCY_CONFLICT");
  assert.equal(f.starts.length, 3);
});

for (const provider of ['codex-app-server','claude-sdk','openclacky']) test(`children need no parent revision and accept stale legacy callers (${provider})`,async t=>{
 const f=await fixture(t,provider);
 const intent={title:'No_parent_version',agentId:f.agent.agentId,parentWorkerSessionId:f.root.id,idempotencyKey:'no-version'};
 const original=TaskWorktreeHierarchyService.prototype.validateCreate;let checked=0;
 TaskWorktreeHierarchyService.prototype.validateCreate=async function(...args){
  const result=await original.apply(this,args);
  if(++checked===1){
   await f.projectService.updateWorkerSession(f.root.id,{title:'Renamed_parent'});
   f.store.db.run("UPDATE logical_sessions SET user_summary_json=?,ownership_revision=ownership_revision+1 WHERE session_kind='worker' AND logical_session_id=?",['{"state":"stale"}',f.root.id]);
   f.store.createWorkerSession({projectId:f.project.id,title:'Concurrent_sibling',parentWorkerSessionId:f.root.id});
  }
  return result;
 };
 t.after(()=>{TaskWorktreeHierarchyService.prototype.validateCreate=original;});
 const created=await f.service.createWorkerSessionAndSession(f.source,f.agent.agentId,intent);
 assert.equal(created.task.parentWorkerSessionId,f.root.id);assert.equal(f.starts.length,1);
 const replay=await f.service.createWorkerSessionAndSession(f.source,f.agent.agentId,{...intent});
 assert.equal(replay.task.id,created.task.id);assert.equal(f.starts.length,1);
 const legacy=await f.service.createWorkerSessionAndSession(f.source,f.agent.agentId,{...intent,title:'Legacy_child',idempotencyKey:'legacy-version'});
 assert.equal(legacy.task.parentWorkerSessionId,f.root.id);assert.equal(f.starts.length,2);
 const batch=await f.service.createChildWorkerSessionsBatch(f.source,f.agent.agentId,{parentWorkerSessionId:f.root.id,
   items:[{title:'Batch_child_one',agentId:f.agent.agentId,idempotencyKey:'batch-one'},
     {title:'Batch_child_two',agentId:f.agent.agentId,idempotencyKey:'batch-two'}]});
 assert.equal(batch.succeeded,2);assert.equal(f.starts.length,4);
});

for(const state of ['archived','done','deleting','failed']) test(`parent becoming ${state} during preflight rejects before persistence`,async t=>{
 const f=await fixture(t),original=TaskWorktreeHierarchyService.prototype.validateCreate;let changed=false;
 TaskWorktreeHierarchyService.prototype.validateCreate=async function(...args){
  const result=await original.apply(this,args);
  if(!changed){changed=true;
   if(state==='done'){
    // An imported historical row must still be rejected.
    f.store.db.run("INSERT INTO session_completion_authorizations VALUES(?,?,?,?,?,?)",["legacy",f.root.id,f.root.project_id,"direct_macos_ui_action","legacy",new Date().toISOString()]);
    f.store.db.run("UPDATE logical_sessions SET lifecycle_state='done',completion_operation_id='legacy' WHERE session_kind='worker' AND logical_session_id=?",[f.root.id]);
   }else{
    const [field,value]=state==='archived'?['archived',1]:state==='deleting'?['deletion_status','deleting']:['creation_state','failed'];
    f.store.db.run(`UPDATE logical_sessions SET ${field}=? WHERE session_kind='worker' AND logical_session_id=?`,[value,f.root.id]);
   }
  }
  return result;
 };
 t.after(()=>{TaskWorktreeHierarchyService.prototype.validateCreate=original;});
 await assert.rejects(f.service.createWorkerSessionAndSession(f.source,f.agent.agentId,{title:'Child',agentId:f.agent.agentId,parentWorkerSessionId:f.root.id,idempotencyKey:'state-race'}),error=>['TASK_PARENT_UNAVAILABLE','STALE_SESSION_ROUTE'].includes(error.code));
 assert.equal(f.store.selectOne("SELECT COUNT(*) AS n FROM logical_sessions WHERE session_kind='worker' AND parent_logical_session_id=?",[f.root.id]).n,0);assert.equal(f.starts.length,0);
});

test("an explicit external file reference authorizes just that file", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "task-files-"));
  t.after(() => rm(workspace, { recursive:true, force:true }));
  const f = await fixture(t, "codex-app-server", workspace);
  const path = await realpath(new URL("../package.json", import.meta.url));
  const info = await stat(path);
  f.store.createWorkerSessionFileReference({
    referenceId: "task_file_reference:selected", projectId: f.project.id, workerSessionId: f.root.id,
    canonicalPath: path, workspaceRoot: dirname(path), displayName: "package.json", relation: "implementation_spec",
    required: false, byteLength: info.size, modifiedAt: info.mtime.toISOString(), actorId: f.root.id, sessionId: f.root.id,
    authorizedAt: new Date().toISOString()
  });
  const create = (file, key) => f.service.createWorkerSessionAndSession(f.source, null,
    f.input({ title: "Allowed_file", idempotencyKey: key, fileReference: { path: file } }));
  const result = await create(path, "selected");
  assert.equal(f.store.listWorkerSessionFileReferences(result.task.id)[0].path, path);
  await assert.rejects(create(await realpath(new URL(import.meta.url)), "unselected"), { code: "FILE_REFERENCE_FORBIDDEN" });
  assert.equal(f.starts.length, 1);
});
