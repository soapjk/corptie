import { ArtifactService } from "../src/application/artifactService.mjs";
import { hasArtifactAccess } from "../src/application/artifactAuthorization.mjs";
import { ClientResourceDatabase } from "../src/store/clientResourceDatabase.mjs";
import { TaskDeletionService } from "../src/application/taskDeletionService.mjs";
import { createTaskDeletionBackgroundWork } from "../src/application/taskDeletionBackgroundWork.mjs";
import { createTaskWorktreeOperations } from "../src/application/taskWorktreeOperations.mjs";
import { GitWorkspaceManager } from "../src/runtime/gitWorkspaceManager.mjs";
import { createGitWorkspaceSnapshot } from "../src/utils/gitWorktreeInventory.mjs";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import { ManagedSandboxStartupCoordinator } from "../src/application/managedSandboxStartupCoordinator.mjs";
import { pruneSessionCleanupReceipts, RECEIPT_RETENTION_MS } from "../src/store/storeWriteReceipts.mjs";
import { setTimeout as waitForCleanup } from "node:timers/promises";
import {testWorkerAt} from "./helpers/testWorkerAt.mjs";
import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdir,mkdtemp,realpath,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {CorptieStore} from '../src/store/corptieStore.mjs';
import {AsyncCorptieStore} from '../src/store/asyncCorptieStore.mjs';
import {AsyncCollaborationCore} from '../src/application/asyncCoordinationServices.mjs';
import {AgentProviderRegistry} from '../src/agent-provider/agentProviderRegistry.mjs';
import {CallbackAgentProvider} from '../src/agent-provider/callbackAgentProvider.mjs';
import {AGENT_PROVIDER_CAPABILITIES as C} from '../src/agent-provider/contracts.mjs';
import {createSessionApplicationComposition} from '../src/application/sessionApplicationComposition.mjs';
import {createSessionErasure, createSessionErasureRecovery} from '../src/application/sessionErasureService.mjs';
import {ProjectApplicationService} from '../src/application/projectApplicationService.mjs';
import {createControlPlaneProjection} from '../src/application/controlPlaneProjection.mjs';

test("committing deletion retires the old live send even before the open window refreshes", async t => {
  const f = await fixture(t, {worker: true});
  const {store, input} = f;
  const cached = await f.resolve(input.id);
  cached.ordinaryScopeEpoch = store.ordinaryMessageEpoch(cached);
  const unrelated = { sessionId: "session:unrelated", ordinaryScopeEpoch: cached.ordinaryScopeEpoch };
  const rejected = { code: "SESSION_NOT_AVAILABLE", dispatchState:"not_sent" };
  const claim = store.beginAuthorizedWorkerSessionDeletion(input.id, {
    actor:{type:"user", id:"user:local-macos"}, mode:"safe", deleteWorktree:false,
    target:{workerSessionId:input.id, projectId:input.projectId, sessionIds:[input.id]}
  }, "deletion:stale-window");
  assert.throws(() => store.assertOrdinarySendAllowed(cached), rejected);
  await claim;
  for (const state of ["deleting", "delete_failed"]) {
    if (state === "delete_failed") await store.markWorkerSessionDeletion(input.id, state, "cleanup failed");
    assert.throws(() => store.assertOrdinarySendAllowed(cached), rejected);
    assert.doesNotThrow(() => store.assertOrdinarySendAllowed(unrelated));
    await assert.rejects(store.assertSessionMessageDispatchAllowed(cached, {kind:"user",source:{type:"desktop"}}),
      { code:"SESSION_UNAVAILABLE" });
    assert.equal((await store.getSessionReferenceData(input.id, {prepareMessage:true})).preparedMessagePolicy, undefined);
  }
});

async function fixture(t,{lostAcknowledgement=false,providerFailures=0,worker=false,discussion=false}={}){
 const directory=await mkdtemp(join(tmpdir(),'corptie-delete-consistency-'));
 const paths={dbPath:join(directory,'db.sqlite'),configPath:join(directory,'config.json'),dataRoot:directory};
 const seed=new CorptieStore(paths);await seed.initialize();
 const agent=seed.createAgent({name:'Deletion_worker',role:'independentContributor'});
 const input={id:'session:delete',title:'Delete_test',provider:'test',agentId:agent.agentId,sessionKind:'assistantChat',external:{provider:'test',threadId:'native:delete'}};
 if (discussion) {
  const project=seed.createProject({name:"测试"});
  Object.assign(input,{sessionKind:"projectChat",projectId:project.id,title:"测试_Chat",status:"complete"});
 } else if (worker) {
  const project=seed.createProject({name:"History_project"});
  seed.createWorkerSession({id:input.id,title:input.title,projectId:project.id,mainAgentId:agent.agentId});
  Object.assign(input,{sessionKind:"worker",workerSessionId:input.id,projectId:project.id});
 }
 seed.createSession(input);seed.createSession({id:'session:unrelated',title:'Unrelated',provider:'test',sessionKind:'assistantChat'});
 seed.createLogicalSessionRoute({logicalSessionId:input.workerSessionId ?? 'logical:delete',legacySessionId:input.id,sessionKind:input.sessionKind,projectId:input.projectId,providerThreadId:'native:delete',providerSessionId:'native:delete',providerId:'test',bindingId:'binding:delete',boundCwd:directory,sessionName:'Delete_test'});
 seed.upsertTimelineItemProjection(input.id,{id:'item:delete',type:'agentMessage',text:'Preserved until commit'});
 let store=new AsyncCorptieStore({...paths,readConcurrency:1,startupTimeoutMs:10000,...(lostAcknowledgement?{
  createWorker: testWorkerAt(new URL('./fixtures/messageDomainDelayedAcknowledgementWorker.mjs',import.meta.url)),writeTimeoutMs:250,
  config:{messageDomainTestFault:{method:'removeSessionApplicationBinding',delayMs:1000}}
 }: {})});
 t.after(async()=>{await store.close();await seed.close();await rm(directory,{recursive:true,force:true});});
 await store.initialize();let core=new AsyncCollaborationCore({store});await core.bindSession({agentId:agent.agentId,sessionId:input.id});
 const calls=[],events=[],timeline=[];let notifications=0;
 const registry=new AgentProviderRegistry([new CallbackAgentProvider({id:'test',displayName:'Test',transport:'test',capabilities:[C.SESSION_DELETE]},
  {deleteSession:async reference=>{calls.push(reference.providerSessionId);if(providerFailures-- > 0)throw new Error("offline provider");return {};}})]);
 // Production resolves this DTO from the same named Worker snapshot. No test
 // connection is consulted by the application reference or mutation paths.
 const resolve=async requested=>{
  const data=await store.getSessionReferenceData(requested);if(!data)return null;
  const binding=data.logical?.activeBinding;
  return {sessionId:data.sessionId,logicalSessionId:data.logical?.logicalSessionId??null,requestedSessionId:requested,
   bindingId:binding?.bindingId??null,routingVersion:data.logical?.routingVersion??null,
   providerId:binding?.providerId??'test',providerSessionId:binding?.providerSessionId??data.sessionId,
   metadata:{session:data.session,providerMetadata:binding?.providerMetadata??{}}};
 };
 const application=(options={})=>createSessionApplicationComposition({store,agentProviderRegistry:registry,sessionBindingRepository:{resolve},collaborationCore:core,emitEvent:(...args)=>events.push(args),...options});
 store.setStateDirtyListener(()=>notifications++);store.setTimelineDirtyListener(change=>timeline.push(change));
 return {directory,seed,input,agent,calls,events,timeline,resolve,application,get store(){return store;},get core(){return core;},get notifications(){return notifications;},
  restart:async()=>{await store.close();store=new AsyncCorptieStore({...paths,readConcurrency:1,startupTimeoutMs:10000});await store.initialize();core=new AsyncCollaborationCore({store});}};
}

function recoverDiscussions(f, errors) {
  const service = f.application();
  return createSessionErasureRecovery({store: f.store,
    deleteSession: (id, context) => service.deleteSession(id, context),
    logError: (_, error) => errors.push(error.message)});
}

function assertDiscussionErased({seed, input}) {
  assert.equal(seed.selectOne("SELECT 1 FROM sessions WHERE id=?", [input.id]), null);
  assert.equal(seed.selectOne("SELECT 1 FROM logical_sessions WHERE logical_session_id='logical:delete'"), null);
  assert.equal(seed.selectOne("SELECT 1 FROM session_items WHERE session_id=?", [input.id]), null);
  assert.equal(seed.selectOne("SELECT 1 FROM provider_thread_bindings WHERE binding_id='binding:delete'"), null);
  assert.equal(seed.selectOne("SELECT 1 FROM session_erasure_jobs WHERE session_id=?", [input.id]), null);
  assert.ok(seed.getSession('session:unrelated'));
  assert.deepEqual(seed.selectAll("PRAGMA foreign_key_check"), []);
}

test("project discussion erasure is atomic with project deletion and resumes after a Provider failure", async t => {
  const f = await fixture(t, {discussion:true, providerFailures:1});
  const {seed, input, store} = f;
  const projects = new ProjectApplicationService({store});
  const pending = seed.createWorkerSession({projectId:input.projectId, title:"Pending", mainAgentId:f.agent.agentId});
  const errors = [];
  const recover = recoverDiscussions(f, errors);
  await recover();
  await assert.rejects(projects.deleteProject(input.projectId, "stale"), {code:"PROJECT_IMPACT_CHANGED"});
  seed.db.run(`CREATE TRIGGER fail_discussion_erasure BEFORE INSERT ON session_erasure_jobs
    BEGIN SELECT RAISE(ABORT,'discussion erasure failed'); END`);
  try {
    await assert.rejects(projects.deleteProject(input.projectId), /discussion erasure failed/);
  } finally { seed.db.run("DROP TRIGGER fail_discussion_erasure"); }
  assert.ok(seed.getProject(input.projectId));
  assert.ok(seed.getWorkerSession(pending.id));
  assert.ok(seed.getSession(input.id));
  assert.equal(await store.readSessionErasure(input.id), null);
  assert.deepEqual(f.calls, []);

  await projects.deleteProject(input.projectId);
  assert.equal(seed.getProject(input.projectId), null);
  assert.equal(seed.getWorkerSession(pending.id), null);
  assert.equal(seed.getSession(input.id), null);
  await recover();
  assert.deepEqual(errors, ["offline provider"]);
  assert.equal((await store.readSessionErasure(input.id)).threads[0].providerSessionId, "native:delete");
  await f.restart();
  await recoverDiscussions(f, errors)();
  assert.deepEqual(errors, ["offline provider"]);
  assert.deepEqual(f.calls, ["native:delete", "native:delete"]);
  assertDiscussionErased(f);
});

