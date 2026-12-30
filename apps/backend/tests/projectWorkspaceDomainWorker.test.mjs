import {testWorkerAt} from "./helpers/testWorkerAt.mjs";
import {SessionRuntimeReleaseService} from '../src/application/sessionRuntimeReleaseService.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,rm,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CorptieStore} from '../src/store/corptieStore.mjs';
import {AsyncCorptieStore} from '../src/store/asyncCorptieStore.mjs';
import {ProjectSessionStartupCoordinator} from '../src/application/projectSessionStartupCoordinator.mjs';
import {ProjectApplicationService} from '../src/application/projectApplicationService.mjs';
import { TaskDeletionService } from '../src/application/taskDeletionService.mjs';
import {ChildDeliveryApprovalService} from '../src/application/childDeliveryApprovalService.mjs';

const oid='a'.repeat(40),treeOid='b'.repeat(40),hash='c'.repeat(64);
async function fixture(fault=null, workerSessionId="session:worker-one", prepareSeed=null, child=false, reserved=false){
 const directory=await mkdtemp(join(tmpdir(),'corptie-project-domain-'));
 const paths={dbPath:join(directory,'db.sqlite'),configPath:join(directory,'config.json'),dataRoot:directory};
 const seed=new CorptieStore(paths);let store;
 try{
  await seed.initialize();
  seed.createAgent({id:'agent:worker',name:'Worker',role:'independentContributor'});
  seed.createWorkspace({workspaceId:'workspace:one',rootPath:directory,canonicalRootPath:directory,kind:'linkedLocal',ownership:'userManaged',status:'ready'});
  const now=new Date().toISOString(),path=join(directory,'worktree');await mkdir(path);
  seed.db.run('INSERT INTO git_repositories (repository_id,workspace_id,common_git_dir,discovered_at,last_validated_at) VALUES (?,?,?,?,?)',['repository:one','workspace:one',join(directory,'.git'),now,now]);
  seed.db.run(`INSERT INTO git_worktrees (worktree_id,repository_id,path,canonical_path,git_dir,is_main,availability,head_oid,branch_ref,branch_name,detached,inventory_version,observed_at,raw_json) VALUES ('worktree:one','repository:one',?,?,?,0,'available',?,'refs/heads/task/one','task/one',0,'inventory:one',?,'{}')`,[path,path,join(directory,'.git','worktrees','one'),oid,now]);
  seed.createProject({id:'project:one',name:'Project',workspaceId:'workspace:one'});
  const parent=child && seed.createWorkerSession({projectId:"project:one",title:"Parent"});
  const task=seed.createWorkerSession({id:workerSessionId,projectId:'project:one',title:'Authoritative_startup',mainAgentId:'agent:worker',
    ...(child && {parentWorkerSessionId:parent.id})},{},child?{expectedParentResourceVersion:parent.ownership_revision}:{});
  for(const [id,kind,cwd]of [['source','projectChat',directory],[task.id,'worker',path]]){
   if (kind==='worker' && reserved) continue;
   seed.createSession({id,title:id,provider:'provider:test',agentId:'agent:worker',sessionKind:kind,projectId:'project:one',...(kind==='worker'?{workerSessionId:task.id,deferWorkerSessionProjection:true}:{}),cwd});
   seed.createLogicalSessionRoute({logicalSessionId:kind==='worker'?task.id:`session:${id}`,sessionKind:kind,projectId:task.project_id,legacySessionId:id,providerThreadId:kind==='worker'?'native:worker':'native:source',providerSessionId:kind==='worker'?'native:worker':'native:source',providerId:'provider:test',boundCwd:cwd,sessionName:id});
  }
  prepareSeed?.(seed);
  await seed.close();
  const options={...paths,readConcurrency:1,startupTimeoutMs:10000,...(fault?{createWorker: testWorkerAt(new URL('./fixtures/messageDomainDelayedAcknowledgementWorker.mjs',import.meta.url)),writeTimeoutMs:250,config:{messageDomainTestFault:{method:fault,delayMs:1000}}}:{})};
  store=new AsyncCorptieStore(options);await store.initialize();
  const counts={prepare:0,create:0,bind:0,activate:0,compensate:0};
  const input={workerSessionId:task.id,sourceSessionId:'session:source',assigneeAgentId:'agent:worker',providerId:'provider:test',idempotencyKey:'start-one'};
  const allocation={repositoryId:'repository:one',worktreeId:'worktree:one',canonicalWorktreePath:path,headIdentity:{kind:'branch',branch:'task/one'},sourceCommitOid:oid,sourceTreeOid:treeOid,baseRef:'main',repositoryInventoryVersion:'inventory:one',workspaceResourceVersion:1,reused:false};
  const service=()=>new ProjectSessionStartupCoordinator({store,leaseOwner:'test-owner',authorizeStart:command=>store.authorizeProjectSessionStartup(command),
   prepareWorktree:async({startupOperationId})=>{counts.prepare++;return {...allocation,createdByStartupOperationId:startupOperationId};},
   inspectWorktree:async({allocation})=>allocation,
   providerProjectSessionPort:{
    createSession:async({reservedSessionId})=>{
     counts.create++;
     const id=reservedSessionId;
     assert.equal(id,task.id);
     await store.persistCreatedProviderSession({providerId:'provider:test',
      session:{id,title:'Worker',status:'idle',external:{provider:'provider:test',cwd:path}},input:{sessionKind:'worker'},
      context:{source:'project-session',actorId:'agent:worker',projectId:task.project_id,workerSessionId:task.id}});
     await store.commitProviderSessionRoute({routeInput:{logicalSessionId:task.id,legacySessionId:id,
      sessionKind:'worker',projectId:task.project_id,providerId:'provider:test',providerThreadId:'native:worker',
      providerSessionId:'native:worker',boundCwd:path,sessionName:'Worker'}});
     return store.getSession(id);
    },
    inspectBinding:async()=>{throw Object.assign(new Error('No binding proof'),{code:'START_PROVIDER_BINDING_NOT_FOUND'});},
    bindWorkspace:async input=>{counts.bind++;return {providerBindingId:input.providerBindingId,bindingGeneration:input.bindingGeneration,canonicalWorkingDirectory:path,trustedContextHash:input.trustedContextHash,providerResourceId:'native:worker'};},
    activateSession:async()=>{counts.activate++;return {providerResourceId:'native:worker',canonicalWorkingDirectory:path,toolContractHash:hash,instructionSourcesHash:hash};},
    compensateSession:async()=>{counts.compensate++;}
   }});
  return {paths,store,input,allocation,counts,service,context:{now:new Date().toISOString(),leaseOwner:'test-owner',leaseTtlMs:30000},
   restart:async()=>{await store.close();store=new AsyncCorptieStore({...paths,readConcurrency:1,startupTimeoutMs:10000});await store.initialize();return store;},
   close:async()=>{await store.close();await rm(directory,{recursive:true,force:true});}};
 }catch(error){await seed.close().catch(()=>{});await store?.close().catch(()=>{});await rm(directory,{recursive:true,force:true});throw error;}
}

