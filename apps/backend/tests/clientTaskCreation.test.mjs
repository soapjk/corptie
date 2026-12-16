import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { ClientSessionAPI } from "./helpers/clientSessionTestAPI.mjs";

const identity = { deviceId: "device:test" };
const input = { requestId: "create_123", projectId: "work:test", title: "Task", mainAgentId: "agent:test", providerId: "provider:test" };

test("creation options are Project-scoped, read-only and explicitly projected", async () => {
  const f = await fixture();
  try {
    f.store.createAgent({ id: "agent:outside", name: "Outside" });
    const requests = [];
    f.taskCreation.options = async (source, providerId) => {
      requests.push([source, providerId]);
      return { defaultProviderId: "provider:test", providers: [{ id: "provider:test", name: "Test", available: true, supportsModels: true,
        supportsReasoning: false, supportsServiceTier: true, supportsAccountUsage: true, supportsPermissions: true, token: "PRIVATE" },
        { id: "provider:unsupported", name: "Unsupported", available: false, reason: "PRIVATE" }],
        permissionDefaults: { sandbox: "read-only", approvalPolicy: "on-request", token: "PRIVATE" },
        models: providerId ? [{ id: "model", name: "Model", reasoningLevels: ["high", { secret: "PRIVATE" }],
          serviceTiers: [{ id: "fast", name: "Fast", details: "PRIVATE" }, null, { name: "PRIVATE" }],
          defaultReasoningLevel: "high", path: "PRIVATE" }] : [], currentModel: "model", secret: "PRIVATE" };
    };
    const api = f.make();
    const choices = await api.taskCreationOptions(identity, "session:test", new URLSearchParams());
    assert.deepEqual(choices.agents, [{ id: "agent:test", name: "Test" }]);
    assert.equal(choices.project.id, "work:test");
    assert.equal(choices.defaultProviderId, "provider:test");
    assert.deepEqual(choices.priorities, ["low", "medium", "high", "urgent"]);
    assert.deepEqual(requests, [["session:test", null]]);
    const selected = await api.taskCreationOptions(identity, "session:test", new URLSearchParams("providerId=provider:test"));
    assert.deepEqual(selected.models[0].reasoningLevels, ["high"]);
    assert.deepEqual(selected.models[0].serviceTiers, [{ id: "fast", name: "Fast" }]);
    assert.equal(choices.providers[0].supportsReasoning, false);
    assert.equal(choices.providers[0].supportsServiceTier, true);
    assert.equal(choices.providers[0].supportsAccountUsage, true);
    assert.equal(choices.providers[1].supportsAccountUsage, false);
    assert.equal(choices.providers[0].supportsPermissions, undefined);
    const direct = await api.projectTaskOptions(identity, "work:test", new URLSearchParams());
    assert.equal(direct.providers[0].supportsPermissions, true);
    assert.deepEqual(direct.permissionDefaults, { sandbox: "read-only", approvalPolicy: "on-request" });
    assert.equal(JSON.stringify(direct).includes("PRIVATE"), false);
    assert.equal(selected.providers[1].reason, "PROVIDER_CAPABILITY_UNAVAILABLE");
    assert.equal(JSON.stringify(selected).includes("PRIVATE"), false);
    assert.equal(f.calls(), 0);
    f.taskCreation.options = async () => ({ providers: [{ id: "provider:test", name: "Test", available: true }],
      defaultProviderId: "provider:test", configuredDefaultProviderId: "provider:unavailable" });
    const unavailableDefault = await api.taskCreationOptions(identity, "session:test", new URLSearchParams());
    assert.equal(unavailableDefault.defaultProviderId, "provider:unavailable");
    await assert.rejects(api.taskCreationOptions(identity, "session:test", new URLSearchParams("providerId=provider:unsupported")),
      { code: "PROVIDER_CAPABILITY_UNAVAILABLE" });
    for (const query of ["projectId=other", "providerId=a&providerId=b", "providerId="]) {
      await assert.rejects(api.taskCreationOptions(identity, "session:test", new URLSearchParams(query)), error => error.status === 400);
    }
  } finally { await f.close(); }
});

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "corptie-device-task-"));
  const store = new CorptieStore({ dbPath: join(dir, "db.sqlite"), configPath: join(dir, "config.json") });
  await store.initialize();
  const agent = store.createAgent({ id: "agent:test", name: "Test" });
  store.createProject({ id: "work:test", name: "Project", contributorAgentIds: [agent.agentId] });
  store.createSession({ id: "session:test", title: "Source", sessionKind: "projectChat", projectId: "work:test", status: "complete" });
  let calls = 0;
  const taskCreation = { validate: async () => {}, create: async (source, intent) => {
    calls++;
    assert.equal(source, "session:test");
    assert.equal(intent.taskInput.projectId, "work:test");
    assert.match(intent.operationID, /^device-task:[a-f0-9]{64}$/);
    return { task: { id: "task:new", secret: "PRIVATE" }, session: { id: "session:new", external: { secret: "PRIVATE" } } };
  } };
  const make = (options = {}) => new ClientSessionAPI({ store, actions: () => ({}), taskCreation, ...options });
  return { store, make, taskCreation, calls: () => calls, close: async () => { await store.close(); await rm(dir, { recursive: true, force: true }); } };
}

