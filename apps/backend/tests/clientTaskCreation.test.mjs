import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { ClientSessionAPI } from "./helpers/clientSessionTestAPI.mjs";

const identity = { deviceId: "device:test" };
const input = { requestId: "create_123", projectId: "work:test", title: "Task", mainAgentId: "agent:test", providerId: "provider:test" };

test("project options return only this host's available remembered role to direct users", async t => {
  const f = await fixture();
  t.after(f.close);
  const { store } = f;
  const otherProject = store.createProject({ id: "work:another", name: "Project" });
  for (const id of ["last", "other"]) store.createAgent({ id, name: "Same name" });
  store.db.run("INSERT INTO project_session_role_history VALUES (?, 'last'), (?, 'other')",
    [input.projectId, otherProject.id]);
  f.taskCreation.options = async () => ({ providers: [{ id: input.providerId, available: true }] });
  const api = f.make();
  const options = (id, device = identity) => api.projectWorkerSessionOptions(device, id, new URLSearchParams());
  const project = await options(input.projectId);
  assert.equal(project.defaultRoleId, "last");
  assert.deepEqual(project.project, { id: input.projectId, name: "Project" });
  assert.equal((await options(otherProject.id)).defaultRoleId, "other");
  assert.equal((await options(input.projectId, { deviceId: "another" })).defaultRoleId, "last");
  assert.equal((await api.workerSessionCreationOptions(identity, "session:test", new URLSearchParams())).defaultRoleId, null);
  const models = await api.projectWorkerSessionOptions(identity, input.projectId,
    new URLSearchParams({ providerId: input.providerId }));
  assert.equal(models.defaultRoleId, "last");
  store.deleteAgent("last");
  const unavailable = await options(input.projectId);
  assert.equal(unavailable.defaultRoleId, null);
  assert.equal(unavailable.agents.some(role => role.id === "last"), false);
  assert.equal(store.getProjectForSessionCreation(input.projectId).lastRoleId, null);
  store.deleteAgent("other");
  assert.equal((await options(input.projectId)).defaultRoleId, input.mainAgentId);
  assert.equal(f.calls(), 0);
});

function createdWorker(id, normalized) {
  return { id, workerSessionId: id, logicalSessionId: id, sessionKind: "worker",
    projectId: normalized.projectId, agentId: normalized.mainAgentId,
    parentLogicalSessionId: normalized.parentWorkerSessionId ?? null, awaitingStartupBinding: false };
}

test("creation options use the host role directory, read-only and explicitly projected", async () => {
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
    const choices = await api.workerSessionCreationOptions(identity, "session:test", new URLSearchParams());
    assert.deepEqual(new Set(choices.agents.map(item => item.id)), new Set(["agent:test", "agent:outside"]));
    assert.equal(choices.defaultRoleId, null);
    assert.equal(choices.project.id, "work:test");
    assert.equal(choices.defaultProviderId, "provider:test");
    assert.equal("priorities" in choices, false);
    assert.deepEqual(requests, [["session:test", null]]);
    const selected = await api.workerSessionCreationOptions(identity, "session:test", new URLSearchParams("providerId=provider:test"));
    assert.deepEqual(selected.models[0].reasoningLevels, ["high"]);
    assert.deepEqual(selected.models[0].serviceTiers, [{ id: "fast", name: "Fast" }]);
    assert.equal(choices.providers[0].supportsReasoning, false);
    assert.equal(choices.providers[0].supportsServiceTier, true);
    assert.equal(choices.providers[0].supportsAccountUsage, true);
    assert.equal(choices.providers[1].supportsAccountUsage, false);
    assert.equal(choices.providers[0].supportsPermissions, undefined);
    const direct = await api.projectWorkerSessionOptions(identity, "work:test", new URLSearchParams());
    assert.equal(direct.providers[0].supportsPermissions, true);
    assert.deepEqual(direct.permissionDefaults, { sandbox: "read-only", approvalPolicy: "on-request" });
    assert.equal(JSON.stringify(direct).includes("PRIVATE"), false);
    assert.equal(selected.providers[1].reason, "PROVIDER_CAPABILITY_UNAVAILABLE");
    assert.equal(JSON.stringify(selected).includes("PRIVATE"), false);
    assert.equal(f.calls(), 0);
    f.taskCreation.options = async () => ({ providers: [{ id: "provider:test", name: "Test", available: true }],
      defaultProviderId: "provider:test", configuredDefaultProviderId: "provider:unavailable" });
    const unavailableDefault = await api.workerSessionCreationOptions(identity, "session:test", new URLSearchParams());
    assert.equal(unavailableDefault.defaultProviderId, "provider:unavailable");
    await assert.rejects(api.workerSessionCreationOptions(identity, "session:test", new URLSearchParams("providerId=provider:unsupported")),
      { code: "PROVIDER_CAPABILITY_UNAVAILABLE" });
    for (const query of ["projectId=other", "providerId=a&providerId=b", "providerId="]) {
      await assert.rejects(api.workerSessionCreationOptions(identity, "session:test", new URLSearchParams(query)), error => error.status === 400);
    }
  } finally { await f.close(); }
});

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "corptie-device-task-"));
  const store = new CorptieStore({ dbPath: join(dir, "db.sqlite"), configPath: join(dir, "config.json") });
  await store.initialize();
  const agent = store.createAgent({ id: "agent:test", name: "Test" });
  store.createProject({ id: "work:test", name: "Project" });
  store.createSession({ id: "session:test", title: "Source", sessionKind: "projectChat", projectId: "work:test", status: "complete" });
  let calls = 0;
  const taskCreation = { validate: async () => {}, create: async (source, intent) => {
    calls++;
    assert.equal(source, "session:test");
    assert.equal(intent.taskInput.projectId, "work:test");
    assert.match(intent.operationID, /^device-task:[a-f0-9]{64}$/);
    return { session: { ...createdWorker("session:new", intent.taskInput), external: { secret: "PRIVATE" } } };
  } };
  const make = (options = {}) => new ClientSessionAPI({ store, actions: () => ({}), taskCreation, ...options });
  return { store, make, taskCreation, calls: () => calls, close: async () => { await store.close(); await rm(dir, { recursive: true, force: true }); } };
}