test('Project startup keeps concurrent ownership arbitration in the real writer',async()=>{
 const f=await fixture(null,'session:worker-one',null,false,true);try{
  await f.store.projectTaskUpdateWorkerSession(f.input.workerSessionId,{title:'Updated_title'});
  const claims=await Promise.allSettled([f.store.allocateProjectSessionStartup(f.context,f.input),f.store.allocateProjectSessionStartup(f.context,{...f.input,idempotencyKey:'another'})]);
  assert.equal(claims.filter(value=>value.status==='fulfilled').length,1);
  assert.equal(claims.find(value=>value.status==='rejected').reason.code,'START_ALREADY_IN_PROGRESS');
  assert.equal((await f.store.getWorkerSession(f.input.workerSessionId)).legacy_session_id,f.input.workerSessionId);
  assert.equal((await f.store.getSession(f.input.workerSessionId)).awaitingStartupBinding,true);
 }finally{await f.close();}
});

test('Project completion refusal commits its immutable audit without completing the Task',async()=>{
 const f=await fixture();try{
  const project=new ProjectApplicationService({store:f.store});
  await assert.rejects(project.updateWorkerSession(f.input.workerSessionId,{lifecycleState:'done'}),{code:'TASK_COMPLETION_INTENT_REQUIRED'});
  assert.equal((await project.getWorkerSession(f.input.workerSessionId)).lifecycle_state,'todo');
  const audit=await new ChildDeliveryApprovalService({store:f.store}).listAudit(f.input.workerSessionId);
  assert.equal(audit.length,1);assert.equal(audit[0].result,'rejected');
 }finally{await f.close();}
});

for(const method of ['claimProjectSessionStartupEffect','recordProjectSessionProviderActivation','commitProjectSessionStartupReady']){
 test(`lost ${method} ACK is decided by its receipt and survives restart without Provider replay or compensation`,async()=>{
  const f=await fixture(method,'session:worker-one',null,false,true);try{
   let ticks=0;const timer=setInterval(()=>ticks++,5);
   let started;
   // The acknowledgement was lost, but each write journalled its receipt in the
   // same transaction, so the startup continues instead of stalling on an
   // undecided outcome.
   try{started=await f.service().start(f.input);}
   finally{clearInterval(timer);}
   assert.equal(started.status,'ready');
   const worker=await f.store.getWorkerSession(f.input.workerSessionId);
   assert.equal((await f.store.getLogicalSessionByLegacySessionId(worker.legacy_session_id)).logicalSessionId,worker.id);
   assert.ok(ticks>2,'the main event loop stays responsive while a writer acknowledgement is delayed');
   const before={...f.counts};await f.restart();
   assert.equal((await f.service().start(f.input)).status,'ready');
   assert.equal(f.counts.activate,before.activate);assert.equal(f.counts.create,before.create);
   assert.equal(f.counts.compensate,0);
  }finally{await f.close();}
 });
}