test("task creation uses paired-device identity, Project scope, shared callback and durable public receipt", async () => {
  const f = await fixture();
  try {
    const api = f.make();
    await assert.rejects(api.createTask(identity, "session:test", { ...input, projectId: "work:other" }), { code: "TASK_OUTSIDE_PROJECT" });
    await assert.rejects(api.createTask(identity, "session:test", { ...input, mainAgentId: "agent:other" }), { code: "AGENT_NOT_FOUND" });
    for (const extra of [{ sourceSessionId: "session:other" }, { id: "task:chosen" }, { workspacePath: "/private" }]) {
      await assert.rejects(api.createTask(identity, "session:test", { ...input, ...extra }), { code: "INVALID_TASK_CREATION" });
    }
    assert.equal(f.calls(), 0);
    const result = await api.createTask(identity, "session:test", input);
    assert.equal(result.status, "completed");
    assert.equal(result.kind, "create_task");
    assert.deepEqual(result.taskResult, { taskId: "task:new", sessionId: "session:new", projectId: "work:test" });
    assert.equal(result.commandResult, undefined);
    assert.equal(JSON.stringify(result).includes("PRIVATE"), false);
    assert.deepEqual(await f.make().createTask(identity, "session:test", input), result);
    assert.equal(f.calls(), 1);
    await assert.rejects(api.createTask(identity, "session:test", { ...input, model: "different" }), { code: "IDEMPOTENCY_CONFLICT" });
  } finally { await f.close(); }
});

test("identity changes and racing requests cannot dispatch twice", async () => {
  const f = await fixture();
  try {
    const api = f.make();
    await assert.rejects(api.createTask(identity, "session:test", input,
      () => ({ deviceId: "device:other" })), { code: "INVALID_CREDENTIAL" });
    assert.equal(f.calls(), 0);
    const results = await Promise.all([api.createTask(identity, "session:test", input), api.createTask(identity, "session:test", input)]);
    assert.equal(f.calls(), 1);
    assert.ok(results.every(result => ["completed", "dispatching"].includes(result.status)));
  } finally { await f.close(); }
});

test("a proven saved Task with failed startup has a durable recoverable receipt, not an unknown outcome", async () => {
  const f = await fixture();
  try {
    const task = f.store.createTask({ id: "task:partial", projectId: input.projectId, title: input.title, mainAgentId: input.mainAgentId });
    let calls = 0;
    f.taskCreation.create = async () => { calls++; throw Object.assign(new Error("PRIVATE path"), {
      code: "PARENT_WORKTREE_DIRTY", taskId: task.id, startupOperationId: "startup:failed" }); };
    const receipt = await f.make().createTask(identity, "session:test", input);
    assert.equal(receipt.status, "failed");
    assert.equal(receipt.errorCode, "PARENT_WORKTREE_DIRTY");
    assert.deepEqual(receipt.taskResult, { taskId: task.id, projectId: input.projectId, sessionId: "", startupOperationId: "startup:failed" });
    assert.equal(JSON.stringify(receipt).includes("PRIVATE"), false);
    assert.deepEqual(await f.make().createTask(identity, "session:test", input), receipt);
    assert.equal(calls, 1);
  } finally { await f.close(); }
});