test("task creation uses paired-device identity, Project scope, shared callback and durable public receipt", async () => {
  const f = await fixture();
  try {
    const api = f.make();
    await assert.rejects(api.createWorkerSession(identity, "session:test", { ...input, projectId: "work:other" }), { code: "TASK_OUTSIDE_PROJECT" });
    await assert.rejects(api.createWorkerSession(identity, "session:test", { ...input, mainAgentId: "agent:other" }), { code: "AGENT_NOT_FOUND" });
    for (const extra of [{ sourceSessionId: "session:other" }, { id: "session:chosen" }, { workspacePath: "/private" }]) {
      await assert.rejects(api.createWorkerSession(identity, "session:test", { ...input, ...extra }), { code: "INVALID_TASK_CREATION" });
    }
    assert.equal(f.calls(), 0);
    const result = await api.createWorkerSession(identity, "session:test", input);
    assert.equal(result.status, "completed");
    assert.equal(result.kind, "create_worker_session");
    assert.deepEqual(result.workerSessionResult, { workerSessionId: "session:new", sessionId: "session:new", projectId: "work:test" });
    assert.equal(result.taskResult, undefined);
    assert.equal(result.commandResult, undefined);
    assert.equal(JSON.stringify(result).includes("PRIVATE"), false);
    assert.deepEqual(await f.make().createWorkerSession(identity, "session:test", input), result);
    assert.equal(f.calls(), 1);
    await assert.rejects(api.createWorkerSession(identity, "session:test", { ...input, model: "different" }), { code: "IDEMPOTENCY_CONFLICT" });
    // A receipt journaled by the previous client contract retains its original
    // envelope. Looking it up must not issue another creation request.
    f.store.db.run("UPDATE client_command_receipts SET kind='create_task' WHERE device_id=? AND request_id=?",
      [identity.deviceId, input.requestId]);
    const legacy = await f.make().receipt(identity, input.requestId);
    assert.equal(legacy.kind, "create_task");
    assert.deepEqual(legacy.taskResult, result.workerSessionResult);
    assert.equal(legacy.commandResult, undefined);
    assert.equal(legacy.workerSessionResult, undefined);
    assert.equal(f.calls(), 1);
  } finally { await f.close(); }
});

test("worker validation passes the normalized create fields unchanged to preflight and creation", async t => {
  const f = await fixture();
  t.after(f.close);
  const api = f.make();
  const request = { ...input, mainAgentId: " agent:test " };
  const expected = { projectId: input.projectId, title: input.title, mainAgentId: input.mainAgentId };
  let preflight;
  f.taskCreation.validate = async (_, { taskInput }) => { preflight = taskInput; };
  f.taskCreation.create = async (_, { taskInput }) => {
    assert.deepEqual(taskInput, expected);
    assert.deepEqual(taskInput, preflight);
    return { session: { ...createdWorker("session:new", taskInput), id: "session:projection" } };
  };
  await assert.rejects(api.createWorkerSession(identity, "session:test", { ...request, priority: "high" }),
    { code: "INVALID_TASK_CREATION" });
  assert.equal(preflight, undefined);
  const receipt = await api.createWorkerSession(identity, "session:test", request);
  assert.equal(receipt.status, "completed");
  assert.deepEqual(receipt.workerSessionResult, { workerSessionId: "session:new", sessionId: "session:projection", projectId: input.projectId });
});