test("project discussion recovery checks the missing project and exact Session again before permanent erasure", async t => {
  const f = await fixture(t, {discussion:true});
  const {store, seed, input} = f;
  const {projectId} = input;
  seed.updateProject(projectId, {status:"archived"});
  assert.deepEqual(await store.listOrphanProjectDiscussions(), []);
  assert.equal(await store.retireDeletedProjectDiscussion(projectId, input.id), null);
  assert.ok(seed.getSession(input.id));
  // Reproduce a pre-fix deletion, with no erasure job and a live discussion.
  seed.db.run("DELETE FROM projects WHERE id=?", [projectId]);
  assert.deepEqual(await store.listOrphanProjectDiscussions(), [{projectId,sessionId:input.id}]);
  assert.equal(await store.retireDeletedProjectDiscussion(projectId, "session:unrelated"), null);
  assert.ok(seed.getSession(input.id));
  const errors = [];
  const recover = recoverDiscussions(f, errors);
  seed.db.run("UPDATE sessions SET status='running' WHERE id=?", [input.id]);
  await recover();
  assert.deepEqual(errors.splice(0), ["SESSION_BUSY"]);
  assert.deepEqual(f.calls, []);
  assert.ok(seed.getSession(input.id));
  seed.closeSession(input.id);
  await recover();
  await recover();
  assert.deepEqual(errors, []);
  assert.deepEqual(f.calls, ["native:delete"]);
  assertDiscussionErased(f);
  assert.deepEqual(await store.listOrphanProjectDiscussions(), []);
});

for (const delegated of [false,true]) test("worker deletion keeps the primary route until its delegates retire (delegated="+delegated+")", async t=>{
  const f=await fixture(t,{worker:true});
  const workerId=f.input.workerSessionId;
  f.seed.closeSession(f.input.id);
  const shadowId="session:shadow";
  if (delegated) {
    const projectId=f.input.projectId, agentId=f.agent.agentId;
    f.seed.createWorkerSession({id:shadowId,title:"Delegate",projectId,mainAgentId:agentId});
    f.seed.createSession({id:shadowId,workerSessionId:shadowId,sessionKind:"worker",projectId,agentId,
      title:"Delegate",provider:"test",status:"complete"});
    f.seed.createLogicalSessionRoute({logicalSessionId:shadowId,legacySessionId:shadowId,sessionKind:"worker",projectId,
      providerThreadId:"native:shadow",providerSessionId:"native:shadow",providerId:"test",bindingId:"binding:shadow",
      boundCwd:f.directory,sessionName:"Delegate"});
    f.seed.db.run(`INSERT INTO coordination_shadow_sessions
      (main_session_id,parent_worker_session_id,shadow_session_id,state,scope_json,created_at,updated_at)
      VALUES(?,?,?,'ready','{}','now','now')`,[workerId,workerId,shadowId]);
    f.seed.upsertTimelineItemProjection(shadowId,{id:"shadow:item",type:"agentMessage",text:"Delegate message"});
    assert.deepEqual((await f.store.listSessionsByWorkerSession(workerId)).map(s=>s.id),[workerId,shadowId]);
  }
  const app=f.application();
  const sandbox=new ManagedSandboxStartupCoordinator({store:f.store,providerProjectSessionPort:{},root:join(f.directory,"spaces")});
  f.seed.upsertTimelineItemProjection("session:unrelated",{id:"item:other",type:"agentMessage",text:"Stay"});
  const deletion=new TaskDeletionService({store:f.store,authorize:()=>true,
    inspectWorktree:async()=>({status:"none",worktree:null}), removeWorktree:()=>assert.fail("no checkout"),
    handleArtifacts:({artifacts})=>assert.deepEqual(artifacts,[]),
    deleteSession:(...args)=>app.deleteSessionForWorkerSessionDeletion(...args),
    cleanupExecutionSpaces:async (id,operationId)=>{
      assert.equal((await f.store.getWorkerSession(id)).deletion_status,"deleting");
      if (delegated) assert.equal(f.seed.upsertTimelineItemProjection(shadowId,{id:"late",type:"agentMessage",text:"Late"}),false);
      await sandbox.cleanupForWorkerSessionDeletion(id,operationId);
    }});
  const actor={type:"user",id:"user:local-macos"}, input={idempotencyKey:"delete-worker",mode:"force",acknowledgeDataLoss:true};
  const {operation}=await deletion.request(workerId,input,actor);
  await deletion.inFlight.get(operation.operationId);
  const settled=await deletion.getOperation(operation.operationId);
  assert.equal(settled.state,"succeeded",settled.errorMessage);
  assert.deepEqual(settled.result.resources.deletedSessionIds,delegated?[shadowId,f.input.id]:[f.input.id]);
  assert.equal((await deletion.request(workerId,input,actor)).idempotentReplay,true);
  assert.deepEqual(f.calls,delegated?["native:shadow","native:delete"]:["native:delete"]);
  assert.equal(f.seed.selectOne("SELECT 1 FROM sessions WHERE id IN (?,?)",[workerId,shadowId]),null);
  assert.equal(f.seed.selectOne("SELECT 1 FROM session_items WHERE session_id IN (?,?)",[workerId,shadowId]),null);
  assert.equal(f.seed.selectOne("SELECT 1 FROM coordination_shadow_sessions WHERE main_session_id=?",[workerId]),null);
  assert.equal(f.seed.selectOne("SELECT deletion_status FROM logical_sessions WHERE logical_session_id=?",[workerId]).deletion_status,"deleted");
  assert.equal(f.seed.selectOne("SELECT text FROM session_items WHERE session_id='session:unrelated'").text,"Stay");
});

test("receipt pages survive restart and leave unrelated history and sync revisions intact", async t=>{
  const f=await fixture(t), {seed,input}=f;
  const ref=await f.resolve(input.id);
  await f.store.removeSessionApplicationBinding(ref,{providerDeleted:true});
  await assert.rejects(f.store.advanceSessionErasure(input.id,"complete"),{code:"SESSION_HISTORY_CLEANUP_PENDING"});
  while ((await f.store.drainSessionErasurePage(input.id))?.historyPage!=null) {}
  seed.runInTransaction(()=>{
    for(let i=0;i<350;i++){
      const owner=i===349?"session:unrelated":i%2?input.id:ref.logicalSessionId;
      seed.db.run("INSERT INTO store_write_receipts VALUES(?,?,?,?)",["bulk:"+i,"test","{}","now"]);
      seed.db.run("INSERT INTO store_write_receipt_owners VALUES(?,?)",[owner,"bulk:"+i]);
      seed.db.run("INSERT INTO session_sync_summary_changes VALUES(?,?,?)",["scope",i,owner]);
      seed.db.run("INSERT INTO state_change_log VALUES(?,'session',?,'upsert','now')",[100000+i,owner]);
    }
  });
  const count=()=>seed.selectOne("SELECT count(*) n FROM store_write_receipt_owners WHERE owner_id IN (?,?)",
    [input.id,ref.logicalSessionId]).n;
  const before=count();
  assert.deepEqual(await f.store.advanceSessionErasure(input.id,"complete"),{pendingReceipts:true});
  assert.ok(count()<before && count()>=before-128);
  assert.ok(seed.selectOne("SELECT 1 FROM erased_session_ids WHERE id=?",[input.id]));
  assert.ok(await f.store.readSessionErasure(input.id));
  await f.restart();
  await f.application().deleteSession(input.id);
  assert.equal(count(),0);
  assert.equal(await f.store.readSessionErasure(input.id),null);
  assert.equal(seed.selectOne("SELECT count(*) n FROM session_sync_summary_changes WHERE project_id='scope' AND session_id=''").n,349);
  assert.equal(seed.selectOne("SELECT count(*) n FROM state_change_log WHERE revision>=100000 AND entity_type='protocol' AND entity_id=''").n,349);
  assert.ok(seed.selectOne("SELECT 1 FROM store_write_receipts WHERE request_id='bulk:349'"));
  assert.ok(seed.selectOne("SELECT 1 FROM state_change_log WHERE revision=100349 AND entity_id='session:unrelated'"));
  assert.ok(seed.selectOne("SELECT 1 FROM session_sync_summary_changes WHERE revision=349 AND session_id='session:unrelated'"));
  assert.deepEqual(f.calls,[]);
});

async function cleanupFixture(t) {
  const f=await fixture(t);
  const actor={type:"user",id:"user:local-macos"};
  const projectId=f.seed.createProject({name:"Clean"}).id;
  const add = name => {
    const id="session:"+name;
    const task=f.seed.createWorkerSession({id,title:name,projectId,mainAgentId:f.agent.agentId});
    f.seed.upsertSession({id,title:name,provider:"test",agentId:f.agent.agentId,status:"complete",
      sessionKind:"worker",projectId,workerSessionId:task.id});
    f.seed.createLogicalSessionRoute({logicalSessionId:id,legacySessionId:id,sessionKind:"worker",projectId,providerThreadId:"native:"+name,
      providerSessionId:"native:"+name,providerId:"test",bindingId:"binding:"+name,boundCwd:f.directory,sessionName:name});
    f.seed.db.run("INSERT INTO session_turns(session_id,binding_id,routing_version,turn_id,execution_status,updated_at) VALUES (?,?,1,?,'completed',?)",
      [id,"binding:"+name,"turn:"+name,new Date().toISOString()]);
    return task.id;
  };
  return {f,api:cleanupService(f).quick,add,actor,projectId};
}

function cleanupService(f) {
  const app=f.application();
  return new TaskDeletionService({store:f.store,authorize:()=>true,
    inspectWorktree:async()=>({status:"none",worktree:null}),canEraseSession:(...args)=>app.canEraseSession(...args),
    deleteSession:(...args)=>app.deleteSessionForWorkerSessionDeletion(...args),
    removeWorktree:()=>assert.fail("no checkout"),handleArtifacts:()=>assert.fail("no document disposal")});
}

function singleCleanup(api,actor,projectId,workerSessionId,intent="single") {
  const target = {workerSessionId,logicalSessionId:workerSessionId};
  const scope = {projectId,intent};
  return {
    async preview() {
      const {items} = await api.handle("preview",{...scope,verify:intent==="single",targets:[target]},actor);
      return items[0];
    },
    async submit({stamp},requestId = "delete-single") {
      await api.handle("submit",{...scope,requestId,targets:[{...target,stamp}]},actor);
      for(let n=0;n<500 && api.pending.size;n++) await waitForCleanup(10);
      const result = await api.handle("status",requestId,actor);
      assert.equal(result.finished,true,JSON.stringify(result));
      return result.items[0];
    }
  };
}