test("proven pre-persistence rejection is distinct from an unknown or partial outcome", async () => {
  const f = await fixture();
  try {
    f.taskCreation.create = async () => { throw Object.assign(new Error("parent is dirty"), {
      code: "PARENT_WORKTREE_DIRTY", taskCreationRejectedBeforePersistence: true }); };
    const receipt = await f.make().createTask(identity, "session:test", input);
    assert.equal(receipt.status, "rejected");
    assert.equal(receipt.errorCode, "PARENT_WORKTREE_DIRTY");
    assert.equal(receipt.taskResult, undefined);
  } finally { await f.close(); }
});

test("partial creation or lost response remains uncertain and is never automatically replayed", async () => {
  const f = await fixture();
  try {
    let calls = 0;
    f.taskCreation.create = async () => { calls++; throw new Error("PRIVATE startup failed after persistence"); };
    const api = f.make();
    const result = await api.createTask(identity, "session:test", input);
    assert.equal(result.status, "unknown");
    assert.equal(result.errorCode, "TASK_CREATION_OUTCOME_UNCERTAIN");
    assert.equal(JSON.stringify(result).includes("PRIVATE"), false);
    await f.make().createTask(identity, "session:test", input);
    assert.equal(calls, 1);
  } finally { await f.close(); }
});

test('device child requests omit parent version and replay once',async()=>{
 const f=await fixture();
 try{
  const parent=f.store.createTask({projectId:input.projectId,title:'Parent',mainAgentId:input.mainAgentId});
  f.store.updateTask(parent.id,{});
  f.store.createSession({id:'session:parent',title:'Parent',sessionKind:'worker',projectId:input.projectId,
    agentId:input.mainAgentId,taskId:parent.id,status:'idle'});
  f.store.createLogicalSessionRoute({logicalSessionId:'logical:parent',legacySessionId:'session:parent',
    providerThreadId:'parent',boundCwd:'/tmp',sessionKind:'worker',projectId:input.projectId});
  const request={...input,parentLogicalSessionId:'logical:parent',requestId:'child_no_version'};
  await assert.rejects(f.make().createTask(identity,'session:test',{...request,parentTaskId:parent.id}),{code:'INVALID_TASK_CREATION'});
  await assert.rejects(f.make().createTask(identity,'session:test',{...request,projectId:'work:another'}),{code:'SESSION_PARENT_SCOPE_MISMATCH'});
  f.taskCreation.validate = async (_, { taskInput }) => assert.equal(taskInput.parentTaskId, parent.id);
  const created=await f.make().createTask(identity,'session:test',request);assert.equal(created.status,'completed');
  assert.equal((await f.make().createTask(identity,'session:test',request)).status,'completed');assert.equal(f.calls(),1);
 }finally{await f.close();}
});