test("a reservation or another worker's projection cannot complete a paired creation receipt", async t => {
  const f = await fixture();
  t.after(f.close);
  const api = f.make();
  const mismatches = [{ awaitingStartupBinding: true }, { workerSessionId: "session:other" },
    { workerSessionId: null }, { projectId: "work:other" }, { parentLogicalSessionId: "session:other" },
    { agentId: "agent:other" }, { sessionKind: "assistantChat" }];
  for (const [index, patch] of mismatches.entries()) {
    f.taskCreation.create = async () => ({ session: { ...createdWorker("session:new", input), ...patch } });
    const receipt = await api.createWorkerSession(identity, "session:test", { ...input, requestId: `mismatch_${index}` });
    assert.equal(receipt.status, "failed");
    assert.equal(receipt.workerSessionResult, undefined);
    assert.equal(receipt.taskResult, undefined);
  }
});

test("identity changes and racing requests cannot dispatch twice", async () => {
  const f = await fixture();
  try {
    const api = f.make();
    await assert.rejects(api.createWorkerSession(identity, "session:test", input,
      () => ({ deviceId: "device:other" })), { code: "INVALID_CREDENTIAL" });
    assert.equal(f.calls(), 0);
    const results = await Promise.all([api.createWorkerSession(identity, "session:test", input), api.createWorkerSession(identity, "session:test", input)]);
    assert.equal(f.calls(), 1);
    assert.ok(results.every(result => ["completed", "dispatching"].includes(result.status)));
  } finally { await f.close(); }
});

test("a proven saved Task with failed startup has a durable recoverable receipt, not an unknown outcome", async () => {
  const f = await fixture();
  try {
    const task = f.store.createWorkerSession({ id: "session:partial", projectId: input.projectId, title: input.title, mainAgentId: input.mainAgentId });
    let calls = 0;
    f.taskCreation.create = async () => { calls++; throw Object.assign(new Error("PRIVATE path"), {
      code: "PARENT_WORKTREE_DIRTY", workerSessionId: task.id, startupOperationId: "startup:failed" }); };
    const receipt = await f.make().createWorkerSession(identity, "session:test", input);
    assert.equal(receipt.status, "failed");
    assert.equal(receipt.errorCode, "PARENT_WORKTREE_DIRTY");
    assert.deepEqual(receipt.workerSessionResult, { workerSessionId: task.id, projectId: input.projectId, sessionId: "", startupOperationId: "startup:failed" });
    assert.equal(JSON.stringify(receipt).includes("PRIVATE"), false);
    assert.deepEqual(await f.make().createWorkerSession(identity, "session:test", input), receipt);
    assert.equal(calls, 1);
  } finally { await f.close(); }
});

test("proven pre-persistence rejection is distinct from an unknown or partial outcome", async () => {
  const f = await fixture();
  try {
    f.taskCreation.create = async () => { throw Object.assign(new Error("parent is dirty"), {
      code: "PARENT_WORKTREE_DIRTY", taskCreationRejectedBeforePersistence: true }); };
    const receipt = await f.make().createWorkerSession(identity, "session:test", input);
    assert.equal(receipt.status, "rejected");
    assert.equal(receipt.errorCode, "PARENT_WORKTREE_DIRTY");
    assert.equal(receipt.workerSessionResult, undefined);
    assert.equal(receipt.taskResult, undefined);
  } finally { await f.close(); }
});

test("partial creation or lost response remains uncertain and is never automatically replayed", async () => {
  const f = await fixture();
  try {
    let calls = 0;
    f.taskCreation.create = async () => { calls++; throw new Error("PRIVATE startup failed after persistence"); };
    const api = f.make();
    const result = await api.createWorkerSession(identity, "session:test", input);
    assert.equal(result.status, "failed");
    assert.equal(result.errorCode, "TASK_CREATION_OUTCOME_UNCERTAIN");
    assert.equal(JSON.stringify(result).includes("PRIVATE"), false);
    await f.make().createWorkerSession(identity, "session:test", input);
    assert.equal(calls, 1);
  } finally { await f.close(); }
});