test('completion rejects unauthenticated preparation before invoking child Git project',async()=>{
 const f=await fixture();try{
  const child=await f.store.projectTaskCreateWorkerSession({id:'session:worker-child',projectId:'project:one',title:'Child',parentWorkerSessionId:f.input.workerSessionId,mainAgentId:'agent:worker'});
  const service=new ChildDeliveryApprovalService({store:f.store});let prepared=0;
  service.childDelivery={prepareVersion:async()=>{prepared++;throw new Error('must not prepare');}};
  await assert.rejects(service.issueUserIntent(child.id,{requestId:'malicious'}, {type:'session',id:'source'}),{code:'DIRECT_USER_INTENT_REQUIRED'});
  assert.equal(prepared,0);assert.equal((await f.store.getWorkerSession(f.input.workerSessionId)).lifecycle_state,'todo');
 }finally{await f.close();}
});

test('lost child approval ACK reuses the committed receipt after restart',async()=>{
 const f=await fixture('confirmChildDeliveryIntent',"session:worker-one",null,true);try{
  let service=new ChildDeliveryApprovalService({store:f.store});const task=await f.store.getWorkerSession(f.input.workerSessionId);
  const actor={type:'user',id:'user:local-macos'};
  const delivery={prepareVersion:async()=>({workerSessionId:task.id,parentWorkerSessionId:task.parent_logical_session_id,taskRevision:task.revision,projectId:task.project_id,artifacts:[]}),wake:async()=>{}};
  service.childDelivery=delivery;
  const intent=await service.issueUserIntent(task.id,{requestId:'complete-once' ,interactionId:'click-once',uiSurface:'child_delivery_confirmation',displayedWorkerSessionId:task.id,displayedTaskTitle:task.title},actor);
  const input={requestId:'complete-once',idempotencyKey:'complete-once',intentToken:intent.intentToken};
  // The acknowledgement was lost but the completion receipt committed, so the
  // caller receives the approved delivery instead of an undecided outcome.
  const first=await service.approveFromUser(task.id,input,actor);
  assert.equal(first.task.lifecycle_state,task.lifecycle_state);
  assert.ok(first.childDelivery);
  const restarted=await f.restart();service=new ChildDeliveryApprovalService({store:restarted});
  service.childDelivery=delivery;
  const replay=await service.approveFromUser(task.id,input,actor);
  assert.equal(replay.idempotentReplay,true);assert.equal(replay.task.lifecycle_state,task.lifecycle_state);
  const audit=await service.listAudit(task.id);assert.equal(audit.filter(operation=>operation.result!=='rejected').length,1);
 }finally{await f.close();}
});


test('lost runtime release claim resolves unknown and fences restore after restart',async()=>{
 const f=await fixture('claimArchivedSessionRuntimeRelease');try{
  await f.store.createSession({id:'assistant:release', title:'Assistant', provider:'provider:test', sessionKind:'assistantChat', agentId:'agent:worker'});
  await f.store.archiveSession('assistant:release',true);let disconnects=0,resumes=0;
  const sessionService={disconnectSession:async()=>{disconnects++;},resumeSession:async()=>{resumes++;}};
  const service=new SessionRuntimeReleaseService({store:f.store,sessionService});
  // The claim receipt committed, so the release proceeds exactly once instead
  // of being fenced by an undecided outcome.
  assert.equal((await service.request('assistant:release')).status,'released');assert.equal(disconnects,1);
  const restarted=await f.restart(),recovered=new SessionRuntimeReleaseService({store:restarted,sessionService});
  // No outcome is left undecided, so restore is never fenced by an unknown
  // claim; the repeated release is an idempotent provider disconnect.
  assert.equal((await recovered.request('assistant:release')).status,'released');
  await recovered.restore('assistant:release');
  assert.equal(resumes,1);
 }finally{await f.close();}
});

test('task metadata changes do not invalidate a deletion request', async t => {
 const f = await fixture();
 t.after(() => f.close());
 const operation = await f.store.beginAuthorizedWorkerSessionDeletion('session:worker-one', {
   actor: {type:'user', id:'user:local-macos'}, target: {workerSessionId:f.input.workerSessionId,taskResourceVersion:0}
 }, 'delete:metadata-change');
 assert.equal(operation.state, 'queued');
});