test("a completed session with an interrupted queued request can be deleted after cancelling just that message", async t => {
  const {f,add,actor,projectId} = await cleanupFixture(t);
  const id = add("queued"), other = add("other");
  f.seed.db.run("UPDATE logical_sessions SET coordination_enabled=1 WHERE logical_session_id=?", [id]);
  const ref = await f.store.readCoordinationRequestReference(id);
  const messageId = "operation:queued", message = {text:"queued", images:[]};
  const source = {type:"remote-client", messageId};
  const {delivery,task} = await f.store.admitUserMessage({sessionId:id, agentId:f.agent.agentId,
    binding:f.seed.getLogicalSession(id).activeBinding, messageId, deliveryId:"delivery:queued",
    text:message.text, source, content:message});
  const request = await f.store.command("coordinationRequestAdmit", [ref,message,source,delivery,task]);
  const [wake] = await f.store.readPendingCoordinationEffects({kinds:["coordination.request"]});
  await f.store.claimCoordinationEffect(wake.effectId);
  await f.restart();
  await f.store.recoverCoordinationEffects({limit:100});
  await f.store.command("coordinationRequestRecover", []);
  const single = singleCleanup(cleanupService(f).quick,actor,projectId,id);
  const retained = await single.preview();
  assert.equal(retained.state, "retained");
  assert.equal(retained.reason, "MESSAGE_QUEUE_PENDING");
  assert.equal(retained.stamp, null);
  assert.equal((await f.store.readMessageQueue(id)).count, 1);
  assert.deepEqual(f.calls, []);

  const [replacement] = await f.store.readPendingCoordinationEffects({kinds:["coordination.request"]});
  assert.equal(replacement.input.requestId, request.request_id);
  await f.store.command("coordinationRequestCancel", [id,request.request_id,true]);
  assert.equal(await f.store.command("coordinationRequestPrepareRun", [replacement.input.requestId]), null);
  assert.equal((await f.store.readMessageQueue(id)).count, 0);
  assert.equal(f.seed.getMessageDelivery(delivery.deliveryId).status, "cancelled");
  const ready = await single.preview();
  assert.equal(ready.state, "eligible", JSON.stringify(ready));
  assert.equal((await single.submit(ready)).state, "deleted");
  assert.deepEqual(f.calls, ["native:queued"]);
  assert.equal(f.seed.getSession(id), null);
  assert.ok(f.seed.getSession(other));
});

test("single deletion retains private versions in Resources without granting project access", async t=>{
  const {f,api,add,actor,projectId}=await cleanupFixture(t);
  const id=add("owner"), peer=add("peer");
  const artifacts = new ArtifactService({store:f.seed,contentRoot:join(f.directory,"artifacts")});
  await artifacts.initialize();
  const user={kind:"local_user",actorId:actor.id,projectId};
  const file = await artifacts.create(user,{title:"Preserved",content:"original",scope:"session",
    visibility:"session_private",boundSessionId:id});
  const {artifactId,versions:[version]}=file;
  const single=singleCleanup(api,actor,projectId,id);
  const batch=await api.handle("preview",{intent:"batch",projectId},actor);
  assert.equal(batch.items.find(item=>item.workerSessionId===id).reason,"ARTIFACT_ATTACHED");
  const preview=await single.preview();
  assert.equal(preview.state,"eligible",JSON.stringify(preview));
  const result=await single.submit(preview);
  assert.equal(result.state,"deleted",JSON.stringify(result));
  assert.equal(f.seed.getSession(id),null);
  const catalog=new ClientResourceDatabase(f.seed,true);
  const list=catalog.list(new URLSearchParams({projectId}));
  assert.equal(list.counts.all,1);
  assert.equal(list.items[0].id,artifactId);
  assert.ok(!list.items[0].capabilities.includes("publish"));
  assert.ok(catalog.detail(artifactId,1));
  const record=f.seed.getArtifact(artifactId);
  assert.equal(record.visibility,"session_private");
  assert.equal(record.boundSessionId,null);
  assert.equal(hasArtifactAccess({kind:"worker",projectId,sessionId:peer},record,f.seed),false);
  assert.equal(hasArtifactAccess({...user,projectId:"other"},record,f.seed),false);
  assert.equal(f.seed.getArtifactVersion(artifactId,1).storageKey,version.storageKey);
  const read=await artifacts.get(user,artifactId,{version:1,contentHash:version.contentHash,
    turnExecutionId:"resources:test:preserved",userRead:true});
  assert.equal(read.content,"original");
  assert.deepEqual(f.seed.selectAll("PRAGMA foreign_key_check"),[]);
});

test("single deletion retires a stopped session's checklist, mailbox and idle schedules but protects live work",async t=>{
  const {f,api,add,actor,projectId}=await cleanupFixture(t);
  const id=add("stopped"), other=add("visible");
  const db=f.seed.db;
  const single=singleCleanup(api,actor,projectId,id);
  for (const status of ["failed","cancelled"]) {
    db.run("UPDATE session_turns SET execution_status=? WHERE session_id=?",[status,id]);
    assert.equal((await single.preview()).state,"eligible");
    const batch=await api.handle("preview",{intent:"batch",projectId},actor);
    assert.equal(batch.items.find(item=>item.workerSessionId===id).reason,"TASK_NOT_FINISHED");
  }
  db.run(`INSERT INTO execution_checklist_plans(plan_id,worker_session_id,owner_session_id,instruction_id,body_json,updated_at)
    VALUES('open',?,?,?,'{"steps":[{"status":"pending"}]}','now')`,[id,id,id]);
  db.run(`INSERT INTO session_mailbox_messages(message_id,recipient_session_id,source_type,source_id,intent,created_at,updated_at)
    VALUES('note',?,'system','notice','notification','now','now')`,[id]);
  assert.equal((await single.preview()).state,"eligible");
  db.run("UPDATE session_mailbox_messages SET manual_requested=1 WHERE message_id='note'");
  assert.equal((await single.preview()).state,"eligible");
  db.run("UPDATE session_mailbox_messages SET manual_requested=0,intent='response_required' WHERE message_id='note'");
  assert.equal((await single.preview()).state,"eligible");
  const batchReason=async()=>(await api.handle("preview",{intent:"batch",projectId},actor)).items
    .find(item=>item.workerSessionId===id).reason;
  assert.equal(await batchReason(),"WAITING_INPUT");
  db.run("UPDATE logical_sessions SET parent_logical_session_id=? WHERE logical_session_id=?",[id,other]);
  assert.equal((await single.preview()).reason,"RELATED_SESSIONS");
  db.run("UPDATE logical_sessions SET parent_logical_session_id=NULL WHERE logical_session_id=?",[other]);
  db.run(`INSERT INTO execution_checklist_runtime(plan_id,enabled,state,responsible_session_id,body_json,updated_at)
    VALUES('open',1,'waiting_dependency',?,'{}','now')`,[id]);
  const before=await single.preview();
  assert.equal(before.state,"eligible");
  db.run(`INSERT INTO session_automations(automation_id,logical_session_id,message_json,schedule_type,timezone,environment,created_at,updated_at,next_run_at)
    VALUES('alarm',?,'{}','once','UTC','test','now','now','2026-01-01')`,[id]);
  assert.equal(await batchReason(),"AUTOMATION_PENDING");
  assert.equal((await single.preview()).state,"eligible");
  const claim={environment:"test",now:"2026-02-01",leaseUntil:"2999-01-01",leaseOwner:"test"};
  db.run("UPDATE logical_sessions SET deletion_status='deleting' WHERE logical_session_id=?",[id]);
  assert.deepEqual(f.seed.claimDueScheduledSessionTasks(claim),[]);
  db.run("UPDATE logical_sessions SET deletion_status=NULL WHERE logical_session_id=?",[id]);
  assert.equal(f.seed.claimDueScheduledSessionTasks(claim).length,1);
  assert.equal((await single.submit(before,"leased-alarm")).reason,"SESSION_BUSY");
  assert.ok(f.seed.getSession(id));
  assert.deepEqual(f.calls,[]);
  db.run("UPDATE session_automations SET lease_owner=NULL,lease_expires_at=NULL WHERE automation_id='alarm'");
  const result=await single.submit(await single.preview());
  assert.equal(result.state,"deleted",JSON.stringify(result));
  assert.equal(f.seed.getSession(id),null);
  assert.ok(f.seed.getSession(other));
  assert.equal(f.seed.getScheduledSessionTask("alarm"),null);
  assert.deepEqual(f.seed.selectAll("SELECT * FROM session_mailbox_messages WHERE message_id='note'"),[]);
  assert.deepEqual(f.seed.selectAll("SELECT * FROM execution_checklist_plans WHERE plan_id='open'"),[]);
});