test('device child requests omit parent version and replay once',async()=>{
 const f=await fixture();
 try{
  const parent=f.store.createWorkerSession({projectId:input.projectId,title:'Parent',mainAgentId:input.mainAgentId});
  f.store.updateWorkerSession(parent.id,{});
  f.store.createSession({id:parent.id,title:'Parent',sessionKind:'worker',projectId:input.projectId,
    agentId:input.mainAgentId,workerSessionId:parent.id,status:'idle'});
  f.store.createLogicalSessionRoute({logicalSessionId:parent.id,legacySessionId:parent.id,
    providerThreadId:'parent',boundCwd:'/tmp',sessionKind:'worker',projectId:input.projectId});
  const request={...input,parentLogicalSessionId:parent.id,requestId:'child_no_version'};
  await assert.rejects(f.make().createWorkerSession(identity,'session:test',{...request,parentWorkerSessionId:parent.id}),{code:'INVALID_TASK_CREATION'});
  await assert.rejects(f.make().createWorkerSession(identity,'session:test',{...request,projectId:'work:another'}),{code:'SESSION_PARENT_SCOPE_MISMATCH'});
  f.taskCreation.validate = async (_, { taskInput }) => assert.equal(taskInput.parentWorkerSessionId, parent.id);
  const created=await f.make().createWorkerSession(identity,'session:test',request);assert.equal(created.status,'completed');
  assert.equal(created.workerSessionResult.parentLogicalSessionId,parent.id);
  assert.equal((await f.make().createWorkerSession(identity,'session:test',request)).status,'completed');assert.equal(f.calls(),1);
 }finally{await f.close();}
});

test("paired startup recovery is scoped to the creator, current child binding and device receipt", async t=>{
  const f=await fixture();
  t.after(f.close);
  const {createServer}=await import("node:http");
  const {ClientDeviceGateway}=await import("../src/application/clientDeviceGateway.mjs");
  f.store.createLogicalSessionRoute({logicalSessionId:"logical:source",legacySessionId:"session:test",
    providerThreadId:"source",boundCwd:"/tmp",sessionKind:"projectChat",projectId:input.projectId});
  const task=f.store.createWorkerSession({id:"session:new",projectId:input.projectId,title:input.title,mainAgentId:input.mainAgentId},
    {originType:"session",creatorSessionId:"logical:source"});
  await f.make().createWorkerSession(identity,"session:test",input);
  f.store.createSession({id:"session:new",title:"Child",sessionKind:"worker",projectId:input.projectId,workerSessionId:task.id,status:"idle"});
  f.store.createLogicalSessionRoute({logicalSessionId:"session:new",legacySessionId:"session:new",
    providerThreadId:"child",boundCwd:"/tmp",sessionKind:"worker",projectId:input.projectId});
  let principal=identity;
  const calls=[];
  const gateway=new ClientDeviceGateway({checkAdmin:()=>false,authenticate:()=>principal},{sessionAPI:{
    store:f.store,taskCreation:{startup:async (...args)=>{ calls.push(args);return {workerSessionId:task.id}; }}
  }});
  const server=createServer((req,res)=>gateway.handle(req,res));
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const url=`http://127.0.0.1:${server.address().port}/client/v1/sessions/session:new/startup-recovery`;
  const headers={authorization:"Bearer test","content-type":"application/json"};
  const post=data=>fetch(url,{headers,method:"POST",body:JSON.stringify(data)});
  assert.equal((await (await fetch(url,{headers})).json()).logicalSessionId,"session:new");
  assert.equal((await post({startupOperationId:"start:1"})).status,200);
  assert.equal((await post({startupOperationId:"start:1",workerSessionId:"session:another"})).status,400);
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
    f.store.createProject({ id: projectId, name: "Empty" });
    const request = { ...input, projectId, permissions: { sandbox: "read-only", approvalPolicy: "on-request" } };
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
      assert.deepEqual(intent.permissions, request.permissions);
      intent.revalidate();
      return { session: createdWorker("session:first", intent.taskInput), logicalSessionId: "session:first" };
    };
    const api = f.make();
    const catalog = await api.projectWorkerSessionOptions(identity, projectId, new URLSearchParams({ providerId: input.providerId }));
    assert.equal(catalog.sourceSessionId, "");
    assert.equal(catalog.project.id, projectId);
    await assert.rejects(api.createProjectWorkerSession(identity, projectId, {
      ...request, permissions: { sandbox: "read-only", approvalPolicy: "never" }
    }), { code: "INVALID_TASK_CREATION" });
    const value = await api.createProjectWorkerSession(identity, projectId, request, () => identity);
    assert.equal(value.status, "completed");
    assert.equal(value.sessionId, "");
    assert.deepEqual(value.workerSessionResult, { workerSessionId: "session:first", sessionId: "session:first", logicalSessionId: "session:first", projectId });
    assert.deepEqual(await f.make().createProjectWorkerSession(identity, projectId, request, () => identity), value);
    await assert.rejects(api.createProjectWorkerSession(identity, projectId, { ...request, title: "New" }), { code: "IDEMPOTENCY_CONFLICT" });
    await assert.rejects(api.createProjectWorkerSession(identity, projectId, { ...request, permissions: undefined }),
      { code: "IDEMPOTENCY_CONFLICT" });
    await assert.rejects(api.createWorkerSession(identity, "session:test", request), { code: "INVALID_TASK_CREATION" });
    assert.equal(calls, 1);
  } finally { await f.close(); }
});