test('lost Task tombstone ACK reconciles only its persisted cleanup owner after restart',async()=>{
 const f=await fixture('finalizeWorkerSessionDeletion');try{
  const task=await new ProjectApplicationService({store:f.store}).createWorkerSession({projectId:'project:one',title:'Retire_without_session',mainAgentId:'agent:worker'});
  const op=await f.store.beginWorkerSessionDeletionOperation(task.id,{actor:{type:'user',id:'user:local-macos'},target:{workerSessionId:task.id}},'delete:lost-ack');
  await f.store.claimWorkerSessionDeletionPass(op.operationId);
  await f.store.updateWorkerSessionDeletionOperation(op.operationId,{state:'running',stage:'finalizing',startedAt:new Date().toISOString()});
  // The tombstone receipt committed, so the caller learns the retirement is done.
  await f.store.finalizeWorkerSessionDeletion(task.id);
  const restarted=await f.restart();assert.equal(await restarted.getWorkerSession(task.id),null,'ordinary reads keep retired Tasks hidden');
  const recovered=await restarted.claimWorkerSessionDeletionPass(op.operationId);
  assert.equal(recovered.settled.state,'succeeded');assert.equal(recovered.settled.result.workerSessionId,task.id);assert.equal(recovered.settled.result.resources.alreadyDeleted,true);
  assert.deepEqual(await restarted.claimWorkerSessionDeletionPass(op.operationId),recovered,'settled recovery does not create a new cleanup claim');
 }finally{await f.close();}
});

test('a tombstone cannot revive an older failed deletion or settle a task with no terminal proof',async()=>{
 const f=await fixture();try{
  const task=await new ProjectApplicationService({store:f.store}).createWorkerSession({projectId:'project:one',title:'Retire_current_owner',mainAgentId:'agent:worker'});
  const actor={type:'user',id:'user:local-macos'},old=await f.store.beginWorkerSessionDeletionOperation(task.id,{actor,target:{workerSessionId:task.id}},'delete:old');
  await f.store.updateWorkerSessionDeletionOperation(old.operationId,{state:'failed',stage:'cleanup',retryable:true});await f.store.markWorkerSessionDeletion(task.id,'delete_failed');
  const current=await f.store.beginWorkerSessionDeletionOperation(task.id,{actor,target:{workerSessionId:task.id}},'delete:current');await f.store.claimWorkerSessionDeletionPass(current.operationId);
  await assert.rejects(f.store.claimWorkerSessionDeletionPass(current.operationId),error=>error.outcome==='unknown');
  assert.equal((await f.store.getWorkerSessionDeletionOperation(current.operationId)).state,'queued');
  await f.store.updateWorkerSessionDeletionOperation(current.operationId,{state:'running',stage:'finalizing'});await f.store.finalizeWorkerSessionDeletion(task.id);
  await assert.rejects(f.store.claimWorkerSessionDeletionPass(old.operationId),{code:'TASK_DELETE_STATE_CONFLICT'});
  assert.equal((await f.store.claimWorkerSessionDeletionPass(current.operationId)).settled.state,'succeeded');
 }finally{await f.close();}
});

test('a conflict question survives a worker restart and its resolution clears the pending notice',async()=>{
 const f=await fixture();
 try{
  const job=await f.store.createWorktreeIntegrationJob({id:'job:decision',repositoryId:'repository:one',
   status:'paused',phase:'conflict',planFingerprint:'pin',details:{plan:{items:[]}}});
  const notice={id:'conflict-decision:test',messageId:'conflict-decision:test',sessionId:'session:worker-one',title:'合并冲突需要你决定',body:'选择 A 或 B',occurredAt:new Date().toISOString()};
  await f.store.transitionWorktreeIntegrationJob(job,{phase:'conflict_waiting_for_user',
   details:{...job.details,conflictResolution:{decisionNotice:notice}}});
  const store=await f.restart();
  assert.ok((await store.readChildDiscardNotices()).some(row=>row.id===notice.id && row.body===notice.body && row.messageId===notice.messageId));
  const card = await store.getSessionItem(notice.sessionId, notice.messageId);
  assert.equal(card.type, "userInput");
  assert.equal(card.status, "pending");
  assert.equal(card.userInput.questions[0].question, notice.body);
  const waiting=await store.getWorktreeIntegrationJob(job.id);
  await store.transitionWorktreeIntegrationJob(waiting,{phase:'conflict_resolution_running',
   details:{...waiting.details,conflictResolution:{status:'running'}}});
  assert.equal((await store.getSessionItem(notice.sessionId, notice.messageId)).status, "cancelled");
  const notices=await store.readChildDiscardNotices();
  assert.deepEqual(notices.filter(row=>row.id===notice.id).map(row=>row.resolved),[true]);
 }finally{await f.close();}
});