test("completed conflict cleanup retries an old failed operation after a merged change, stopping only its occupants",
  {skip:!["darwin", "linux"].includes(process.platform), timeout:30000}, async t => {
    const f = await fixture(t, {worker:true});
    const id = f.input.id, jobId = "worktree_integration:cleanup";
    const root = await realpath(f.directory);
    const mainPath = join(root, "main"), path = join(root, "conflict");
    const exec = promisify(execFile);
    const git = async (cwd, ...args) => (await exec("git", ["-C", cwd, "-c", "user.name=Fixture",
      "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", ...args])).stdout.trim();
    await mkdir(mainPath);
    await git(mainPath, "init", "-b", "main");
    await writeFile(join(mainPath, ".gitignore"), ".build/\n*.node\n");
    await git(mainPath, "add", ".gitignore");
    await git(mainPath, "commit", "-m", "initial");
    await git(mainPath, "worktree", "add", "-b", "integration/resolve", path);
    await git(path, "commit", "--allow-empty", "-m", "resolution");
    await git(mainPath, "merge", "--ff-only", "integration/resolve");
    const previous = await git(mainPath, "rev-parse", "HEAD");
    await mkdir(join(path, ".build"));
    await writeFile(join(path, ".build", "cache"), "build cache");
    await writeFile(join(path, "corptie_native.node"), "binary");
    const snapshot = await createGitWorkspaceSnapshot(mainPath);
    f.seed.upsertGitWorkspaceSnapshot(snapshot);
    const source = snapshot.worktrees.find(tree => !tree.isMain);
    const main = snapshot.worktrees.find(tree => tree.isMain);
    f.seed.db.run("UPDATE sessions SET status='complete',cwd=? WHERE id=?", [path,id]);
    f.seed.db.run(`UPDATE logical_sessions SET active_workspace_id=?,repository_id=?,processing_source='worktree_management',
      processing_job_id=? WHERE logical_session_id=?`, [source.worktreeId,snapshot.repository.id,jobId,id]);
    const job = await f.store.createWorktreeIntegrationJob({id:jobId,repositoryId:snapshot.repository.id,
      status:"completed",phase:"completed",planFingerprint:"pin",details:{
        plan:{targetWorktreeId:main.worktreeId,targetBranchName:main.branchName,items:[]},
        conflictAutomation:{workerSessionId:id,sessionId:id,workspaceId:source.worktreeId,workspaceBranch:source.branchName}
      }});

    const children = [];
    try {
      for (const cwd of [path, join(path, ".build"), mainPath]) {
        const child = spawn(process.execPath, ["-e", "console.log('ready');setInterval(()=>{},1000)"],
          {cwd,stdio:["ignore","pipe","ignore"]});
        children.push(child);
        await once(child.stdout, "data");
      }
      const ops = createTaskWorktreeOperations({store:f.store,gitWorkspaces:new GitWorkspaceManager({store:f.store}),
        repositoryApplicationService:{requireRepository:async()=>({mainPath})}});
      const app = f.application();
      const service = new TaskDeletionService({store:f.store,
        authorize:({actor,task})=>f.store.readWorkerSessionDeletionAuthorization(actor,task.id),
        backgroundProject:createTaskDeletionBackgroundWork({store:f.store}),
        inspectWorktree:ops.inspectWorkerSessionWorktree,removeWorktree:ops.removeWorkerSessionDeletionWorktree,
        deleteSession:(...args)=>app.deleteSessionForWorkerSessionDeletion(...args),
        handleArtifacts:({artifacts})=>assert.deepEqual(artifacts,[])});
      const background = service.backgroundProject;
      service.backgroundProject = {cancelWakeups() {}, stopOccupants() {
        throw Object.assign(new Error("busy"),{code:"TASK_BACKGROUND_WORK_RUNNING"});
      }};
      await assert.rejects(service.requestConflictCleanup(job), {code:"TASK_BACKGROUND_WORK_RUNNING"});
      const failed = await f.store.getWorkerSessionDeletionOperationByKey(id, "conflict-cleanup:"+jobId);
      assert.equal(failed.input.target.headOid,previous);
      assert.equal((await f.store.getWorkerSession(id)).deletion_status,"delete_failed");
      assert.ok(children.every(child => child.signalCode === null && child.exitCode === null));
      f.seed.db.run("UPDATE session_deletion_operations SET input_json=json_remove(input_json,'$.target.directory') WHERE operation_id=?",
        [failed.operationId]);
      await git(path, "commit", "--allow-empty", "-m", "updated resolution");
      await git(mainPath, "merge", "--ff-only", source.branchName);
      const head = await git(mainPath, "rev-parse", "HEAD");
      assert.notEqual(head,previous);
      service.backgroundProject = background;
      const receipt = await service.requestConflictCleanup(job);
      assert.equal(receipt.operationId,failed.operationId);
      assert.equal(receipt.state, "succeeded");
      assert.equal(receipt.result.cleanup.forced, false);
      assert.equal(receipt.result.cleanup.branchDeleted, true);
      assert.deepEqual(f.calls, ["native:delete"]);
      assert.equal(await f.store.getWorkerSession(id), null);
      assert.equal(await git(mainPath, "rev-parse", "HEAD"), head);
      assert.equal(await git(mainPath, "branch", "--list", source.branchName), "");
      await assert.rejects(realpath(path), {code:"ENOENT"});
      assert.ok(children.slice(0,2).every(child => child.signalCode || child.exitCode !== null));
      assert.equal(children[2].signalCode, null);
      assert.equal(children[2].exitCode, null);
    } finally {
      for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  });

async function occupiedCheckout(t, kind) {
  const {f,api,add,actor,projectId}=await cleanupFixture(t);
  const id=add("occupied"), path=join(await realpath(f.directory),"checkout");
  await mkdir(path);
  f.seed.db.run(`INSERT INTO workspaces(workspace_id,kind,ownership,created_at,updated_at)
    VALUES('space:one','linkedLocal','userManaged','now','now');
    INSERT INTO git_repositories(repository_id,workspace_id,common_git_dir,discovered_at,last_validated_at)
    VALUES('repo:one','space:one','/one/.git','now','now');
    INSERT INTO git_worktrees(worktree_id,repository_id,path,canonical_path,is_main,availability,inventory_version,observed_at)
    VALUES('tree:main','repo:one','/one','/one',1,'available','1','2001')`);
  f.seed.db.run(`INSERT INTO git_worktrees(worktree_id,repository_id,path,canonical_path,availability,dedicated,inventory_version,observed_at)
    VALUES('tree:one','repo:one',?,?,'available',1,'1','2001')`,[path,path]);
  f.seed.db.run("UPDATE logical_sessions SET active_workspace_id='tree:one' WHERE logical_session_id=?",[id]);
  const events=[], service=api.deletion;
  const dirty=kind==="dirty";
  service.inspectWorktree=async()=>({status:"available",repositoryId:"repo:one",worktree:{
    worktreeId:"tree:one",path,branchName:"task/one",headOid:"abc",dirty,mergedIntoMain:true,
    statusSummary:dirty ? " M important.swift" : ""
  }});
  let pids=kind==="managed" ? [101] : [101,102];
  const failure=code=>Object.assign(new Error(code),{code});
  service.backgroundProject=createTaskDeletionBackgroundWork({
    store:f.store,
    releaseSession:async (session,root)=>{
      assert.equal(session,id);
      assert.equal(root,path);
      events.push("release");
      pids=pids.filter(pid=>pid!==101);
    },
    readStart:async()=>"start",
    probe:async (root,only)=>{
      assert.equal(root,path);
      assert.equal(events[0],"release","preview must not scan processes");
      if (kind==="inspection") throw failure("TASK_BACKGROUND_INSPECTION_FAILED");
      return pids.filter(pid=>!only || only===pid).map(pid=>({pid,path}));
    },
    processOwner:async pid=>pid===102 && kind!=="foreign",
    supervisor:{
      terminateOccupant:async (owner,{inScope})=>{
        assert.ok(await inScope(owner.pid));
        assert.equal(owner.kernelStartTime,"start");
        assert.equal(Object.hasOwn(owner,"pgid"),false);
        events.push(["terminate",owner.pid]);
        if (kind==="replaced") return {status:"pidReused"};
        if (kind==="incomplete") return {status:"stillRunning"};
        pids=pids.filter(pid=>pid!==owner.pid);
        return {status:"matchedExited"};
      }
    }
  });
  service.stopSession=()=>assert.fail("an occupant cannot authorize stopping a turn");
  service.removeWorktree=async ({workerSessionId,force})=>{
    assert.equal(workerSessionId,id);
    assert.equal(force,dirty);
    assert.deepEqual(pids,[]);
    events.push("git");
    if (kind==="late") throw failure("TASK_BACKGROUND_WORK_RUNNING");
    if (kind==="changed") throw failure("UNCOMMITTED_CHANGES");
    return {worktreeRemoved:true,sourceWorktreeId:"tree:one",sourcePath:path};
  };
  return {f,id,service,events,actor,projectId,single:singleCleanup(api,actor,projectId,id)};
}

for (const [kind,actions,kept] of [
  ["managed",["release","git"],false],
  ["mixed",["release",["terminate",102],"git"],false],
  ["foreign",["release"],true],
  ["inspection",["release"],true],
  ["replaced",["release",["terminate",102]],true],
  ["incomplete",["release",["terminate",102]],true],
  ["late",["release",["terminate",102],"git"],true]
]) test("single deletion handles checkout occupants only after submission: "+kind,async t=>{
  const {f,id,events,single}=await occupiedCheckout(t,kind);
  const preview=await single.preview();
  assert.equal(preview.state,"eligible",JSON.stringify(preview));
  assert.deepEqual(events,[]);
  const result=await single.submit(preview);
  assert.equal(result.state,"deleted",JSON.stringify(result));
  assert.equal(result.reason,kept ? "WORKTREE_RETAINED_FOR_PROCESS" : null);
  assert.deepEqual(events,actions);
  assert.deepEqual(f.calls,["native:occupied"]);
  assert.equal(f.seed.getSession(id),null);
  if (kept) assert.equal(f.seed.getGitWorktree("tree:one").availability,"available");
});

test("batch cleanup releases managed and detached occupants only after claiming the checkout",async t=>{
  const {f,id,events,service,actor,projectId}=await occupiedCheckout(t,"mixed");
  const batch=singleCleanup(service.quick,actor,projectId,id,"batch");
  const preview=await batch.preview();
  assert.equal(preview.state,"eligible",JSON.stringify(preview));
  assert.deepEqual(events,[]);
  const result=await batch.submit(preview,"delete-batch");
  assert.equal(result.state,"deleted",JSON.stringify(result));
  assert.deepEqual(events,["release",["terminate",102],"git"]);
  assert.deepEqual(f.calls,["native:occupied"]);
});

test("a new turn during undo prevents automatic release",async t=>{
  const {f,id,events,single,service,actor,projectId}=await occupiedCheckout(t,"mixed");
  const preview=await single.preview();
  const [item]=await f.store.readSessionCleanupCandidates(projectId,[{workerSessionId:id}]);
  const batch=await service.inspect(id,actor,null,true,{item});
  assert.equal(batch.status,"safe");
  f.seed.db.run("UPDATE session_turns SET execution_status='running' WHERE session_id=?",[id]);
  assert.equal((await single.submit(preview)).reason,"SESSION_BUSY");
  assert.deepEqual(events,[]);
  assert.deepEqual(f.calls,[]);
});

test("process handling cannot bypass a code change at the final Git check",async t=>{
  const {f,id,single}=await occupiedCheckout(t,"changed");
  const result=await single.submit(await single.preview());
  assert.equal(result.reason,"UNCOMMITTED_CHANGES");
  assert.ok(f.seed.getSession(id));
  assert.deepEqual(f.calls,[]);
});

test("reviewed deletion without explicit stop cannot signal a replacement process",async t=>{
  const {id,service,actor,events}=await occupiedCheckout(t,"replaced");
  const {selection}=await service.review(id,actor);
  assert.equal(Object.hasOwn(selection,"processKeys"),false);
  service.handleArtifacts=async()=>({});
  const {operation}=await service.request(id,{selection,mode:"safe",stopRunning:false},actor);
  await service.inFlight.get(operation.operationId);
  const result=await service.getOperation(operation.operationId);
  assert.equal(result.state,"failed",JSON.stringify(result));
  assert.equal(result.errorCode,"TASK_BACKGROUND_STOP_INCOMPLETE");
  assert.deepEqual(events,["release",["terminate",102]]);
});

test("confirming code loss can release occupants without requesting a session stop",async t=>{
  const {f,id,single,service,actor,events}=await occupiedCheckout(t,"dirty");
  assert.equal((await single.preview()).reason,"UNCOMMITTED_CHANGES");
  const {selection}=await service.review(id,actor);
  assert.equal(Object.hasOwn(selection,"processKeys"),false);
  assert.deepEqual(events,[]);
  service.handleArtifacts=async()=>({});
  const {operation}=await service.request(id,{selection,mode:"force",acknowledgeDataLoss:true,stopRunning:false},actor);
  await service.inFlight.get(operation.operationId);
  const result=await service.getOperation(operation.operationId);
  assert.equal(result.state,"succeeded",JSON.stringify(result));
  assert.deepEqual(events,["release",["terminate",102],"git"]);
  assert.deepEqual(f.calls,["native:occupied"]);
});

test("single deletion keeps the shared checkout and the other owner intact",async t=>{
  const {f,api,add,actor,projectId}=await cleanupFixture(t);
  api.deletion.backgroundProject={stopOccupants:assert.fail};
  const id=add("sharing"), other=add("staying");
  f.seed.db.run(`INSERT INTO workspaces(workspace_id,kind,ownership,created_at,updated_at)
    VALUES('space:shared','linkedLocal','userManaged','now','now');
    INSERT INTO git_repositories(repository_id,workspace_id,common_git_dir,discovered_at,last_validated_at)
    VALUES('repo:shared','space:shared','/shared/.git','now','now');
    INSERT INTO git_worktrees(worktree_id,repository_id,path,availability,inventory_version,observed_at)
    VALUES('tree:shared','repo:shared','/shared','available','1','now')`);
  f.seed.db.run("UPDATE logical_sessions SET active_workspace_id='tree:shared' WHERE logical_session_id IN (?,?)",[id,other]);
  const single=singleCleanup(api,actor,projectId,id);
  const preview=await single.preview();
  assert.equal(preview.state,"eligible",JSON.stringify(preview));
  const result=await single.submit(preview);
  assert.equal(result.state,"deleted",JSON.stringify(result));
  assert.ok(f.seed.getSession(other));
  assert.equal(f.seed.getLogicalSession(other).activeWorkspaceId,"tree:shared");
  assert.equal(f.seed.getGitWorktree("tree:shared").availability,"available");
  assert.deepEqual(f.calls,["native:sharing"]);
});

test("only the exact idle internal shadow is retired, before its owner",async t=>{
  const {f,api,add,actor,projectId}=await cleanupFixture(t);
  const id=add("primary"), shadow=add("shadow");
  const single=singleCleanup(api,actor,projectId,id);
  const initial=await single.preview();
  f.seed.db.run(`INSERT INTO coordination_shadow_sessions
    (main_session_id,parent_worker_session_id,shadow_session_id,state,scope_json,created_at,updated_at)
    VALUES(?,?,?,'ready','{}','now','now')`,[id,id,shadow]);
  assert.equal((await single.submit(initial,"changed-scope")).reason,"CLEANUP_SCOPE_CHANGED");
  f.seed.db.run("UPDATE session_turns SET execution_status='running' WHERE session_id=?",[shadow]);
  assert.equal((await single.preview()).reason,"SESSION_BUSY");
  assert.deepEqual(f.calls,[]);
  f.seed.db.run("UPDATE session_turns SET execution_status='completed' WHERE session_id=?",[shadow]);
  const preview=await single.preview();
  assert.equal(preview.state,"eligible",JSON.stringify(preview));
  const result=await single.submit(preview);
  assert.equal(result.state,"deleted",JSON.stringify(result));
  assert.deepEqual(f.calls,["native:shadow","native:primary"]);
  assert.equal(f.seed.getSession(id),null);
  assert.equal(f.seed.getSession(shadow),null);
});

for (const [finished,kept] of [[false,false],[true,false],[false,true],[true,true]]) test("restart after " + (finished ? "erasure commit" : "session freeze")
  + " resumes only the owned cleanup stage (occupied checkout retained="+kept+")", async t=>{
  const {f,add,id,actor,projectId}=kept ? await occupiedCheckout(t,"foreign") : await cleanupFixture(t);
  const workerSessionId=id ?? add("recover"), requestId="recover-quick";
  const intent=kept ? "single" : "batch";
  const [item]=await f.store.readSessionCleanupCandidates(projectId,[{workerSessionId}],"",intent);
  const {sessionId,logicalSessionId,stamp}=item;
  await f.store.enqueueSessionCleanup(actor,requestId,projectId,[{workerSessionId,logicalSessionId,stamp}],intent);
  const {operationId}=await f.store.claimSessionCleanupItem(actor,requestId,item,{
    version:1,workerSessionId,projectId,worktreeId:item.workspace,sessionIds:[sessionId],artifactIds:[]
  });
  await f.store.claimWorkerSessionDeletionPass(operationId);
  await f.store.updateWorkerSessionDeletionOperation(operationId,{state:"running",stage:"session_cleanup",
    ...(kept && {result:{cleanup:{worktreeRemoved:false,retainedForProcess:true}}})});
  const ref=await f.resolve(sessionId);
  await assert.rejects(f.store.removeSessionApplicationBinding(ref,{cleanupOperationId:"other"}),
    {code:"CLEANUP_SCOPE_CHANGED"});
  assert.ok(f.seed.getSession(sessionId));
  const job=await f.store.removeSessionApplicationBinding(ref,{cleanupOperationId:operationId});
  assert.equal(job.cleanupOperationId,operationId);
  assert.deepEqual(await f.store.listSessionErasures(null,{independentOnly:true}),[]);
  if (finished) {
    const app=f.application();
    const erase=()=>app.deleteSessionForWorkerSessionDeletion(sessionId,{source:"task-deletion",cleanupOperationId:operationId});
    f.seed.db.run(`CREATE TRIGGER reject_handoff BEFORE DELETE ON session_erasure_jobs
      BEGIN SELECT RAISE(ABORT,'interrupted cleanup handoff'); END`);
    await assert.rejects(erase(),/interrupted cleanup handoff/);
    assert.equal((await f.store.getWorkerSessionDeletionOperation(operationId)).stage,"session_cleanup");
    assert.deepEqual((await f.store.readSessionErasure(sessionId)).threads,[]);
    assert.ok(f.seed.selectOne("SELECT 1 FROM erased_session_ids WHERE id=?", [sessionId]));
    f.seed.db.run("DROP TRIGGER reject_handoff");
    await erase();
    assert.equal(await f.store.readSessionErasure(sessionId),null);
    assert.equal(f.seed.selectOne("SELECT 1 FROM erased_session_ids WHERE id=?", [sessionId]),null);
    const op=await f.store.getWorkerSessionDeletionOperation(operationId);
    assert.equal(op.stage,"finalizing");
    assert.equal(op.result.sessionErased,true);
    assert.deepEqual(f.calls,[kept ? "native:occupied" : "native:recover"]);
  } else {
    assert.deepEqual(f.calls,[]);
  }
  await f.restart();
  const service=cleanupService(f);
  const deleted=[];
  const erase=service.deleteSession;
  service.deleteSession=(id,context)=>{deleted.push(id);return erase(id,context);};
  assert.equal(await service.recoverInterruptedDeletions(),1);
  await Promise.all(service.inFlight.values());
  const receipt=await service.quick.handle("status",requestId,actor);
  assert.equal(receipt.items[0].state,"deleted",JSON.stringify(receipt));
  assert.equal(receipt.items[0].reason,kept ? "WORKTREE_RETAINED_FOR_PROCESS" : null);
  assert.deepEqual(deleted,finished ? [] : [sessionId]);
  assert.deepEqual(f.calls,[kept ? "native:occupied" : "native:recover"]);
  assert.equal(await service.recoverInterruptedDeletions(),0);
  assert.equal(f.seed.getWorkerSession(workerSessionId),null);
  assert.ok(f.seed.getSession("session:unrelated"));
});

test("quick cleanup ignores title and version changes, preserves new user input and deduplicates receipts",async t=>{
  const {f,api,add,actor,projectId}=await cleanupFixture(t);
  const clean=add("ready"), changed=add("changed"), busy=add("busy");
  f.seed.db.run("UPDATE session_turns SET execution_status='running' WHERE session_id='session:busy'");
  const {items}=await api.handle("preview",{intent:"batch",projectId},actor);
  assert.deepEqual(items.filter(i=>i.state==="eligible").map(i=>i.workerSessionId).sort(),[clean,changed].sort(),JSON.stringify(items));
  assert.equal(items.find(i=>i.workerSessionId===busy).state,"retained");
  const requestId="test-cleanup-001";
  const targets=items.filter(i=>i.stamp).map(({workerSessionId,logicalSessionId,stamp})=>({workerSessionId,logicalSessionId,stamp}));
  f.seed.renameSession(clean,"A harmless title change");
  f.seed.db.run("UPDATE logical_sessions SET ownership_revision=ownership_revision+1,updated_at=? WHERE logical_session_id=?",[new Date().toISOString(),clean]);
  f.seed.upsertTimelineItemProjection(changed,{id:"new-input",type:"userMessage",text:"keep this new request"});
  assert.equal((await api.handle("submit",{intent:"batch",projectId,targets,requestId},actor)).finished,false);
  await api.handle("submit",{intent:"batch",projectId,targets,requestId},actor);
  await assert.rejects(api.handle("submit",{intent:"batch",projectId,targets:targets.slice(1),requestId},actor),{code:"CLEANUP_REQUEST_CONFLICT"});
  await assert.rejects(api.handle("status",requestId,{type:"user",id:"user:paired-device:other"}),{code:"CLEANUP_NOT_FOUND"});
  for(let n=0;n<500 && api.pending.size;n++) await waitForCleanup(10);
  const result=await api.handle("status",requestId,actor);
  assert.equal(result.finished,true,JSON.stringify(result));
  assert.equal(result.items.find(i=>i.workerSessionId===clean).state,"deleted",JSON.stringify(result));
  assert.equal(result.items.find(i=>i.workerSessionId===changed).state,"retained");
  assert.deepEqual(f.calls,["native:ready"]);
  assert.equal(f.seed.getSession("session:ready"),null);
  assert.ok(f.seed.getSession("session:changed"));
  assert.ok(f.seed.getSession("session:busy"));
  assert.ok(f.seed.getSession("session:unrelated"));
  await f.restart();
  const stored=await f.store.readSessionCleanupBatch(actor.id,requestId);
  assert.equal(stored.find(i=>i.workerSessionId===clean).operationState,"succeeded");
  assert.deepEqual(await f.store.listPendingSessionCleanups(),[]);
  const dates=f.seed.selectAll("SELECT completed_at FROM session_cleanup_items WHERE request_id=?",[requestId]);
  assert.equal(dates.length,2);
  assert.ok(dates.every(row=>Number.isFinite(Date.parse(row.completed_at))));
  const due=Math.max(...dates.map(row=>Date.parse(row.completed_at)))+RECEIPT_RETENTION_MS;
  // Expire only complete batches, not the earlier members of a mixed batch.
  const other={type:"user",id:"user:paired-device:other"};
  await f.store.enqueueSessionCleanup(other,requestId,projectId,targets);
  await f.store.retainSessionCleanupItem(other.id,requestId,clean,"CLEANUP_SCOPE_CHANGED");
  await pruneSessionCleanupReceipts(f.seed,due);
  assert.equal((await f.store.readSessionCleanupBatch(actor.id,requestId)).length,2);
  await pruneSessionCleanupReceipts(f.seed,due+60000);
  assert.equal(f.seed.selectOne("SELECT 1 FROM session_cleanup_items WHERE actor_id=?",[actor.id]),null);
  assert.deepEqual(await f.store.readSessionCleanupBatch(actor.id,requestId),[]);
  assert.equal((await f.store.readSessionCleanupBatch(other.id,requestId)).length,2);
  assert.equal((await f.store.getWorkerSessionDeletionOperation(stored.find(i=>i.workerSessionId===clean).operationId)).state,"succeeded");
});

test("cleanup load: 100 sessions and 100000 items alongside independent writes",
  {skip:process.env.CORPTIE_CLEANUP_LOAD!=="1",timeout:180000},async t=>{
  const {f,api,add,actor,projectId}=await cleanupFixture(t);
  for (let i=0;i<100;i++) add("load"+i);
  const {items}=await api.handle("preview",{intent:"batch",projectId},actor);
  assert.equal(items.length,100);
  const large=items[0];
  f.seed.db.run(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<100000)
    INSERT INTO session_items(id,session_id,turn_id,turn_status,type,text,title,created_at)
    SELECT 'sample-'||i,?,'load','completed','agentMessage','test','load','2026-01-01T00:00:00Z' FROM n`,[large.sessionId]);
  let revision=0;
  const writes=async()=>{
    const ms=[];
    for(let i=0;i<200;i++) {
      const started=performance.now();
      await f.store.setRuntimeState("worktree:auto-follow:v1",{w:{revision:++revision,enabled:true}});
      ms.push(performance.now()-started);
      await waitForCleanup(5);
    }
    ms.sort((a,b)=>a-b);
    return {p95:ms[189],p99:ms[197],max:ms[199]};
  };
  const baseline=await writes();
  const current=await api.handle("preview",{intent:"batch",projectId},actor);
  const targets=current.items.map(({workerSessionId,logicalSessionId,stamp})=>({workerSessionId,logicalSessionId,stamp}));
  const requestId="cleanup-load";
  await api.handle("submit",{intent:"batch",projectId,targets,requestId},actor);
  const cleaning=await writes();
  // Now let erasure make real progress, then resume foreground traffic
  // mid-history. This measures both initial admission and preemption.
  let remaining=100000;
  for(let i=0;i<300 && remaining===100000;i++) {
    await waitForCleanup(50);
    if (f.seed.selectOne("SELECT 1 FROM session_erasure_jobs WHERE session_id=?",[large.sessionId])) {
      remaining=f.seed.selectOne("SELECT count(*) AS n FROM session_items WHERE session_id=?",[large.sessionId]).n;
    }
  }
  assert.ok(remaining>0 && remaining<100000,"large session must be draining");
  const duringHistory=await writes();
  t.diagnostic(JSON.stringify({baseline,cleaning,duringHistory,foreground:"setRuntimeState",unit:"ms"}));
  while(api.pending.size && !t.signal.aborted) await waitForCleanup(100);
  const result=await api.handle("status",requestId,actor);
  assert.equal(result.items.filter(item=>item.state==="deleted").length,100,JSON.stringify(result.items.find(i=>i.state!=="deleted")));
  assert.ok(f.seed.getSession("session:unrelated"));
  assert.equal(f.seed.selectOne("SELECT count(*) AS n FROM session_items WHERE session_id=?",[large.sessionId]).n,0);
});

test('failed final erasure page leaves a fenced, resumable job; retry retires exactly one Session',async t=>{
 const f=await fixture(t),{seed,input,agent}=f,service=f.application();
 seed.db.run(`CREATE TABLE observation_turn_executions(turn_execution_id TEXT, logical_session_id TEXT, provider_binding_id TEXT,raw_manifest_json TEXT);
  INSERT INTO observation_turn_executions VALUES ('one','logical:delete','old-binding',NULL),('two','session:unrelated','other',NULL)`);
 seed.db.run("CREATE TRIGGER reject_test_session_tombstone BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT,'injected late Session tombstone failure'); END");
 try{await assert.rejects(service.deleteSession('logical:delete'),/injected late Session tombstone failure/);}
 finally{seed.db.run('DROP TRIGGER reject_test_session_tombstone');}
 assert.equal(seed.getSession(input.id),null);
 assert.equal(seed.getItems(input.id).length,0);
 const pending=await f.store.readSessionErasure(input.id);
 assert.ok(pending.historyPage != null);
 assert.deepEqual(pending.threads,[]);
 assert.deepEqual(f.calls,['native:delete']);
 const result=await service.deleteSession('logical:delete');assert.equal(result.deleted,true);
 assert.deepEqual(f.calls,['native:delete']);assert.equal(seed.getSession(input.id),null);assert.equal(seed.getLogicalSession('logical:delete'),null);
 assert.equal(seed.getLogicalSessionByName('Delete_test'),null);assert.equal(await f.resolve(input.id),null);
 assert.deepEqual(seed.listActiveProviderSessionIds('test').filter(id=>id==='native:delete'),[]);assert.deepEqual(seed.getItems(input.id),[]);
 assert.equal((await f.core.getAgent(agent.agentId)).currentSessionId,null);assert.equal(f.notifications,1);
 assert.equal(f.timeline.length,1);assert.equal(f.timeline[0].quickMessagesGlobalChanged,true);
 const events=(await f.store.readPendingProductEventOutbox(100)).filter(event=>event.type==='SessionDeleted');
 assert.equal(events.length,1);assert.equal(events[0].payload.sessionId,input.id);
 assert.deepEqual(seed.selectAll("SELECT turn_execution_id FROM observation_turn_executions"),[{turn_execution_id:"two"}]);
 assert.equal(seed.getProviderThreadBinding('native:delete'),null);
 assert.equal(seed.selectOne('SELECT * FROM sessions WHERE id=?',[input.id]),null);
 assert.equal(seed.selectOne('SELECT * FROM logical_sessions WHERE logical_session_id=?',['logical:delete']),null);
 assert.equal(seed.selectOne('SELECT * FROM session_events WHERE session_id=?',[input.id]),null);
 const projection=createControlPlaneProjection({store:f.store,decorateSessionForClient:session=>session});
 assert.equal(await projection.readControlPlaneEntity('session',input.id),null);
 assert.equal(await f.store.upsertManagedProviderSession(input),null,'late Provider snapshots cannot resurrect a deleted Session');
 const revision=seed.stateRevision();assert.equal((await service.deleteSession('logical:delete')).deleted,true);
 assert.equal(f.calls.length,1);assert.equal(seed.stateRevision(),revision);assert.ok(seed.getSession('session:unrelated'));assert.deepEqual(seed.selectAll('PRAGMA foreign_key_check'),[]);
});

test('lost deletion commit ACK survives restart without replaying the Provider deletion or event',async t=>{
 const f=await fixture(t,{lostAcknowledgement:true});
 // The acknowledgement was lost but the commit receipt was not, so the delete is
 // decided as committed and reported instead of surfacing an undecided outcome.
 assert.equal((await f.application().deleteSession('logical:delete')).deleted,true);
 assert.equal(f.seed.getSession(f.input.id),null);assert.deepEqual(f.calls,['native:delete']);
 await f.restart();assert.equal((await f.application().deleteSession('logical:delete')).deleted,true);
 assert.deepEqual(f.calls,['native:delete']);
 const events=(await f.store.readPendingProductEventOutbox(100)).filter(event=>event.type==='SessionDeleted');assert.equal(events.length,1);
 assert.deepEqual(f.seed.selectAll('PRAGMA foreign_key_check'),[]);
});

test('task reclamation retries the retained Provider target after restart', async t => {
 const f = await fixture(t, {providerFailures:1});
 await assert.rejects(f.application().deleteSessionForWorkerSessionDeletion(f.input.id), /offline provider/);
 assert.equal(f.seed.getSession(f.input.id), null);
 assert.equal((await f.store.readSessionErasure(f.input.id)).threads.length, 1);
 await f.restart();
 assert.equal((await f.application().deleteSessionForWorkerSessionDeletion(f.input.id)).deleted,true);
 assert.deepEqual(f.calls,['native:delete','native:delete']);
 assert.deepEqual(await f.store.listSessionErasures(),[]);
});

test('restoring a pre-deletion database applies the receipt before serving history and retains the parent delivery', async t => {
 const f = await fixture(t);
 const ledger = join(f.directory,'session-erasures');
 const project = f.seed.createProject({name:'Parent_project'});
 const parent = f.seed.createWorkerSession({title:'Parent_delivery',projectId:project.id});
 f.seed.db.run(`INSERT INTO session_snapshots(id,worker_session_id,version,title,created_by_session_id,content_hash,created_at)
   VALUES(?,?,1,?,?,?,?)`,['snapshot:accepted',parent.id,'Delivered',f.input.id,'accepted-version',new Date().toISOString()]);
 await mkdir(ledger);
 const name = createHash('sha256').update(f.input.id).digest('hex')+'.json';
 await writeFile(join(ledger,name),JSON.stringify({sessionId:f.input.id,logicalSessionId:'logical:delete'}));
 const app = f.application({erasureDirectory:()=>ledger});
 await app.replaySessionErasures();
 assert.equal(f.seed.getSession(f.input.id),null);
 assert.equal(f.seed.selectOne("SELECT title FROM session_snapshots WHERE id='snapshot:accepted'").title,'Delivered');
 assert.equal((await app.deleteSession(f.input.id)).deleted,true);
 assert.deepEqual(f.calls,['native:delete']);
 assert.deepEqual(f.seed.selectAll('PRAGMA foreign_key_check'),[]);
});

test('task erasure resumes durable bounded history pages after restart',async t=>{
 const f=await fixture(t);
 for(let i=0;i<260;i++)f.seed.upsertTimelineItemProjection(f.input.id,{id:"large:"+i,type:"agentMessage",text:"history"});
 const ref=await f.resolve(f.input.id);
 const job=await f.store.removeSessionApplicationBinding(ref);
 assert.equal(job.historyPage,0);
 await f.store.drainSessionErasurePage(job.sessionId);
 assert.equal(f.seed.selectOne("SELECT count(*) n FROM session_items WHERE session_id=?",[job.sessionId]).n,133);
 await f.restart();
 assert.equal((await f.application().deleteSessionForWorkerSessionDeletion(job.sessionId)).deleted,true);
 assert.equal(f.seed.selectOne("SELECT count(*) n FROM session_items WHERE session_id=?",[job.sessionId]).n,0);
 assert.deepEqual(f.calls,["native:delete"]);
});

test('old phase-four jobs drain all inbox ownership paths in bounded commits and fence late events', async t => {
  const f = await fixture(t);
  const ref = await f.resolve(f.input.id);
  const insert = (id, session, logical, binding) => f.seed.db.run(
    `INSERT INTO provider_event_inbox(provider_id,provider_session_id,provider_event_id,binding_id,
      logical_session_id,session_id,routing_version,event_type,received_at,raw_payload_json,normalized_event_json,status)
      VALUES('test','thread',?,?,?,?,1,'event','now','{}','{}','received')`, [id,binding,logical,session]);
  for (let i = 0; i < 260; i++) insert('logical'+i,null,ref.logicalSessionId,'other');
  insert('binding',null,null,ref.bindingId);
  insert('session',f.input.id,null,'other');
  insert('keep','session:unrelated',null,'other');
  await f.store.removeSessionApplicationBinding(ref);
  f.seed.db.run("UPDATE session_erasure_jobs SET targets_json=json_set(targets_json,'$.historyPage',4)");
  const count = () => f.seed.selectOne('SELECT count(*) n FROM provider_event_inbox').n;
  const before = count();
  const job = await f.store.drainSessionErasurePage(f.input.id);
  assert.equal(job.historyPage,4);
  assert.equal(count(),before-128);
  await f.restart();
  await f.application().deleteSessionForWorkerSessionDeletion(f.input.id);
  assert.deepEqual(f.seed.selectAll('SELECT provider_event_id FROM provider_event_inbox'),[{provider_event_id:'keep'}]);
  const { ProviderEventIngestionService } = await import("../src/application/providerEventIngestionService.mjs");
  const service = new ProviderEventIngestionService({store:f.seed, resolveBinding:()=>null, project:()=>assert.fail()});
  const late = service.ingest({schemaVersion:1, providerId:"test", providerSessionId:"native:delete", bindingId:ref.bindingId,
    logicalSessionId:ref.logicalSessionId, routingVersion:1, providerEventId:"late", type:"turn.started", turnId:"late", payload:{}});
  assert.equal(late.code, "PROVIDER_BINDING_NOT_FOUND");
  assert.equal(count(), 1);
  assert.deepEqual(f.seed.selectAll('SELECT * FROM erased_provider_event_bindings'), []);
  assert.deepEqual(f.seed.selectAll("SELECT * FROM inbox_owner_bindings WHERE owner IN (?,?)",[ref.sessionId,ref.logicalSessionId]),[]);
});

test('legacy page four resumes indexed inbox cleanup through all three ownership paths',async t=>{
 const f=await fixture(t);
 const insert=(key,logical,physical,binding)=>f.seed.db.run(`INSERT INTO provider_event_inbox
   (provider_id,provider_session_id,provider_event_id,binding_id,logical_session_id,session_id,
    routing_version,event_type,received_at,raw_payload_json,normalized_event_json,status)
   VALUES('test','test',?,?,?,?,1,'test','now','{}','{}','applied')`,[key,binding,logical,physical]);
 for(let i=0;i<130;i++)insert('logical:'+i,'logical:delete',null,'other');
 insert('binding',null,null,'binding:delete');
 insert('physical',null,f.input.id,'other');
 insert('unrelated',null,'session:unrelated','other');
 const job=await f.store.removeSessionApplicationBinding(await f.resolve(f.input.id));
 for(let n=0;n<4;n++)await f.store.drainSessionErasurePage(job.sessionId);
 assert.equal((await f.store.readSessionErasure(job.sessionId)).historyPage,4);
 await f.store.drainSessionErasurePage(job.sessionId);
 assert.equal(f.seed.selectOne("SELECT count(*) n FROM provider_event_inbox WHERE logical_session_id='logical:delete'").n,2);
 await f.restart();
 await f.application().deleteSessionForWorkerSessionDeletion(job.sessionId);
 assert.deepEqual(f.seed.selectAll('SELECT provider_event_id FROM provider_event_inbox').map(r=>r.provider_event_id),['unrelated']);
});

test('the background sweep resumes old RESTRICT jobs, removing publish receipts and preserving artifacts', async t => {
  const { store, seed, input, agent, resolve } = await fixture(t);
  const { logicalSessionCleanupStage } = await import('../src/store/sessionErasure.mjs');
  const project = seed.createProject({ name: 'Deletion_project' });
  const logical = 'logical:delete';
  seed.db.run(`INSERT INTO artifacts(artifact_id,project_id,title,visibility,created_by_actor_id,created_at,updated_at)
    VALUES ('a',?,'sample','project_private','user','ts','ts')`, [project.id]);
  seed.db.run("INSERT INTO artifact_versions(artifact_id,version,byte_length,created_by_actor_id,created_at) VALUES ('a',1,0,'user','ts')");
  seed.db.run(`INSERT INTO artifact_references(reference_id,artifact_id,project_id,relation,version_policy,pinned_version,authorized_by_actor_id,authorized_at)
    VALUES ('r','a',?,'handoff','fixed',1,'user','ts')`, [project.id]);
  seed.db.run(`INSERT INTO artifact_session_publish_operations
    VALUES ('scope',?,?,'hash','key','fingerprint','a','r',1,'completed','ts')`, [project.id, logical]);
  seed.db.run(`INSERT INTO artifact_references(reference_id,artifact_id,project_id,session_id,relation,version_policy,pinned_version,authorized_by_actor_id,authorized_at)
    VALUES ('owned','a',?,?,'handoff','fixed',1,'user','ts')`, [project.id, input.id]);
  for (const id of ["owned","r"]) {
    seed.db.run(`INSERT INTO artifact_read_receipts VALUES (?, 'other', 'binding', 'turn', 'a', 1, 0, 1, 'text', ?, 'rev', 'ts')`,[id,id]);
  }
  seed.db.run("INSERT INTO child_progress_resolved_notices VALUES('notice',?,'ts')",[input.id]);
  // A suspended job has already retired its binding. Simulate only the old cursor.
  const job = await store.removeSessionApplicationBinding(await resolve(input.id));
  assert.equal(job.logicalSessionId, logical);
  assert.equal(seed.getSession(input.id), null);
  seed.db.run(`UPDATE session_erasure_jobs
    SET targets_json=json_set(targets_json, '$.historyPage', 99, '$.cleanupStage', ?)
    WHERE session_id=? AND logical_id=?`, [logicalSessionCleanupStage - 1, input.id, logical]);
  const available = () => store.listSessionErasures(null, { independentOnly: true });
  assert.deepEqual(await available(), [{ session_id: input.id }]);
  assert.equal((await store.drainSessionErasurePage(input.id)).cleanupStage, logicalSessionCleanupStage);
  assert.deepEqual(await available(), [{ session_id: input.id }]);
  assert.equal(seed.selectOne("SELECT COUNT(*) n FROM artifact_session_publish_operations").n, 1);
  while ((await store.drainSessionErasurePage(input.id))?.historyPage != null) {}
  assert.equal(seed.selectOne("SELECT COUNT(*) n FROM artifact_session_publish_operations").n, 0);
  assert.equal(seed.selectOne("SELECT COUNT(*) n FROM artifact_versions WHERE artifact_id='a'").n, 1);
  assert.equal(seed.selectOne("SELECT COUNT(*) n FROM artifact_references WHERE reference_id='r'").n, 1);
  assert.deepEqual(seed.selectAll("SELECT reference_id FROM artifact_read_receipts"),[{reference_id:"r"}]);
  assert.deepEqual(seed.selectAll("SELECT * FROM child_progress_resolved_notices"),[]);
  assert.deepEqual(seed.selectAll("PRAGMA foreign_key_check"), []);
});

test("erasure uses indexed ownership, preserves text mentions and rolls back with the deletion marker", async t => {
  const f = await fixture(t), {seed, input} = f;
  const service = f.application();
  const {encodeStoreWriteResult, recordStoreWriteReceipt, deleteOwnedWriteReceipts} =
    await import("../src/store/storeWriteReceipts.mjs");
  for (const [id, result] of [
    ["owned", {sessionId:input.id, logicalSessionId:"logical:delete"}],
    ["nested", {route:{logicalSessionId:"logical:delete"}}],
    ["unrelated", {sessionId:"session:unrelated", text:input.id}]
  ]) {
    const owners = new Set();
    const encoded = encodeStoreWriteResult(result, owners);
    assert.equal(encoded, JSON.stringify({value:result}));
    recordStoreWriteReceipt(seed, id, "test", encoded, undefined, owners);
  }
  const plan = [];
  deleteOwnedWriteReceipts({run(sql,args) {
    plan.push(...seed.selectAll("EXPLAIN QUERY PLAN " + sql,args).map(row => row.detail));
  }}, [input.id,"logical:delete"]);
  assert.ok(plan.some(line => line.includes("SEARCH store_write_receipt_owners")), plan.join("\n"));
  assert.ok(plan.some(line => line.includes("SEARCH store_write_receipts")), plan.join("\n"));
  assert.ok(!plan.some(line => line.includes("SCAN store_write_receipt")), plan.join("\n"));
  seed.db.run(`CREATE TRIGGER fail_owned BEFORE DELETE ON store_write_receipts
    WHEN OLD.request_id='owned' BEGIN SELECT RAISE(ABORT,'owned receipt failed'); END`);
  try {
    await assert.rejects(service.deleteSession(input.id), /owned receipt failed/);
  } finally { seed.db.run("DROP TRIGGER fail_owned"); }
  assert.ok(await f.store.readSessionErasure(input.id));
  assert.ok(seed.selectOne("SELECT 1 FROM erased_session_ids WHERE id=?", [input.id]));
  await service.deleteSession(input.id);
  assert.equal(await f.store.readSessionErasure(input.id), null);
  assert.equal(seed.selectOne("SELECT 1 FROM store_write_receipts WHERE request_id IN ('owned','nested')"), null);
  assert.equal(seed.selectOne("SELECT 1 FROM store_write_receipt_owners WHERE owner_id IN (?,?)", [input.id,"logical:delete"]),null);
  assert.ok(seed.selectOne("SELECT 1 FROM store_write_receipts WHERE request_id='unrelated'"));
  assert.deepEqual(f.calls, ["native:delete"]);
});

test("startup ignores retired owners and erasure removes every plan, wait, marker and deletion file", async t => {
  const {ExecutionChecklistRepository} = await import("../src/store/repositories/executionChecklistRepository.mjs");
  const f = await fixture(t, {worker:true}), {seed, input} = f;
  const ledger = join(f.directory, "session-erasures");
  const service = f.application({erasureDirectory:()=>ledger});
  const plans = new ExecutionChecklistRepository(seed);
  const plan = {planId:"plan",workerSessionId:input.id,logicalSessionId:input.id,instructionId:"instruction",updatedAt:"now"};
  plans.save(plan);
  plans.saveRuntime(plan.planId,{enabled:true,state:"needs_attention",generation:1,responsibleSessionId:plan.logicalSessionId});
  seed.db.run("INSERT INTO execution_checklist_waits VALUES('plan','step','dispatch','dispatch','{}')");
  assert.equal(plans.activePage().length,1);
  seed.db.run("UPDATE sessions SET deleted_at='now' WHERE id=?", [input.id]);
  assert.deepEqual(plans.activePage(),[]);
  assert.equal(seed.upsertTimelineItemProjection(input.id, {id:"late",type:"agentMessage"}),false);
  seed.db.run("UPDATE sessions SET deleted_at=NULL WHERE id=?", [input.id]);
  await service.deleteSession(input.id);
  assert.equal(await f.store.readSessionErasure(input.id), null);
  for (const table of ["erased_session_ids","erased_provider_event_bindings","session_erasure_jobs","session_erasure_observations",
    "execution_checklist_plans","execution_checklist_runtime","execution_checklist_waits"]) {
    assert.deepEqual(seed.selectAll("SELECT * FROM "+table),[],table);
  }
  assert.equal(seed.upsertTimelineItemProjection(input.id,{id:"late",type:"agentMessage"}),false);
  assert.equal(seed.appendSessionEvent({sessionId:input.id,eventId:"late",type:"turn.started"}),null);
  assert.equal(seed.selectOne("SELECT 1 FROM store_write_receipts WHERE instr(result_json,?)>0",[input.id]),null);
  const { readdir } = await import("node:fs/promises");
  await assert.rejects(readdir(ledger),{code:"ENOENT"});
});

test("offline history purge is scoped, requires the reviewed set and rolls back on failure", async t => {
  const { inspectHistory, purgeHistory } = await import("../scripts/purgeDeletedTaskHistory.mjs");
  const { DatabaseSync } = await import("node:sqlite");
  const { createCodeTaskObservabilityRecords } = await import("../src/store/repositories/business/codeTaskObservability.mjs");
  const f = await fixture(t), {seed, input, agent} = f;
  const directory = await realpath(f.directory);
  createCodeTaskObservabilityRecords(seed).createSchema();
  const project = seed.createProject({name:"Offline_project"});
  const task = seed.createWorkerSession({id:"session:child:obsolete",title:"Obsolete",projectId:project.id,mainAgentId:agent.agentId});
  const keep = seed.createWorkerSession({title:"Keep_task",projectId:project.id});
  seed.createSession({id:task.id,title:"Archived",provider:"test",sessionKind:"worker",workerSessionId:task.id,
    projectId:project.id,agentId:agent.agentId,status:"complete",archived:true});
  seed.db.run("UPDATE sessions SET archived=1 WHERE id=?",[task.id]);
  seed.db.run("UPDATE logical_sessions SET deletion_status='delete_failed',archived=1 WHERE logical_session_id=?", [task.id]);
  seed.db.run("INSERT INTO erased_session_ids VALUES (?)",[task.id]);
  seed.db.run("INSERT INTO execution_checklist_plans VALUES('plan',?,?,'instruction','{}','now')",[task.id,task.id]);
  seed.db.run("INSERT INTO execution_checklist_runtime VALUES('plan',1,'needs_attention',1,?,NULL,'{}','now')",[task.id]);
  const ledger = join(directory,"state/session-erasures");
  await mkdir(ledger,{recursive:true});
  const receipt = join(ledger,createHash("sha256").update(task.id).digest("hex")+".json");
  await writeFile(receipt,JSON.stringify({sessionId:task.id,logicalSessionId:task.id}));
  const resources = join(directory,"chat-resources/tasks/session_child_obsolete");
  await mkdir(resources,{recursive:true});
  const db = new DatabaseSync(seed.dbPath);
  try {
    const scope = inspectHistory(db,directory);
    assert.deepEqual(scope.workerSessions,[task.id]);
    assert.deepEqual(scope.sessions,[[task.id,task.id]]);
    const {existsSync} = await import("node:fs");
    const {spawnSync} = await import("node:child_process");
    const {fileURLToPath} = await import("node:url");
    const tool = fileURLToPath(new URL("../scripts/purgeDeletedTaskHistory.mjs", import.meta.url));
    const cli = (...args) => spawnSync(process.execPath, [tool, directory, ...args], {encoding:"utf8"});
    const copy = join(directory,"database/corptie.sqlite");
    await mkdir(join(directory,"database"), {recursive:true});
    db.prepare("VACUUM INTO ?").run(copy);
    const held = new DatabaseSync(copy);
    held.exec("PRAGMA journal_mode=WAL");
    held.close();
    const preview = cli();
    assert.equal(preview.status,0,preview.stderr);
    assert.equal(JSON.parse(preview.stdout).confirmation,scope.confirmation);
    assert.equal(existsSync(copy+"-wal"),false);
    assert.equal(existsSync(copy+"-shm"),false);
    const writer = new DatabaseSync(copy);
    try {
      writer.exec("BEGIN IMMEDIATE");
      assert.equal(existsSync(copy+"-wal"),true);
      assert.match(cli("--apply",scope.confirmation).stderr,/Close Corptie/);
    } finally { writer.close(); }
    db.exec("SAVEPOINT collision");
    db.prepare(`INSERT INTO logical_sessions(logical_session_id,session_kind,project_id,title,created_at,updated_at)
      VALUES('session:child_obsolete','worker',?,'Collision','now','now')`).run(project.id);
    assert.throws(()=>inspectHistory(db,directory),/Ambiguous worker resource directory/);
    db.exec("ROLLBACK TO collision; RELEASE collision");
    db.exec("UPDATE sessions SET archived=0 WHERE id='session:child:obsolete'");
    assert.throws(()=>purgeHistory(db,directory,scope.confirmation),/live session/);
    db.exec("UPDATE sessions SET archived=1 WHERE id='session:child:obsolete'");
    assert.throws(()=>purgeHistory(db,directory,"not-approved"),/Scope changed/);
    db.exec("CREATE TRIGGER injected_failure BEFORE DELETE ON logical_sessions BEGIN SELECT RAISE(ABORT,'injected'); END");
    assert.throws(()=>purgeHistory(db,directory,scope.confirmation),/injected/);
    db.exec("DROP TRIGGER injected_failure");
    assert.deepEqual(inspectHistory(db,directory),scope);
    assert.deepEqual(purgeHistory(db,directory,scope.confirmation),{workerSessions:1,sessions:1,files:2});
    assert.equal(existsSync(resources),false);
    assert.equal(existsSync(receipt),false);
    assert.equal(seed.selectOne("SELECT 1 FROM sessions WHERE id='session:child:obsolete'"),null);
    assert.deepEqual(inspectHistory(db,directory).workerSessions,[]);
    assert.equal(seed.selectOne("SELECT 1 FROM logical_sessions WHERE logical_session_id=?",[task.id]),null);
    assert.ok(seed.getWorkerSession(keep.id));
    assert.ok(seed.getSession(input.id));
    assert.ok(seed.getSession("session:unrelated"));
    assert.ok(seed.selectOne("SELECT sql FROM sqlite_master WHERE name='session_snapshots_immutable_delete'"));
    assert.deepEqual(seed.selectAll("PRAGMA foreign_key_check"),[]);
  } finally { db.close(); }
});

test("a fork dependency pauses automatic retries without acknowledging deletion", async () => {
  let attempts=0, completed=false;
  const job = {sessionId:"parent", threads:[{providerId:"codex-app-server", providerSessionId:"parent"}]};
  const erasure = createSessionErasure({
    store:{readSessionErasure:async()=>job, advanceSessionErasure:async(_,step)=>{completed=step==="complete";}},
    registry:{invoke:async()=>{if(++attempts===1)throw Object.assign(new Error("fork"),{code:"SESSION_FORK_DEPENDENCY"});}}
  });
  await assert.rejects(erasure.erase("parent",{}),{code:"SESSION_FORK_DEPENDENCY"});
  assert.equal((await erasure.erase("parent",{source:"erasure-retry"})).pending,true);
  assert.equal(attempts,1);
  assert.equal(completed,false);
  await erasure.erase("parent",{source:"http"});
  assert.equal(completed,true);
});

test("creation rollback removes the failed route and never deletes a native thread twice", async t => {
  const f = await fixture(t);
  const result = await f.application().deleteUnusableSession("logical:delete", {source:"project-initialization-rollback"});
  assert.equal(result.deleted, true);
  assert.deepEqual(f.calls, ["native:delete"]);
  assert.equal(f.seed.selectOne("SELECT 1 FROM sessions WHERE id=?", [f.input.id]), null);
  assert.equal(f.seed.selectOne("SELECT 1 FROM logical_sessions WHERE logical_session_id='logical:delete'"), null);
  assert.equal(f.seed.selectOne("SELECT 1 FROM session_erasure_jobs"), null);
  assert.equal(f.seed.selectOne("SELECT 1 FROM erased_session_ids"), null);
  assert.ok(f.seed.getSession("session:unrelated"));
});

test("a failed reserved binding keeps only its retryable placeholder", async t => {
  const f = await fixture(t, {worker:true});
  const {id,projectId,agentId} = f.input;
  const {workspaceId} = f.seed.getProject(projectId);
  f.seed.db.run("INSERT INTO git_repositories(repository_id,workspace_id,common_git_dir,discovered_at,last_validated_at) VALUES('repo',?,?,'now','now')",
    [workspaceId,join(f.directory,".git")]);
  f.seed.db.run(`INSERT INTO project_session_startup_operations(startup_operation_id,project_id,worker_session_id,
    assignee_agent_id,provider_id,repository_id,source_session_id,idempotency_key,request_fingerprint,state,
    correlation_id,allocated_at,updated_at,reserved_session_id) VALUES('start',?,?,?,'test','repo','session:unrelated',
      'start_key','fingerprint','compensating','trace','now','now',?)`, [projectId,id,agentId,id]);
  await f.application().compensateStartupSession(id, { reservedSessionId:id });
  assert.equal(f.seed.getWorkerSession(id).legacy_session_id,id);
  assert.equal(f.seed.getWorkerSession(id).active_thread_id,null);
  assert.equal(f.seed.selectOne("SELECT 1 FROM provider_thread_bindings WHERE binding_id='binding:delete'"), null);
  assert.equal(f.seed.getSession(f.input.id).awaitingStartupBinding, true);
});

test("deleting a long chat pages turn usage without changing the persisted erasure cursor or other chats", async t => {
  const { input, seed, store, resolve } = await fixture(t);
  seed.runInTransaction(() => {
    for (let n = 0; n < 260; n++) {
      seed.upsertSessionTurn({ sessionId: n === 259 ? "session:unrelated" : input.id, providerId: "test",
        bindingId: "binding:delete", turnId: "turn:" + n, routingVersion: 1, executionStatus: "completed",
        endedAt: new Date().toISOString(), turnUsage: { total: 10 } });
    }
  });
  const count = id => seed.selectOne("SELECT count(*) n FROM turn_token_usage WHERE session_id=?", [id]).n;
  let job = await store.removeSessionApplicationBinding(await resolve(input.id));
  let before = count(input.id);
  assert.equal(before, 259);
  const pages = [];
  for (let i = 0; job?.historyPage != null && i < 100; i++) {
    job = await store.drainSessionErasurePage(input.id);
    const remaining = count(input.id);
    if (remaining !== before) pages.push(before - remaining);
    before = remaining;
  }
  assert.deepEqual(pages, [128, 128, 3]);
  assert.equal(count("session:unrelated"), 1);
  assert.deepEqual(seed.selectAll("PRAGMA foreign_key_check"), []);
});
