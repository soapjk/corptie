import {workWorkspaceTestStore} from "./helpers/workWorkspaceTestStore.mjs";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { WorkApplicationService } from "../src/application/workApplicationService.mjs";
import {
  WORK_CHAT_REPOSITORY_CHANGE_RULE,
  WorkChatContextService
} from "../src/application/workChatContextService.mjs";
import { WorkChatOperationService, workChatDynamicTools } from "../src/application/workChatDynamicTools.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { assertExplicitSessionKind, inferSessionKind, normalizeSessionKind } from "../src/utils/sessionKinds.mjs";

test("explicit empty, unknown, and legacy classifications are rejected at product write boundaries", async () => {
  for (const value of ["", "unknown", "legacy", null]) {
    assert.throws(() => assertExplicitSessionKind(value), { code: "SESSION_KIND_INVALID" });
  }
  const { directory, store } = await fixture();
  try {
    assert.throws(
      () => store.createSession({ id: "invalid", sessionKind: "unknown" }),
      { code: "SESSION_KIND_INVALID" }
    );
    store.createSession({ id: "valid", sessionKind: "assistantChat" });
    assert.throws(
      () => store.setSessionKind("valid", " "),
      { code: "SESSION_KIND_INVALID" }
    );
    assert.equal(store.getSession("valid").sessionKind, "assistantChat");
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("startup migration repairs illegal stored classifications from authoritative ownership", async () => {
  const directory = await mkdtemp(join(tmpdir(), "corptie-session-kind-migration-"));
  const dbPath = join(directory, "corptie.sqlite");
  const configPath = join(directory, "config.json");
  let store = new CorptieStore({ dbPath, configPath });
  try {
    await store.initialize({resolveDataPath:false,initializeRuntimeIndexes:false});
    const assistant = store.createAgent({ id: "agent:assistant", name: "Assistant", role: "assistant" });
    store.createSession({ id: "recoverable", agentId: assistant.agentId, sessionKind: "assistantChat" });
    store.createSession({ id: "unowned", sessionKind: "assistantChat" });
    store.db.run("UPDATE sessions SET session_kind = 'not-a-kind' WHERE id IN ('recoverable', 'unowned')");
    await store.close();

    store = new CorptieStore({ dbPath, configPath });
    await store.initialize({resolveDataPath:false,initializeRuntimeIndexes:false});

    assert.equal(store.getSession("recoverable").sessionKind, "assistantChat");
    assert.equal(store.getSession("unowned").sessionKind, "assistantChat");
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "corptie-work-chat-"));
  const store = new CorptieStore({ dbPath: join(directory, "corptie.sqlite"), configPath: join(directory, "config.json") });
  await store.initialize({resolveDataPath:false,initializeRuntimeIndexes:false});
  const contributor = store.createAgent({
    id: "agent:work-chat-default",
    name: "Work Chat Worker",
    role: "independentContributor"
  });
  const workService = new WorkApplicationService({ store:workWorkspaceTestStore(store) });
  return { directory, store, workService, contributor };
}

async function createWork(workService, contributor, input) {
  return (await workService.createWork({ ...input, contributorAgentIds: [contributor.agentId] }));
}

test("workChat is a distinct persisted Session kind bound to an Work without a Task", async () => {
  const { directory, store, workService, contributor } = await fixture();
  try {
    const work = (await createWork(workService, contributor, { name: "Work_Chat" }));
    store.createSession({ id: "chat", title: "Chat", agentId: "assistant", sessionKind: "assistantChat" });
    const session = store.bindSessionToWork("chat", work.id);
    assert.equal(session.sessionKind, "workChat");
    assert.equal(session.workId, work.id);
    assert.equal(session.taskId, null);
    assert.equal(normalizeSessionKind("workChat"), "workChat");
    assert.equal(inferSessionKind({ workId: work.id }), "workChat");
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("an Work keeps only its first bound Work Chat Session", async () => {
  const { directory, store, workService, contributor } = await fixture();
  try {
    const work = (await createWork(workService, contributor, { name: "Unique_Work_Chat" }));
    store.createSession({ id: "first-chat", title: "First", sessionKind: "assistantChat" });
    store.createSession({ id: "second-chat", title: "Second", sessionKind: "assistantChat" });

    const first = store.bindSessionToWork("first-chat", work.id);
    const reused = store.bindSessionToWork("second-chat", work.id);

    assert.equal(reused.id, first.id);
    assert.equal(store.getSession("second-chat").workId, null);
    assert.deepEqual(
      store.listSessionsByWork(work.id).filter((session) => session.sessionKind === "workChat").map((session) => session.id),
      ["first-chat"]
    );
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Work Chat context is bounded and includes traceable Work state", async () => {
  const { directory, store, workService, contributor } = await fixture();
  try {
    const work = (await createWork(workService, contributor, {
      name: "Ship_feature", description: "Delivery remains reliable across every path", profile: "software"
    }));
    (await workService.createTask({ workId: work.id, title: "Backend" }));
    const context = await new WorkChatContextService({ store:workWorkspaceTestStore(store) }).build(work.id);
    assert.equal(context.workId, work.id);
    assert.ok(context.prompt.includes("Delivery remains reliable"));
    assert.match(context.prompt, /Delivery remains reliable across every path/);
    assert.match(context.prompt, /Backend/);
    assert.ok(context.generatedAt);
    const again = await new WorkChatContextService({ store:workWorkspaceTestStore(store) }).build(work.id);
    assert.equal(again.prompt, context.prompt);
    assert.equal(context.contextSections.map(section => section.prompt).join("\n\n"), context.prompt);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Work Chat context forbids Task creation without a direct explicit user request", async () => {
  const { directory, store, workService, contributor } = await fixture();
  try {
    const work = (await createWork(workService, contributor, { name: "Delegated_implementation" }));
    const context = await new WorkChatContextService({ store:workWorkspaceTestStore(store) }).build(work.id);

    assert.ok(context.prompt.includes(WORK_CHAT_REPOSITORY_CHANGE_RULE));
    assert.match(context.prompt, /recommend doing them in a Task/);
    assert.match(context.prompt, /workflow recommendation, not a permission denial/);
    assert.match(context.prompt, /carry out the request in this Session when otherwise authorized/);
    assert.match(context.prompt, /Non-code changes, including repository configuration, may be performed directly/);
    assert.match(context.prompt, /Independent root Tasks require current direct-user turn evidence/);
    assert.match(context.prompt, /Child Tasks under an existing same-Work root may be created autonomously/);
    assert.match(context.prompt, /explicitly requests a new Task, its title, description, and acceptance criteria/);
    assert.match(context.prompt, /Task creation starts its Worker Session automatically/);
    assert.match(context.prompt, /never request or perform a separate start action/);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Work Chat repository delegation rule preserves non-mutating discussion scope", () => {
  assert.match(
    WORK_CHAT_REPOSITORY_CHANGE_RULE,
    /recommend doing them in a Task/
  );
  assert.match(
    WORK_CHAT_REPOSITORY_CHANGE_RULE,
    /Continue handling discussion, planning, status review, and non-code Work changes normally/
  );
  assert.doesNotMatch(WORK_CHAT_REPOSITORY_CHANGE_RULE, /Create a new Task in this Work with an assignee/);
});

test("Work Chat tools enforce the bound Work and contributor scope", async () => {
  const { directory, store, workService } = await fixture();
  try {
    const contributor = store.createAgent({ name: "IC", role: "independentContributor", provider: "codex" });
    const planner = store.createAgent({ name: "Planner", role: "independentContributor", provider: "codex" });
    const outsider = store.createAgent({ name: "Outside", role: "independentContributor", provider: "codex" });
    const work = (await workService.createWork({ name: "Scoped", contributorAgentIds: [contributor.agentId, planner.agentId] }));
    const other = (await createWork(workService, contributor, { name: "Other" }));
    const scopedItem = (await workService.createTask({ workId: work.id, title: "Scoped_item" }));
    const otherItem = (await workService.createTask({ workId: other.id, title: "Other_item" }));
    store.createSession({id:"session:work",agentId:contributor.agentId,workId:work.id,sessionKind:"workChat",provider:"codex-app-server"});
    store.createLogicalSessionRoute({logicalSessionId:"logical:work",legacySessionId:"session:work",providerId:"codex-app-server",providerThreadId:"work",providerSessionId:"session:work",boundCwd:directory,sessionName:"Work"});
    const starts = [];
    const service = new WorkChatOperationService({
      store:workWorkspaceTestStore(store),
      workService,
      contextService: new WorkChatContextService({ store:workWorkspaceTestStore(store) }),
      workSessionStartApplicationService: {
        start: (input) => { starts.push(input); return { session: { id: "worker" } }; }
      },
      defaultProviderId: "codex-app-server"
    });
    const metadata = {
      sessionKind: "workChat", workId: work.id, sessionId: "session:work"
    };
    const agents = await service.execute({ tool: "corptie_work_agents_list", metadata, arguments: {} });
    assert.deepEqual(new Set(agents.map((agent) => agent.agentId)), new Set([contributor.agentId, planner.agentId]));
    assert.equal(agents.find((agent) => agent.agentId === contributor.agentId).canStartTask, true);
    assert.equal(agents.find((agent) => agent.agentId === planner.agentId).canStartTask, true);
    assert.equal(agents.some((agent) => agent.agentId === outsider.agentId), false);
    await assert.rejects(service.execute({
      tool: "corptie_work_tasks_manage", metadata,
      arguments: { action: "create", title: "New_scoped_item" }
    }), { code: "TASK_CREATION_REQUIRES_SESSION_WORKFLOW" });
    await assert.rejects(() => service.execute({
      tool: "corptie_work_tasks_manage", metadata,
      arguments: { action: "get", task_id: otherItem.id }
    }), { code: "TASK_OUTSIDE_WORK" });
    await service.execute({
      tool: "corptie_work_task_start", metadata,
      arguments: {
        task_id: scopedItem.id, agent_id: contributor.agentId,
        resource_version: scopedItem.resource_version, provider_id: "codex-app-server",
        idempotency_key: "work-start:one"
      }
    });
    assert.equal(starts.length, 1);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Work Chat dynamic tools expose no arbitrary Task update or delete surface", () => {
  const names = workChatDynamicTools.map((tool) => tool.name);
  assert.deepEqual(names, ["corptie_work_context", "corptie_work_agents_list"]);
  assert.equal(names.some((name) => name.includes("manage") || name.includes("delete") || name.includes("update")), false);
});

test('Work Chat mutations recheck live scope and reconcile an uncertain committed reply once',async()=>{
 const f=await fixture();
 try{
  const work=await createWork(f.workService,f.contributor,{name:'Receipt_scope'});
  f.store.createSession({id:'work-chat:receipt',agentId:f.contributor.agentId,workId:work.id,sessionKind:'workChat',provider:'codex-app-server'});
  f.store.createLogicalSessionRoute({logicalSessionId:'logical:receipt',legacySessionId:'work-chat:receipt',providerId:'codex-app-server',providerThreadId:'receipt',providerSessionId:'work-chat:receipt',boundCwd:f.directory,sessionName:'Receipt'});
  const port=workWorkspaceTestStore(f.store);let writes=0;
  const interrupted={readWorkChatOperation:(...args)=>port.readWorkChatOperation(...args),
   readKnowledgeOperationReceipt:(...args)=>port.readKnowledgeOperationReceipt(...args),
   command:async(...args)=>{writes++;await port.command(...args);throw Object.assign(new Error('Lost reply'),{code:"STORE_WRITE_COMMITTED_RESULT_UNAVAILABLE", committed: true});}};
  const service=new WorkChatOperationService({store:interrupted,contextService:new WorkChatContextService({store:port}),workSessionStartApplicationService:{start:()=>assert.fail('No startup expected')}});
  const metadata={sessionId:'work-chat:receipt',workId:work.id};
  const result=await service.execute({metadata,tool:'corptie_work_update',arguments:{patch:{description:'Committed once'}}});
  assert.equal(result.description,'Committed once');assert.equal(writes,1);
  assert.equal(f.store.getWork(work.id).description,'Committed once');
  f.store.db.run('UPDATE sessions SET archived=1 WHERE id=?',[metadata.sessionId]);
  await assert.rejects(service.execute({metadata,tool:'corptie_work_agents_list'}),{code:'WORK_CHAT_SCOPE_CHANGED'});
  await assert.rejects(service.execute({metadata,tool:'corptie_work_update',arguments:{patch:{description:'Unauthorized'}}}),{code:'WORK_CHAT_SCOPE_CHANGED'});
  assert.equal(f.store.getWork(work.id).description,'Committed once');
 }finally{await f.store.close();await rm(f.directory,{recursive:true,force:true});}
});

test('Work Chat context reads keep scope checks in the same snapshot and cannot downgrade missing Sessions to bootstrap', async () => {
  const f = await fixture();
  try {
    const work = await createWork(f.workService, f.contributor, { name: 'Snapshot_scope' });
    const id = 'work-chat:context';
    f.store.createSession({ id, agentId: f.contributor.agentId, workId: work.id, sessionKind: 'workChat', provider: 'codex-app-server' });
    const route = f.store.createLogicalSessionRoute({ logicalSessionId: 'logical:context', legacySessionId: id,
      providerId: 'codex-app-server', providerThreadId: 'context', providerSessionId: id, boundCwd: f.directory, sessionName: 'Context' });
    const port = workWorkspaceTestStore(f.store);
    const service = new WorkChatOperationService({ store: port,
      contextService: { build: () => assert.fail('scope and context must not be separate database reads') },
      workSessionStartApplicationService: { start: () => assert.fail('no startup expected') } });
    assert.match((await service.execute({ metadata: { sessionId: id, workId: work.id }, tool: 'corptie_work_context' })).prompt, /Snapshot_scope/);
    const context = new WorkChatContextService({ store: port });
    await assert.rejects(context.build(work.id, { id: 'missing-session' }), { code: 'WORK_CHAT_SCOPE_CHANGED' });
    f.store.db.run("UPDATE provider_thread_bindings SET state='invalid' WHERE binding_id=?", [route.activeBinding.bindingId]);
    await assert.rejects(context.build(work.id, { id }), { code: 'WORK_CHAT_SCOPE_CHANGED' });
    f.store.db.run("UPDATE provider_thread_bindings SET state='active' WHERE binding_id=?", [route.activeBinding.bindingId]);
    f.store.db.run('UPDATE sessions SET archived=1 WHERE id=?', [id]);
    await assert.rejects(context.build(work.id, { id }), { code: 'WORK_CHAT_SCOPE_CHANGED' });
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});