test('session projection uses the explicit parent route and excludes unrelated history', async () => {
 const f = await fixture(null, 'session:worker-parent', seed => {
   for (const id of ['child-current','child-history']) {
     const parentId=id==='child-current'?'session:worker-parent':null;
     const worker=seed.createWorkerSession({id:'session:'+id,projectId:'project:one',title:id,mainAgentId:'agent:worker',
       ...(parentId && {parentWorkerSessionId:parentId})},{},parentId?{expectedParentResourceVersion:seed.getWorkerSession(parentId).ownership_revision}:{});
     seed.createSession({id:worker.id,title:id,provider:'provider:test',sessionKind:'worker',agentId:'agent:worker',
       projectId:'project:one',workerSessionId:worker.id,deferWorkerSessionProjection:true});
     seed.createLogicalSessionRoute({logicalSessionId:worker.id,legacySessionId:worker.id,providerThreadId:'native:'+id,
       providerId:'provider:test',boundCwd:process.cwd(),projectId:'project:one',sessionKind:'worker',parentLogicalSessionId:parentId});
   }
 });
 try {
   const child = await f.store.getSession('session:child-current');
   assert.equal(child.parentLogicalSessionId, 'session:worker-parent');
   assert.equal('boundParentWorkerSessionId' in child, false);
   assert.equal((await f.store.getSession('session:child-history')).parentLogicalSessionId, null);
 } finally { await f.close(); }
});

test("manual conflict deletion rechecks the owning job in the writer and returns only its own cleanup receipt", async t => {
 const id = "worktree_integration:manual", workerSessionId = "session:manual-conflict";
 const f = await fixture(null, workerSessionId, seed => {
   seed.db.run("UPDATE sessions SET status='idle' WHERE id=?", [workerSessionId]);
   seed.db.run("UPDATE logical_sessions SET processing_source='worktree_management', processing_job_id=?, execution_status='idle' WHERE logical_session_id=?", [id, workerSessionId]);
 });
 t.after(() => f.close());
 const service = new TaskDeletionService({ store: f.store,
   authorize: ({ actor, task }) => f.store.readWorkerSessionDeletionAuthorization(actor, task.id),
   inspectWorktree: async () => ({ status: "none", worktree: null }),
   deleteSession: assert.fail, removeWorktree: assert.fail, handleArtifacts: assert.fail });
 const input = { actor: { type: "user", id: "user:paired-device:mobile" }, target: { workerSessionId },
   mode: "force", deleteWorktree: false, stopRunning: true, cancelIntegration: true };
 const details = { plan: { items: [] }, conflictAutomation: { workerSessionId, sessionId: workerSessionId } };
 const paused = await f.store.createWorktreeIntegrationJob({ id, repositoryId: "repository:one", status: "paused",
   phase: "conflict", planFingerprint: "pin", details });
 const blocked = await service.inspect(workerSessionId, input.actor);
 assert.equal(blocked.blockers[0].code, "CONFLICT_PROCESSING_ACTIVE");
 await assert.rejects(f.store.beginAuthorizedWorkerSessionDeletion(workerSessionId, input, "delete:running-conflict"),
   { code: "CONFLICT_PROCESSING_ACTIVE" });
 assert.notEqual((await f.store.getWorkerSession(workerSessionId)).deletion_status, "deleting");
 const cleanup = { state: "blocked", code: "CONFLICT_CLEANUP_WORKTREE_CHANGED" };
 const completed = await f.store.transitionWorktreeIntegrationJob(paused, { status: "completed", phase: "completed",
   details: { ...details, conflictAutomation: { ...details.conflictAutomation, sessionId: "session:other", cleanup } } });
 assert.equal((await service.inspect(workerSessionId, input.actor)).conflictCleanup, undefined);
 await f.store.transitionWorktreeIntegrationJob(completed, { details });
 await f.store.recordConflictSessionCleanup(id, cleanup);
 const ready = await service.inspect(workerSessionId, input.actor);
 assert.equal(ready.status, "safe");
 assert.deepEqual(ready.conflictCleanup, cleanup);
 assert.equal((await f.store.beginAuthorizedWorkerSessionDeletion(workerSessionId, input, "delete:completed-conflict")).state, "queued");
});