test("same-project creations can finish out of order with independent receipts and first messages", async t => {
  const f = await fixture();
  t.after(f.close);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const messages = [];
  const operations = [];
  f.taskCreation.create = async (_source, { taskInput, operationID }) => {
    operations.push(operationID);
    if (taskInput.title === "First") {
      started.resolve();
      await release.promise;
    }
    const id = "session:" + taskInput.title;
    return { session: createdWorker(id, taskInput), logicalSessionId: id };
  };
  const api = f.make({ admitReliableMessage: async (id, message) => {
    messages.push([id, message.text]);
    return { accepted: true };
  } });
  const create = title => api.createProjectWorkerSession(identity, input.projectId,
    { ...input, title, requestId: "create_" + title, initialMessage: { text: "for " + title } }, () => identity);
  const first = create("First");
  try {
    await started.promise;
    const second = await create("Second");
    assert.equal(second.workerSessionResult.sessionId, "session:Second");
    assert.equal((await create("First")).status, "dispatching");
    assert.deepEqual(messages, [["session:Second", "for Second"]]);
  } finally {
    release.resolve();
  }
  assert.equal((await first).workerSessionResult.sessionId, "session:First");
  assert.equal((await create("Second")).workerSessionResult.sessionId, "session:Second");
  assert.equal(operations.length, 2);
  assert.notEqual(operations[0], operations[1]);
  assert.deepEqual(messages, [["session:Second", "for Second"], ["session:First", "for First"]]);
});

test("project task creation rejects forged actors, changed grants and missing roles", async () => {
  const f = await fixture();
  try {
    const api = f.make();
    f.store.createAgent({ id: "agent:outside", name: "Outside" });
    await assert.rejects(api.createProjectWorkerSession(identity, "work:another", input), { code: "TASK_OUTSIDE_PROJECT" });
    await assert.rejects(api.createProjectWorkerSession(identity, input.projectId, { ...input, sourceSessionId: "session:test" }),
      { code: "INVALID_TASK_CREATION" });
    await assert.rejects(api.createProjectWorkerSession(identity, input.projectId, { ...input, mainAgentId: "agent:missing" }),
      { code: "AGENT_NOT_FOUND" });
    await assert.rejects(api.createProjectWorkerSession(identity, input.projectId, input, () => ({ deviceId: "other" })),
      { code: "INVALID_CREDENTIAL" });
    assert.equal(f.calls(), 0);
  } finally { await f.close(); }
});

test("project creation accepts the first user message only on the new binding and journals admission failure", async t => {
  const f = await fixture();
  t.after(f.close);
  const events = [];
  f.taskCreation.create = async (_source, intent) => {
    assert.equal(intent.reasoningLevel, "high");
    assert.equal(intent.serviceTier, "priority");
    events.push("created");
    return { session: createdWorker("session:first", intent.taskInput), logicalSessionId: "session:first" };
  };
  const api = f.make({ admitReliableMessage: async (...args) => {
    events.push(args);
    if (args[1].text === "fail") throw Object.assign(new Error("busy"), { code: "SESSION_BUSY" });
    return { accepted: true };
  } });
  const create = request => api.createProjectWorkerSession(identity, input.projectId, request, () => identity);
  for (const text of ["first", "fail"]) {
    const request = { ...input, requestId: "create-" + text, initialMessage: { text, reasoningLevel: "high", serviceTier: "priority" } };
    const receipt = await create(request);
    assert.equal(receipt.status, text === "fail" ? "failed" : "completed");
    if (text === "fail") assert.equal(receipt.errorCode, "SESSION_BUSY");
    assert.deepEqual(await create(request), receipt);
    assert.deepEqual(events.splice(0), ["created", ["session:first", { text }, { type: "remote-client", deviceId: identity.deviceId }]]);
  }
});
