import {projectWorkspaceTestStore} from "./helpers/projectWorkspaceTestStore.mjs";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ProjectApplicationService } from "../src/application/projectApplicationService.mjs";
import { createSessionProviderAttachments } from "../src/application/sessionProviderAttachments.mjs";
import { createSessionProviderSwitchComposition } from "../src/agent-provider/bootstrap/sessionProviderSwitchComposition.mjs";
import {
  PROJECT_CHAT_REPOSITORY_CHANGE_RULE,
  ProjectChatContextService
} from "../src/application/projectChatContextService.mjs";
import { ProjectChatOperationService, projectChatDynamicTools } from "../src/application/projectChatDynamicTools.mjs";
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
  const directory = await mkdtemp(join(tmpdir(), "corptie-project-chat-"));
  const store = new CorptieStore({ dbPath: join(directory, "corptie.sqlite"), configPath: join(directory, "config.json") });
  await store.initialize({resolveDataPath:false,initializeRuntimeIndexes:false});
  const contributor = store.createAgent({
    id: "agent:project-chat-default",
    name: "Project Chat Worker",
    role: "independentContributor"
  });
  const projectService = new ProjectApplicationService({ store:projectWorkspaceTestStore(store) });
  return { directory, store, projectService, contributor };
}

test("projectChat is a distinct persisted Session kind bound to an Project without a Task", async () => {
  const { directory, store, projectService, contributor } = await fixture();
  try {
    const project = (await projectService.createProject({ name: "Work_Chat" }));
    store.createSession({ id: "chat", title: "Chat", agentId: "assistant", sessionKind: "assistantChat" });
    const session = store.bindSessionToProject("chat", project.id);
    assert.equal(session.sessionKind, "projectChat");
    assert.equal(session.projectId, project.id);
    assert.equal(session.workerSessionId, null);
    assert.equal(normalizeSessionKind("projectChat"), "projectChat");
    assert.equal(inferSessionKind({ projectId: project.id }), "projectChat");
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("an Project keeps only its first bound Project Chat Session", async () => {
  const { directory, store, projectService, contributor } = await fixture();
  try {
    const project = (await projectService.createProject({ name: "Unique_Work_Chat" }));
    store.createSession({ id: "first-chat", title: "First", sessionKind: "assistantChat" });
    store.createSession({ id: "second-chat", title: "Second", sessionKind: "assistantChat" });

    const first = store.bindSessionToProject("first-chat", project.id);
    const reused = store.bindSessionToProject("second-chat", project.id);

    assert.equal(reused.id, first.id);
    assert.equal(store.getSession("second-chat").projectId, null);
    assert.deepEqual(
      store.listSessionsByProject(project.id).filter((session) => session.sessionKind === "projectChat").map((session) => session.id),
      ["first-chat"]
    );
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Project Chat context is bounded and includes traceable Project state", async () => {
  const { directory, store, projectService, contributor } = await fixture();
  try {
    const project = (await projectService.createProject({
      name: "Ship_feature", description: "Delivery remains reliable across every path", profile: "software"
    }));
    (await projectService.createWorkerSession({ projectId: project.id, title: "Backend" }));
    const context = await new ProjectChatContextService({ store:projectWorkspaceTestStore(store) }).build(project.id);
    assert.equal(context.projectId, project.id);
    assert.ok(context.prompt.includes("Delivery remains reliable"));
    assert.match(context.prompt, /Delivery remains reliable across every path/);
    assert.match(context.prompt, /Backend/);
    assert.ok(context.generatedAt);
    const again = await new ProjectChatContextService({ store:projectWorkspaceTestStore(store) }).build(project.id);
    assert.equal(again.prompt, context.prompt);
    assert.equal(context.contextSections.map(section => section.prompt).join("\n\n"), context.prompt);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Project Chat context forbids Task creation without a direct explicit user request", async () => {
  const { directory, store, projectService, contributor } = await fixture();
  try {
    const project = (await projectService.createProject({ name: "Delegated_implementation" }));
    const context = await new ProjectChatContextService({ store:projectWorkspaceTestStore(store) }).build(project.id);

    assert.ok(context.prompt.includes(PROJECT_CHAT_REPOSITORY_CHANGE_RULE));
    assert.match(context.prompt, /recommend doing them in a task session/);
    assert.match(context.prompt, /recommendation does not restrict your authority/);
    assert.match(context.prompt, /carry out the request in this Session when otherwise authorized/);
    assert.match(context.prompt, /Non-code changes, including repository configuration, may be performed directly/);
    assert.match(context.prompt, /You may create independent TaskSessions without a new user message/);
    assert.match(context.prompt, /Child task sessions under an existing same-Project root may be created autonomously/);
    assert.match(context.prompt, /explicitly requests a new task session, record the scope and verification expected/);
    assert.match(context.prompt, /Creation starts the same Session automatically/);
    assert.match(context.prompt, /Never request or perform a separate start action/);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Project Chat repository delegation rule preserves non-mutating discussion scope", () => {
  assert.match(
    PROJECT_CHAT_REPOSITORY_CHANGE_RULE,
    /recommend doing them in a task session/
  );
  assert.match(
    PROJECT_CHAT_REPOSITORY_CHANGE_RULE,
    /Continue handling discussion, planning, status review, and non-code Project changes normally/
  );
  assert.doesNotMatch(PROJECT_CHAT_REPOSITORY_CHANGE_RULE, /Create a new Task in this Project with an assignee/);
});

test("Project Chat tools enforce the bound Project independently of Role selection", async () => {
  const { directory, store, projectService } = await fixture();
  try {
    const contributor = store.createAgent({ name: "IC", role: "independentContributor", provider: "codex" });
    const outsider = store.createAgent({ name: "Outside", role: "independentContributor", provider: "codex" });
    const project = (await projectService.createProject({ name: "Scoped" }));
    const other = (await projectService.createProject({ name: "Other" }));
    const scopedItem = (await projectService.createWorkerSession({ projectId: project.id, title: "Scoped_item" }));
    const otherItem = (await projectService.createWorkerSession({ projectId: other.id, title: "Other_item" }));
    store.createSession({id:"session:project",agentId:contributor.agentId,projectId:project.id,sessionKind:"projectChat",provider:"codex-app-server"});
    store.createLogicalSessionRoute({logicalSessionId:"logical:project",legacySessionId:"session:project",providerId:"codex-app-server",providerThreadId:"project",providerSessionId:"session:project",boundCwd:directory,sessionName:"Project"});
    const starts = [];
    const service = new ProjectChatOperationService({
      store:projectWorkspaceTestStore(store),
      projectService,
      contextService: new ProjectChatContextService({ store:projectWorkspaceTestStore(store) }),
      projectSessionStartApplicationService: {
        start: (input) => { starts.push(input); return { session: { id: "worker" } }; }
      },
      defaultProviderId: "codex-app-server"
    });
    const metadata = {
      sessionKind: "projectChat", projectId: project.id, sessionId: "session:project"
    };
    const context = await service.execute({ tool: "corptie_project_context", metadata, arguments: {} });
    assert.doesNotMatch(context.prompt, /contributorAgentIds|primaryAgentId|contributors/);
    await assert.rejects(service.execute({
      tool: "corptie_project_tasks_manage", metadata,
      arguments: { action: "create", title: "New_scoped_item" }
    }), { code: "TASK_CREATION_REQUIRES_SESSION_WORKFLOW" });
    await assert.rejects(() => service.execute({
      tool: "corptie_project_tasks_manage", metadata,
      arguments: { action: "get", worker_session_id: otherItem.id }
    }), { code: "TASK_OUTSIDE_PROJECT" });
    await service.execute({
      tool: "corptie_project_task_start", metadata,
      arguments: {
        worker_session_id: scopedItem.id, agent_id: outsider.agentId,
        resource_version: scopedItem.ownership_revision, provider_id: "codex-app-server",
        idempotency_key: "project-start:one"
      }
    });
    assert.equal(starts.length, 1);
    assert.equal(starts[0].assigneeAgentId, outsider.agentId);
    assert.equal(starts[0].sourceSessionId,"logical:project");
    assert.equal(starts[0].workerSessionId,scopedItem.id);
    for (const stale of [{logicalSessionId:scopedItem.id},{providerBindingId:"foreign"},{routingVersion:-1}]) {
      await assert.rejects(service.execute({tool:"corptie_project_context",metadata:{...metadata,...stale}}),
        {code:"PROJECT_CHAT_SCOPE_CHANGED"});
    }
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Project Chat dynamic tools expose no arbitrary Task update or delete surface", () => {
  const names = projectChatDynamicTools.map((tool) => tool.name);
  assert.deepEqual(names, ["corptie_project_context"]);
  assert.equal(names.some((name) => name.includes("manage") || name.includes("delete") || name.includes("update")), false);
});

test('Project Chat mutations recheck live scope and reconcile an uncertain committed reply once',async()=>{
 const f=await fixture();
 try{
  const project=await f.projectService.createProject({name:'Receipt_scope'});
  f.store.createSession({id:'project-chat:receipt',agentId:f.contributor.agentId,projectId:project.id,sessionKind:'projectChat',provider:'codex-app-server'});
  f.store.createLogicalSessionRoute({logicalSessionId:'logical:receipt',legacySessionId:'project-chat:receipt',providerId:'codex-app-server',providerThreadId:'receipt',providerSessionId:'project-chat:receipt',boundCwd:f.directory,sessionName:'Receipt'});
  const port=projectWorkspaceTestStore(f.store);let writes=0;
  const interrupted={readProjectChatOperation:(...args)=>port.readProjectChatOperation(...args),
   readKnowledgeOperationReceipt:(...args)=>port.readKnowledgeOperationReceipt(...args),
   command:async(...args)=>{writes++;await port.command(...args);throw Object.assign(new Error('Lost reply'),{code:"STORE_WRITE_COMMITTED_RESULT_UNAVAILABLE", committed: true});}};
  const service=new ProjectChatOperationService({store:interrupted,contextService:new ProjectChatContextService({store:port}),projectSessionStartApplicationService:{start:()=>assert.fail('No startup expected')}});
  const metadata={sessionId:'project-chat:receipt',projectId:project.id};
  const result=await service.execute({metadata,tool:'corptie_project_update',arguments:{patch:{description:'Committed once'}}});
  assert.equal(result.description,'Committed once');assert.equal(writes,1);
  assert.equal(f.store.getProject(project.id).description,'Committed once');
  f.store.db.run('UPDATE sessions SET archived=1 WHERE id=?',[metadata.sessionId]);
  await assert.rejects(service.execute({metadata,tool:'corptie_project_context'}),{code:'PROJECT_CHAT_SCOPE_CHANGED'});
  await assert.rejects(service.execute({metadata,tool:'corptie_project_update',arguments:{patch:{description:'Unauthorized'}}}),{code:'PROJECT_CHAT_SCOPE_CHANGED'});
  assert.equal(f.store.getProject(project.id).description,'Committed once');
 }finally{await f.store.close();await rm(f.directory,{recursive:true,force:true});}
});

test("Project Chat allows only its current Provider switch to prepare context and unlocks on preparation failure", async t => {
  const f = await fixture();
  t.after(async () => { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); });
  const project = await f.projectService.createProject({ name: "Switch_scope" });
  const id = "project-chat:switch", providerId = "claude-sdk", target = "codex-app-server";
  const session = f.store.createSession({ id, agentId: f.contributor.agentId, projectId: project.id,
    sessionKind: "projectChat", provider: providerId, status: "complete" });
  const route = f.store.createLogicalSessionRoute({ logicalSessionId: "logical:switch", legacySessionId: id,
    providerId, providerThreadId: "thread:original", providerSessionId: id, boundCwd: f.directory, sessionName: "Switch" });
  const store = projectWorkspaceTestStore(f.store);
  const context = new ProjectChatContextService({ store });
  const attachments = createSessionProviderAttachments({ projectChatContextService: context });
  const denied = { code: "PROJECT_CHAT_SCOPE_CHANGED" };
  const transitionId = "transition:chat";
  let proof;
  const coordinator = createSessionProviderSwitchComposition({
    store, agentProviderRegistry: { resolveId: value => value },
    sessionBindingRepository: { resolve: () => ({ sessionId: id, providerId, providerSessionId: id,
      logicalSessionId: route.logicalSessionId, metadata: { session } }) },
    collaborationCore: { getAgentForSession: () => f.contributor },
    toolHostService: {
      usesFixedGateway: () => true,
      async prepareSession(provider, metadata) {
        assert.equal(provider, target);
        proof = metadata.providerSwitch;
        assert.deepEqual(proof, { transitionId, targetProviderId: target, agentId: f.contributor.agentId });
        const options = await attachments.withProjectChatCodexContext({}, metadata);
        assert.match(options.developerInstructions, /Switch_scope/);
        await assert.rejects(context.build(project.id, { id }), denied);
        await assert.rejects(context.build(project.id, null, proof), denied);
        for (const wrong of [{ transitionId: "stale" }, { targetProviderId: providerId }, { agentId: "other" }]) {
          await assert.rejects(context.build(project.id, { id }, { ...proof, ...wrong }), denied);
        }
        f.store.db.run("UPDATE workspace_transitions SET source_routing_version=source_routing_version+1 WHERE transition_id=?", [transitionId]);
        await assert.rejects(context.build(project.id, { id }, proof), denied);
        throw new Error("injected preparation failure");
      }
    },
    emitEvent() {}
  });
  await assert.rejects(coordinator.switchProvider(id, { providerId: target, transitionId }), /injected preparation failure/);
  assert.equal(f.store.getWorkspaceTransition(transitionId).phase, "failed");
  const after = f.store.getLogicalSession(route.logicalSessionId);
  assert.equal(after.transitionState, null);
  assert.equal(after.activeBinding.bindingId, route.activeBinding.bindingId);
  await assert.rejects(context.build(project.id, { id }, proof), denied);
  assert.match((await context.build(project.id, { id })).prompt, /Switch_scope/);
});

test('Project Chat context reads keep scope checks in the same snapshot and cannot downgrade missing Sessions to bootstrap', async () => {
  const f = await fixture();
  try {
    const project = await f.projectService.createProject({ name: 'Snapshot_scope' });
    const id = 'project-chat:context';
    f.store.createSession({ id, agentId: f.contributor.agentId, projectId: project.id, sessionKind: 'projectChat', provider: 'codex-app-server' });
    const route = f.store.createLogicalSessionRoute({ logicalSessionId: 'logical:context', legacySessionId: id,
      providerId: 'codex-app-server', providerThreadId: 'context', providerSessionId: id, boundCwd: f.directory, sessionName: 'Context' });
    const port = projectWorkspaceTestStore(f.store);
    const service = new ProjectChatOperationService({ store: port,
      contextService: { build: () => assert.fail('scope and context must not be separate database reads') },
      projectSessionStartApplicationService: { start: () => assert.fail('no startup expected') } });
    assert.match((await service.execute({ metadata: { sessionId: id, projectId: project.id }, tool: 'corptie_project_context' })).prompt, /Snapshot_scope/);
    const task = f.store.createWorkerSession({ projectId: project.id, mainAgentId: f.contributor.agentId, title: 'Context_worker' });
    f.store.createSession({ id: task.id, workerSessionId: task.id, agentId: f.contributor.agentId, projectId: project.id,
      sessionKind: 'worker', provider: 'codex-app-server' });
    f.store.createLogicalSessionRoute({ logicalSessionId: task.id, legacySessionId: task.id,
      providerId: 'codex-app-server', providerThreadId: 'worker-context', providerSessionId: task.id, boundCwd: f.directory, sessionName: 'Worker' });
    const metadata = { sessionId: task.id, projectId: project.id };
    const worker = await service.execute({ metadata, tool: 'corptie_project_context' });
    assert.match(worker.prompt, /Snapshot_scope/);
    assert.doesNotMatch(worker.prompt, /Project Chat code and repository workflow/);
    await assert.rejects(service.execute({metadata, tool:'corptie_project_update', arguments:{patch:{description:'Not a chat'}}}),
      {code:'PROJECT_CHAT_SCOPE_CHANGED'});
    const context = new ProjectChatContextService({ store: port });
    await assert.rejects(context.build(project.id, { id: 'missing-session' }), { code: 'PROJECT_CHAT_SCOPE_CHANGED' });
    f.store.db.run("UPDATE provider_thread_bindings SET state='invalid' WHERE binding_id=?", [route.activeBinding.bindingId]);
    await assert.rejects(context.build(project.id, { id }), { code: 'PROJECT_CHAT_SCOPE_CHANGED' });
    f.store.db.run("UPDATE provider_thread_bindings SET state='active' WHERE binding_id=?", [route.activeBinding.bindingId]);
    f.store.db.run('UPDATE sessions SET archived=1 WHERE id=?', [id]);
    await assert.rejects(context.build(project.id, { id }), { code: 'PROJECT_CHAT_SCOPE_CHANGED' });
  } finally { await f.store.close(); await rm(f.directory, { recursive: true, force: true }); }
});