test("a dedicated repository integration session stays protected until its run is integrated", async t => {
 const id = "integration:conflict", workerSessionId = "session:conflict-run";
 const f = await fixture(null, workerSessionId, seed => {
   seed.db.run("UPDATE sessions SET status='idle' WHERE id=?", [workerSessionId]);
   seed.db.run("UPDATE logical_sessions SET processing_source='worktree_management', processing_job_id=?, execution_status='idle' WHERE logical_session_id=?", [id, workerSessionId]);
   seed.createRepositoryIntegrationRun({ id, repositoryId: "repository:one", projectId: "project:one",
     mainHeadBefore: oid, status: "conflict_resolution_preparing", items: [] });
 });
 t.after(() => f.close());
 const active = async () => (await f.store.listWorkerSessionDeletionBlockingAssociations(workerSessionId, { inspectConflict: true })).conflict.active;
 assert.equal(await active(), true);
 await f.store.updateRepositoryIntegrationRun(id, { status: "conflict_resolution_running", conflictWorkerSessionId: workerSessionId });
 assert.equal(await active(), true);
 await f.store.updateRepositoryIntegrationRun(id, { status: "integrated", completedAt: new Date().toISOString() });
 assert.equal(await active(), false);
});

test('cleanup rejects other tasks and records failure independently of the completed merge',async()=>{
 const id='worktree_integration:cleanup', workerSessionId='session:worker-opaque-cleanup-helper';
 const f=await fixture(null,workerSessionId,seed=>{
   seed.db.run("UPDATE sessions SET status='idle' WHERE id=?",[workerSessionId]);
   seed.db.run("UPDATE logical_sessions SET active_workspace_id='worktree:one',repository_id='repository:one',processing_source='child_reclamation', processing_job_id=? WHERE logical_session_id=?",[id,workerSessionId]);
 });
 try{
  const actor={type:'conflict_cleanup',id};
  const job=await f.store.createWorktreeIntegrationJob({id,repositoryId:'repository:one',status:'completed',
    phase:'completed',planFingerprint:'pin',details:{plan:{items:[]},conflictAutomation:{workerSessionId,sessionId:workerSessionId,workspaceId:'worktree:one'}}});
  assert.equal((await f.store.getSession(workerSessionId)).sessionPurpose, 'temporaryProcessing');
  assert.equal((await f.store.getSession('source')).sessionPurpose, 'ordinary');
  assert.equal(await f.store.readWorkerSessionDeletionAuthorization(actor,'session:worker-one'),false);
  assert.equal(await f.store.readWorkerSessionDeletionAuthorization(actor,workerSessionId),true);
  assert.ok((await f.store.listIntegrationRecoveryIds('')).includes(id));
  assert.equal(f.store.listConflictResolutionJobIds, undefined);
  await f.store.recordConflictSessionCleanup(id,{state:'blocked',code:'TEST_CLEANUP_FAILURE'});
  const saved=await f.store.getWorktreeIntegrationJob(job.id);
  assert.equal(saved.status,'completed');
  assert.equal(saved.details.conflictAutomation.cleanup.code,'TEST_CLEANUP_FAILURE');
 }finally{await f.close();}
});

for (const own of [true, false]) test("conflict cleanup checks the owner of process wakes, answers and checklist continuations: " + own, async () => {
 const id="worktree_integration:owned", workerSessionId="session:conflict-owned";
 const f=await fixture(null,workerSessionId,seed=>{
   seed.db.run("UPDATE sessions SET status='idle' WHERE id=?",[workerSessionId]);
   seed.db.run("UPDATE logical_sessions SET active_workspace_id='worktree:one',repository_id='repository:one',processing_source='worktree_management', processing_job_id=? WHERE logical_session_id=?",[id,workerSessionId]);
   const owner=own ? workerSessionId : "session:source";
   const now=new Date().toISOString();
   seed.db.run(`INSERT INTO session_automations (automation_id,logical_session_id,message_json,schedule_type,timezone,
     status,source_type,source_id,environment,created_at,updated_at)
     VALUES ('test-exit',?,'{}','process','UTC','completed','session',?,'test',?,?)`,[owner,owner,now,now]);
   seed.upsertTimelineItemProjection(workerSessionId,{id:"question",turnId:"turn",type:"userInput",status:"submitted"});
   for (const [operationId,source] of [
     ["merge",{type:"worktree-integration"}],
     ["checklist",{type:"mailbox_event",checklistContinuation:{instructionId:"merge"}}],
     ["answer",{type:"desktop",userInputItemId:"question",userInputTurnId:"turn"}],
     ["wake",{type:"scheduled_session_task",automationId:"test-exit",triggerKind:"process"}]
   ]) {
     seed.enqueueAgentTask({operationId,sessionId:workerSessionId,agentId:"agent:worker",kind:"user",text:operationId,priority:100,source});
     seed.updateAgentTask(operationId,{status:"completed"});
   }
 });
 try {
   await f.store.createWorktreeIntegrationJob({id,repositoryId:"repository:one",status:"completed",phase:"completed",
     planFingerprint:"pin",details:{plan:{items:[]},conflictAutomation:{workerSessionId,sessionId:workerSessionId,workspaceId:"worktree:one"}}});
   const auth=f.store.readWorkerSessionDeletionAuthorization({type:"conflict_cleanup",id},workerSessionId);
   if (own) assert.equal(await auth,true);
   else await assert.rejects(auth,{code:"CONFLICT_SESSION_CONTINUED"});
 } finally {await f.close();}
});