test("paired startup recovery is scoped to the creator, current child binding and device receipt", async t=>{
  const f=await fixture();
  t.after(f.close);
  const {createServer}=await import("node:http");
  const {ClientDeviceGateway}=await import("../src/application/clientDeviceGateway.mjs");
  f.store.createLogicalSessionRoute({logicalSessionId:"logical:source",legacySessionId:"session:test",
    providerThreadId:"source",boundCwd:"/tmp",sessionKind:"projectChat",projectId:input.projectId});
  const task=f.store.createTask({id:"task:new",projectId:input.projectId,title:input.title,mainAgentId:input.mainAgentId},
    {originType:"session",creatorSessionId:"logical:source"});
  await f.make().createTask(identity,"session:test",input);
  f.store.createSession({id:"session:new",title:"Child",sessionKind:"worker",projectId:input.projectId,taskId:task.id,status:"idle"});
  f.store.createLogicalSessionRoute({logicalSessionId:"logical:child",legacySessionId:"session:new",
    providerThreadId:"child",boundCwd:"/tmp",sessionKind:"worker",projectId:input.projectId});
  let principal=identity;
  const calls=[];
  const gateway=new ClientDeviceGateway({checkAdmin:()=>false,authenticate:()=>principal},{sessionAPI:{
    store:f.store,taskCreation:{startup:async (...args)=>{ calls.push(args);return {taskId:task.id}; }}
  }});
  const server=createServer((req,res)=>gateway.handle(req,res));
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const url=`http://127.0.0.1:${server.address().port}/client/v1/sessions/logical:child/startup-recovery`;
  const headers={authorization:"Bearer test","content-type":"application/json"};
  const post=data=>fetch(url,{headers,method:"POST",body:JSON.stringify(data)});
  assert.equal((await (await fetch(url,{headers})).json()).logicalSessionId,"logical:child");
  assert.equal((await post({startupOperationId:"start:1"})).status,200);
  assert.equal((await post({startupOperationId:"start:1",taskId:"task:another"})).status,400);
  principal={deviceId:"device:other"};
  assert.equal((await fetch(url,{headers})).status,403);
  principal=identity;
  f.store.db.run("UPDATE sessions SET archived=1 WHERE id='session:test'");
  assert.equal((await post({startupOperationId:"start:1"})).status,403);
  assert.deepEqual(calls,[["session:test",task.id,null],["session:test",task.id,"start:1"]]);
});

test("a paired user can create the first task without a synthetic source session", async () => {
  const f = await fixture();
  try {
    const projectId = "work:empty";
    f.store.createProject({ id: projectId, name: "Empty", contributorAgentIds: [input.mainAgentId] });
    const request = { ...input, projectId };
    let calls = 0;
    f.taskCreation.options = async (source, provider) => {
      assert.equal(source, "");
      assert.equal(provider, input.providerId);
      return { providers: [{ id: provider, name: "Engine", available: true }] };
    };
    f.taskCreation.create = async (source, intent) => {
      calls++;
      assert.equal(source, "");
      assert.deepEqual(intent.actor, { type: "user", id: "user:paired-device:device:test" });
      assert.equal(intent.taskInput.projectId, projectId);
      intent.revalidate();
      return { task: { id: "task:first" }, session: { id: "session:first" }, logicalSessionId: "logical:first" };
    };
    const api = f.make();
    const catalog = await api.projectTaskOptions(identity, projectId, new URLSearchParams({ providerId: input.providerId }));
    assert.equal(catalog.sourceSessionId, "");
    assert.equal(catalog.project.id, projectId);
    const value = await api.createProjectTask(identity, projectId, request, () => identity);
    assert.equal(value.status, "completed");
    assert.equal(value.sessionId, "");
    assert.deepEqual(value.taskResult, { taskId: "task:first", sessionId: "session:first", logicalSessionId: "logical:first", projectId });
    assert.deepEqual(await f.make().createProjectTask(identity, projectId, request, () => identity), value);
    await assert.rejects(api.createProjectTask(identity, projectId, { ...request, title: "New" }), { code: "IDEMPOTENCY_CONFLICT" });
    await assert.rejects(api.createTask(identity, "session:test", request), { code: "IDEMPOTENCY_CONFLICT" });
    assert.equal(calls, 1);
  } finally { await f.close(); }
});

test("project task creation rejects forged actors, changed grants and out-of-project roles", async () => {
  const f = await fixture();
  try {
    const api = f.make();
    f.store.createAgent({ id: "agent:outside", name: "Outside" });
    await assert.rejects(api.createProjectTask(identity, "work:another", input), { code: "TASK_OUTSIDE_PROJECT" });
    await assert.rejects(api.createProjectTask(identity, input.projectId, { ...input, sourceSessionId: "session:test" }),
      { code: "INVALID_TASK_CREATION" });
    await assert.rejects(api.createProjectTask(identity, input.projectId, { ...input, mainAgentId: "agent:outside" }),
      { code: "AGENT_OUTSIDE_PROJECT" });
    await assert.rejects(api.createProjectTask(identity, input.projectId, input, () => ({ deviceId: "other" })),
      { code: "INVALID_CREDENTIAL" });
    assert.equal(f.calls(), 0);
  } finally { await f.close(); }
});