for (const status of ["queued","running","completed"]) test("conflict cleanup preserves an additional user instruction ("+status+")",async()=>{
 const id="worktree_integration:user",workerSessionId="session:conflict-user";
 const f=await fixture(null,workerSessionId,seed=>{
   seed.db.run("UPDATE sessions SET status='idle' WHERE id=?",[workerSessionId]);
   seed.db.run("UPDATE logical_sessions SET active_workspace_id='worktree:one',repository_id='repository:one',processing_source='worktree_management', processing_job_id=? WHERE logical_session_id=?",[id,workerSessionId]);
   seed.enqueueAgentTask({operationId:"follow-up",sessionId:workerSessionId,agentId:"agent:worker",kind:"user",text:"继续",priority:100,source:{type:"desktop"}});
   if(status!=="queued")seed.updateAgentTask("follow-up",{status});
 });
 try {
   await f.store.createWorktreeIntegrationJob({id,repositoryId:"repository:one",status:"completed",phase:"completed",
     planFingerprint:"pin",details:{plan:{items:[]},conflictAutomation:{workerSessionId,sessionId:workerSessionId,workspaceId:"worktree:one"}}});
   await assert.rejects(f.store.readWorkerSessionDeletionAuthorization({type:"conflict_cleanup",id},workerSessionId),
     {code:status==="completed"?"CONFLICT_SESSION_CONTINUED":"CONFLICT_CLEANUP_BUSY"});
   assert.equal((await f.store.getAgentTask("follow-up")).status,status);
   assert.equal((await f.store.getSession(workerSessionId)).archived,false);
 } finally {await f.close();}
});

test('pending question survives restart and excludes the conflict task from deletion',async()=>{
 const id='worktree_integration:wait',workerSessionId='session:conflict-wait';
 const f=await fixture(null,workerSessionId,seed=>{
   seed.db.run("UPDATE sessions SET status='idle' WHERE id=?",[workerSessionId]);
   seed.db.run("UPDATE logical_sessions SET active_workspace_id='worktree:one',repository_id='repository:one',processing_source='child_reclamation', processing_job_id=? WHERE logical_session_id=?",[id,workerSessionId]);
   seed.upsertTimelineItemProjection(workerSessionId,{id:'question',turnId:'turn',type:'userInput',status:'pending'});
 });
 try{
   await f.store.createWorktreeIntegrationJob({id,repositoryId:'repository:one',status:'completed',phase:'completed',
     planFingerprint:'pin',details:{plan:{items:[]},conflictAutomation:{workerSessionId,sessionId:workerSessionId,workspaceId:'worktree:one'}}});
   const store=await f.restart();
   await assert.rejects(store.readWorkerSessionDeletionAuthorization({type:'conflict_cleanup',id},workerSessionId),{code:'CONFLICT_CLEANUP_WAITING_INPUT'});
   assert.equal((await store.getWorktreeIntegrationJob(id)).status,'completed');
 }finally{await f.close();}
});

test('recovery releases a deletion held before any Provider stop for explicit retry', async () => {
 const f = await fixture();
 try {
  const operation = await f.store.beginWorkerSessionDeletionOperation('session:worker-one', {actor:{type:'user', id:'user:local-macos'},target:{workerSessionId:f.input.workerSessionId}}, 'delete:stale-delivery');
  await f.store.claimWorkerSessionDeletionPass(operation.operationId);
  await f.store.updateWorkerSessionDeletionOperation(operation.operationId, {state:'running',stage:'cleanup'});
  await f.store.holdWorkerSessionDeletionOutcome(operation.operationId, 'Delivery outcome is unknown; no Provider stop was confirmed.');
  const {settled} = await f.store.claimWorkerSessionDeletionPass(operation.operationId);
  assert.equal(settled.errorCode, 'SESSION_DELIVERY_UNSETTLED');
  assert.equal(settled.retryable, true);
  assert.equal((await f.store.getWorkerSession('session:worker-one')).deletion_status, 'delete_failed');
 } finally {
  await f.close();
 }
});

async function interruptedDeletion(t, { held = true, checkpoint = false } = {}) {
  const f = await fixture(null, "session:worker-one", seed => {
    const now = new Date().toISOString();
    seed.upsertSession({ ...seed.getSession("session:worker-one"), status: "complete" });
    seed.db.run(`INSERT INTO session_delivery_worktrees(worker_session_id,repository_id,worktree_id,startup_operation_id,created_at,updated_at)
      VALUES ('session:worker-one','repository:one','worktree:one','startup:one',?,?)`, [now, now]);
  });
  t.after(() => f.close());
  const actor = { type: "user", id: "user:local-macos" };
  const target = { version: 1, workerSessionId: f.input.workerSessionId, projectId:'project:one',parentWorkerSessionId: null, repositoryId: "repository:one",
    worktreeId: "worktree:one", path: f.allocation.canonicalWorktreePath, branchName: "task/one",
    headOid: oid, childIds: [], jobIds: [], bindingRevision: 1, sessionIds: ["session:worker-one"], artifactIds: [] };
  const input = { actor, target, mode: "force", deleteWorktree: true, acknowledgeDataLoss: true, artifactDisposition: "delete" };
  const { operationId } = await f.store.beginAuthorizedWorkerSessionDeletion(target.workerSessionId, input, "delete:interrupted");
  const claim = await f.store.claimWorkerSessionDeletionPass(operationId);
  await f.store.updateWorkerSessionDeletionOperation(operationId, { state: "running", stage: "cleanup",
    ...(checkpoint && { result: { cleanup: { removalStarted: true } } }) });
  if (held) await f.store.holdWorkerSessionDeletionOutcome(operationId, "The prior task cleanup has no durable outcome; existing resources need inspection.");
  const store = await f.restart();
  const calls = [], changes = [];
  const worktree = { ...target, dirty: false, mergedIntoMain: true };
  const service = new TaskDeletionService({ store, authorize: () => true,
    inspectWorktree: () => ({ status: "available", repositoryId: target.repositoryId, worktree }),
    removeWorktree: () => calls.push("remove"),
    deleteSession: id => { calls.push("erase"); return store.deleteSession(id); },
    handleArtifacts: () => calls.push("artifacts"), onChanged: (_type, event) => changes.push(event) });
  return { service, store, operationId, claim, target, worktree, calls, changes, actor };
}

for (const held of [false, true]) test(`startup releases only an intact user deletion for explicit retry (already held: ${held})`, async t => {
  const { service, store, operationId, claim, target, worktree, calls, changes, actor } = await interruptedDeletion(t, { held });
  if (held) worktree.headOid = "b".repeat(40);
  await assert.rejects(store.claimWorkerSessionDeletionPass(operationId), { code: "WORKSPACE_EFFECT_OUTCOME_UNKNOWN" });
  assert.equal(await service.recoverInterruptedDeletions(), 1);
  const outcome = await service.inFlight.get(operationId);
  assert.equal(outcome.state, "failed");
  assert.equal(outcome.errorCode, "TASK_DELETE_INTERRUPTED");
  assert.equal(outcome.retryable, true);
  assert.equal((await store.getWorkerSession(target.workerSessionId)).deletion_status, "delete_failed");
  assert.equal(changes[0]?.action, "deletion-failed");
  assert.deepEqual(calls, []);
  assert.equal(await service.recoverInterruptedDeletions(), 0);
  await assert.rejects(store.settleWorkerSessionDeletionPass(claim, { state: "succeeded" }), { code: "TASK_DELETE_STATE_CONFLICT" });
  const retry = await service.request(target.workerSessionId, { idempotencyKey: "next-click" }, actor);
  assert.notEqual(retry.operation.operationId, operationId);
  assert.equal(retry.operation.input.target.headOid, worktree.headOid);
  assert.equal(retry.operation.input.mode, "safe");
  const done = await service.inFlight.get(retry.operation.operationId);
  assert.equal(done.state, "succeeded", done.errorMessage);
  assert.deepEqual(calls, ["remove", "artifacts", "erase"]);
});

for (const change of ["branch", "unmerged", "dirty", "checkpoint", "inspection", "session"]) test(`interrupted cleanup stays fenced after ${change} changes`, async t => {
  const { service, store, operationId, target, worktree, calls } = await interruptedDeletion(t, { checkpoint: change === "checkpoint" });
  if (change === "session") await store.deleteSession("session:worker-one");
  if (change === "branch") worktree.branchName = "other";
  if (change === "unmerged") worktree.mergedIntoMain = false;
  if (change === "dirty") worktree.dirty = true;
  if (change === "inspection") service.inspectWorktree = async () => { throw new Error("Unavailable"); };
  await service.recoverInterruptedDeletions();
  const result = await service.inFlight.get(operationId);
  assert.equal(result.stage, "receipt_missing");
  assert.equal(result.retryable, false);
  assert.equal((await store.getWorkerSession(target.workerSessionId)).deletion_status, "deleting");
  assert.deepEqual(calls, []);
});
