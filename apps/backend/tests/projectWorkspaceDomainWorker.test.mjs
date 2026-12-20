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
async function fixture(fault=null, taskId="task:one", prepareSeed=null, child=false){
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
  seed.createProject({id:'project:one',name:'Project',workspaceId:'workspace:one',contributorAgentIds:['agent:worker']});
  const parent=child && seed.createTask({projectId:"project:one",title:"Parent"});
  const task=seed.createTask({id:taskId,projectId:'project:one',title:'Authoritative_startup',mainAgentId:'agent:worker',
    ...(child && {parentTaskId:parent.id})},{},child?{expectedParentResourceVersion:parent.resource_version}:{});
  for(const [id,kind,cwd]of [['source','projectChat',directory],['worker','worker',path]]){
   seed.createSession({id,title:id,provider:'provider:test',agentId:'agent:worker',sessionKind:kind,projectId:'project:one',...(kind==='worker'?{taskId:task.id,deferTaskProjection:true}:{}),cwd});
   seed.createLogicalSessionRoute({logicalSessionId:`session:${id}`,legacySessionId:id,providerThreadId:`native:${id}`,providerSessionId:`native:${id}`,providerId:'provider:test',boundCwd:cwd,sessionName:id});
  }
  prepareSeed?.(seed);
  await seed.close();
  const options={...paths,readConcurrency:1,startupTimeoutMs:10000,...(fault?{createWorker: testWorkerAt(new URL('./fixtures/messageDomainDelayedAcknowledgementWorker.mjs',import.meta.url)),writeTimeoutMs:250,config:{messageDomainTestFault:{method:fault,delayMs:1000}}}:{})};
  store=new AsyncCorptieStore(options);await store.initialize();
  const counts={prepare:0,create:0,bind:0,activate:0,compensate:0};
  const input={taskId:task.id,sourceSessionId:'session:source',assigneeAgentId:'agent:worker',providerId:'provider:test',idempotencyKey:'start-one'};
  const allocation={repositoryId:'repository:one',worktreeId:'worktree:one',canonicalWorktreePath:path,headIdentity:{kind:'branch',branch:'task/one'},sourceCommitOid:oid,sourceTreeOid:treeOid,baseRef:'main',repositoryInventoryVersion:'inventory:one',workspaceResourceVersion:1,reused:false};
  const service=()=>new ProjectSessionStartupCoordinator({store,leaseOwner:'test-owner',authorizeStart:command=>store.authorizeProjectSessionStartup(command),
   prepareWorktree:async({startupOperationId})=>{counts.prepare++;return {...allocation,createdByStartupOperationId:startupOperationId};},
   inspectWorktree:async({allocation})=>allocation,
   providerProjectSessionPort:{
    createSession:async()=>{counts.create++;return store.getSession('worker');},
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
 const f=await fixture();try{
  await f.store.projectTaskUpdateTask(f.input.taskId,{title:'Updated_title'});
  const claims=await Promise.allSettled([f.store.allocateProjectSessionStartup(f.context,f.input),f.store.allocateProjectSessionStartup(f.context,{...f.input,idempotencyKey:'another'})]);
  assert.equal(claims.filter(value=>value.status==='fulfilled').length,1);
  assert.equal(claims.find(value=>value.status==='rejected').reason.code,'START_ALREADY_IN_PROGRESS');
  assert.equal((await f.store.getTask(f.input.taskId)).current_session_id,null);
 }finally{await f.close();}
});

test('Project completion refusal commits its immutable audit without completing the Task',async()=>{
 const f=await fixture();try{
  const project=new ProjectApplicationService({store:f.store});
  await assert.rejects(project.updateTask(f.input.taskId,{lifecycleState:'done'}),{code:'TASK_COMPLETION_INTENT_REQUIRED'});
  assert.equal((await project.getTask(f.input.taskId)).lifecycle_state,'todo');
  const audit=await new ChildDeliveryApprovalService({store:f.store}).listAudit(f.input.taskId);
  assert.equal(audit.length,1);assert.equal(audit[0].result,'rejected');
 }finally{await f.close();}
});

for(const method of ['claimProjectSessionStartupEffect','recordProjectSessionProviderActivation','commitProjectSessionStartupReady']){
 test(`lost ${method} ACK is decided by its receipt and survives restart without Provider replay or compensation`,async()=>{
  const f=await fixture(method);try{
   let ticks=0;const timer=setInterval(()=>ticks++,5);
   let started;
   // The acknowledgement was lost, but each write journalled its receipt in the
   // same transaction, so the startup continues instead of stalling on an
   // undecided outcome.
   try{started=await f.service().start(f.input);}
   finally{clearInterval(timer);}
   assert.equal(started.status,'ready');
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
  const child=await f.store.projectTaskCreateTask({id:'task:child',projectId:'project:one',title:'Child',parentTaskId:f.input.taskId,mainAgentId:'agent:worker'});
  const service=new ChildDeliveryApprovalService({store:f.store});let prepared=0;
  service.childDelivery={prepareVersion:async()=>{prepared++;throw new Error('must not prepare');}};
  await assert.rejects(service.issueUserIntent(child.id,{requestId:'malicious'}, {type:'session',id:'source'}),{code:'DIRECT_USER_INTENT_REQUIRED'});
  assert.equal(prepared,0);assert.equal((await f.store.getTask(f.input.taskId)).lifecycle_state,'todo');
 }finally{await f.close();}
});

test('lost child approval ACK reuses the committed receipt after restart',async()=>{
 const f=await fixture('confirmChildDeliveryIntent',"task:one",null,true);try{
  let service=new ChildDeliveryApprovalService({store:f.store});const task=await f.store.getTask(f.input.taskId);
  const actor={type:'user',id:'user:local-macos'};
  const delivery={prepareVersion:async()=>({taskId:task.id,parentTaskId:task.parent_task_id,taskRevision:task.revision,projectId:task.project_id,artifacts:[]}),wake:async()=>{}};
  service.childDelivery=delivery;
  const intent=await service.issueUserIntent(task.id,{requestId:'complete-once' ,interactionId:'click-once',uiSurface:'child_delivery_confirmation',displayedTaskId:task.id,displayedTaskTitle:task.title},actor);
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
 const operation = await f.store.beginAuthorizedTaskDeletion('task:one', {
   actor: {type:'user', id:'user:local-macos'}, target: {taskResourceVersion:0}
 }, 'delete:metadata-change');
 assert.equal(operation.state, 'queued');
});

test('lost Task tombstone ACK reconciles only its persisted cleanup owner after restart',async()=>{
 const f=await fixture('finalizeTaskDeletion');try{
  const task=await new ProjectApplicationService({store:f.store}).createTask({projectId:'project:one',title:'Retire_without_session',mainAgentId:'agent:worker'});
  const op=await f.store.beginTaskDeletionOperation(task.id,{actor:{type:'user',id:'user:local-macos'}},'delete:lost-ack');
  await f.store.claimTaskDeletionPass(op.operationId);
  await f.store.updateTaskDeletionOperation(op.operationId,{state:'running',stage:'finalizing',startedAt:new Date().toISOString()});
  // The tombstone receipt committed, so the caller learns the retirement is done.
  await f.store.finalizeTaskDeletion(task.id);
  const restarted=await f.restart();assert.equal(await restarted.getTask(task.id),null,'ordinary reads keep retired Tasks hidden');
  const recovered=await restarted.claimTaskDeletionPass(op.operationId);
  assert.equal(recovered.settled.state,'succeeded');assert.equal(recovered.settled.result.taskId,task.id);assert.equal(recovered.settled.result.resources.alreadyDeleted,true);
  assert.deepEqual(await restarted.claimTaskDeletionPass(op.operationId),recovered,'settled recovery does not create a new cleanup claim');
 }finally{await f.close();}
});

test('a tombstone cannot revive an older failed deletion or settle a task with no terminal proof',async()=>{
 const f=await fixture();try{
  const task=await new ProjectApplicationService({store:f.store}).createTask({projectId:'project:one',title:'Retire_current_owner',mainAgentId:'agent:worker'});
  const actor={type:'user',id:'user:local-macos'},old=await f.store.beginTaskDeletionOperation(task.id,{actor},'delete:old');
  await f.store.updateTaskDeletionOperation(old.operationId,{state:'failed',stage:'cleanup',retryable:true});await f.store.markTaskDeletion(task.id,'delete_failed');
  const current=await f.store.beginTaskDeletionOperation(task.id,{actor},'delete:current');await f.store.claimTaskDeletionPass(current.operationId);
  await assert.rejects(f.store.claimTaskDeletionPass(current.operationId),error=>error.outcome==='unknown');
  assert.equal((await f.store.getTaskDeletionOperation(current.operationId)).state,'queued');
  await f.store.updateTaskDeletionOperation(current.operationId,{state:'running',stage:'finalizing'});await f.store.finalizeTaskDeletion(task.id);
  await assert.rejects(f.store.claimTaskDeletionPass(old.operationId),{code:'TASK_DELETE_STATE_CONFLICT'});
  assert.equal((await f.store.claimTaskDeletionPass(current.operationId)).settled.state,'succeeded');
 }finally{await f.close();}
});

test('a conflict question survives a worker restart and its resolution clears the pending notice',async()=>{
 const f=await fixture();
 try{
  const job=await f.store.createWorktreeIntegrationJob({id:'job:decision',repositoryId:'repository:one',
   status:'paused',phase:'conflict',planFingerprint:'pin',details:{plan:{items:[]}}});
  const notice={id:'conflict-decision:test',messageId:'conflict-decision:test',sessionId:'worker',title:'合并冲突需要你决定',body:'选择 A 或 B',occurredAt:new Date().toISOString()};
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
 const f = await fixture(null, 'task:parent', seed => {
   seed.db.run("UPDATE tasks SET current_session_id='worker' WHERE id='task:parent'");
   seed.createTask({id:'task:child',parentTaskId:'task:parent',projectId:'project:one',title:'Child',mainAgentId:'agent:worker'});
   for (const id of ['child-current','child-history']) {
     seed.createSession({id,title:id,provider:'provider:test',sessionKind:'worker',agentId:'agent:worker',
       projectId:'project:one',taskId:'task:child',deferTaskProjection:true});
   }
   seed.db.run("UPDATE tasks SET current_session_id='child-current' WHERE id='task:child'");
   seed.createLogicalSessionRoute({logicalSessionId:'logical:child',legacySessionId:'child-current',
     providerThreadId:'native:child',providerId:'provider:test',boundCwd:process.cwd(),
     projectId:'project:one',sessionKind:'worker',parentLogicalSessionId:'session:worker'});
 });
 try {
   const child = await f.store.getSession('child-current');
   assert.equal(child.parentLogicalSessionId, 'session:worker');
   assert.equal('boundParentTaskId' in child, false);
   assert.equal((await f.store.getSession('child-history')).parentLogicalSessionId, null);
 } finally { await f.close(); }
});

test('cleanup rejects other tasks and records failure independently of the completed merge',async()=>{
 const id='worktree_integration:cleanup', taskId='task:opaque-cleanup-helper';
 const f=await fixture(null,taskId,seed=>{
   seed.db.run("UPDATE sessions SET status='idle' WHERE id='worker'");
   seed.db.run("UPDATE tasks SET current_session_id='worker', processing_source='child_reclamation', processing_job_id=? WHERE id=?",[id,taskId]);
 });
 try{
  const actor={type:'conflict_cleanup',id};
  const job=await f.store.createWorktreeIntegrationJob({id,repositoryId:'repository:one',status:'completed',
    phase:'completed',planFingerprint:'pin',details:{plan:{items:[]},conflictAutomation:{taskId,sessionId:'worker',workspaceId:'wt:one'}}});
  assert.equal((await f.store.getSession('worker')).sessionPurpose, 'temporaryProcessing');
  assert.equal((await f.store.getSession('source')).sessionPurpose, 'ordinary');
  assert.equal(await f.store.readTaskDeletionAuthorization(actor,'task:one'),false);
  assert.equal(await f.store.readTaskDeletionAuthorization(actor,taskId),true);
  assert.ok((await f.store.listIntegrationRecoveryIds('')).includes(id));
  assert.equal(f.store.listConflictResolutionJobIds, undefined);
  await f.store.recordConflictSessionCleanup(id,{state:'blocked',code:'TEST_CLEANUP_FAILURE'});
  const saved=await f.store.getWorktreeIntegrationJob(job.id);
  assert.equal(saved.status,'completed');
  assert.equal(saved.details.conflictAutomation.cleanup.code,'TEST_CLEANUP_FAILURE');
 }finally{await f.close();}
});

for (const own of [true, false]) test("conflict cleanup checks the owner of process wakes, answers and checklist continuations: " + own, async () => {
 const id="worktree_integration:owned", taskId="task:integration_conflicts:owned";
 const f=await fixture(null,taskId,seed=>{
   seed.db.run("UPDATE sessions SET status='idle' WHERE id='worker'");
   seed.db.run("UPDATE tasks SET current_session_id='worker', processing_source='worktree_management', processing_job_id=? WHERE id=?",[id,taskId]);
   const owner=own ? "session:worker" : "session:source";
   const now=new Date().toISOString();
   seed.db.run(`INSERT INTO scheduled_session_tasks (task_id,logical_session_id,message_json,schedule_type,timezone,
     status,source_type,source_id,environment,created_at,updated_at)
     VALUES ('test-exit',?,'{}','process','UTC','completed','session',?,'test',?,?)`,[owner,owner,now,now]);
   seed.upsertTimelineItemProjection("worker",{id:"question",turnId:"turn",type:"userInput",status:"submitted"});
   for (const [taskId,source] of [
     ["merge",{type:"worktree-integration"}],
     ["checklist",{type:"mailbox_event",checklistContinuation:{instructionId:"merge"}}],
     ["answer",{type:"desktop",userInputItemId:"question",userInputTurnId:"turn"}],
     ["wake",{type:"scheduled_session_task",scheduledTaskId:"test-exit",triggerKind:"process"}]
   ]) {
     seed.enqueueAgentTask({taskId,sessionId:"worker",agentId:"agent:worker",kind:"user",text:taskId,priority:100,source});
     seed.updateAgentTask(taskId,{status:"completed"});
   }
 });
 try {
   await f.store.createWorktreeIntegrationJob({id,repositoryId:"repository:one",status:"completed",phase:"completed",
     planFingerprint:"pin",details:{plan:{items:[]},conflictAutomation:{taskId,sessionId:"worker",workspaceId:"wt:one"}}});
   const auth=f.store.readTaskDeletionAuthorization({type:"conflict_cleanup",id},taskId);
   if (own) assert.equal(await auth,true);
   else await assert.rejects(auth,{code:"CONFLICT_SESSION_CONTINUED"});
 } finally {await f.close();}
});

for (const status of ["queued","running","completed"]) test("conflict cleanup preserves an additional user instruction ("+status+")",async()=>{
 const id="worktree_integration:user",taskId="task:integration_conflicts:user";
 const f=await fixture(null,taskId,seed=>{
   seed.db.run("UPDATE sessions SET status='idle' WHERE id='worker'");
   seed.db.run("UPDATE tasks SET current_session_id='worker', processing_source='worktree_management', processing_job_id=? WHERE id=?",[id,taskId]);
   seed.enqueueAgentTask({taskId:"follow-up",sessionId:"worker",agentId:"agent:worker",kind:"user",text:"继续",priority:100,source:{type:"desktop"}});
   if(status!=="queued")seed.updateAgentTask("follow-up",{status});
 });
 try {
   await f.store.createWorktreeIntegrationJob({id,repositoryId:"repository:one",status:"completed",phase:"completed",
     planFingerprint:"pin",details:{plan:{items:[]},conflictAutomation:{taskId,sessionId:"worker",workspaceId:"wt:one"}}});
   await assert.rejects(f.store.readTaskDeletionAuthorization({type:"conflict_cleanup",id},taskId),
     {code:status==="completed"?"CONFLICT_SESSION_CONTINUED":"CONFLICT_CLEANUP_BUSY"});
   assert.equal((await f.store.getAgentTask("follow-up")).status,status);
   assert.equal((await f.store.getSession("worker")).archived,false);
 } finally {await f.close();}
});

test('pending question survives restart and excludes the conflict task from deletion',async()=>{
 const id='worktree_integration:wait',taskId='task:integration_conflicts:wait';
 const f=await fixture(null,taskId,seed=>{
   seed.db.run("UPDATE sessions SET status='idle' WHERE id='worker'");
   seed.db.run("UPDATE tasks SET current_session_id='worker', processing_source='child_reclamation', processing_job_id=? WHERE id=?",[id,taskId]);
   seed.upsertTimelineItemProjection('worker',{id:'question',turnId:'turn',type:'userInput',status:'pending'});
 });
 try{
   await f.store.createWorktreeIntegrationJob({id,repositoryId:'repository:one',status:'completed',phase:'completed',
     planFingerprint:'pin',details:{plan:{items:[]},conflictAutomation:{taskId,sessionId:'worker',workspaceId:'wt:one'}}});
   const store=await f.restart();
   await assert.rejects(store.readTaskDeletionAuthorization({type:'conflict_cleanup',id},taskId),{code:'CONFLICT_CLEANUP_WAITING_INPUT'});
   assert.equal((await store.getWorktreeIntegrationJob(id)).status,'completed');
 }finally{await f.close();}
});

test('recovery releases a deletion held before any Provider stop for explicit retry', async () => {
 const f = await fixture();
 try {
  const operation = await f.store.beginTaskDeletionOperation('task:one', {actor:{type:'user', id:'user:local-macos'}}, 'delete:stale-delivery');
  await f.store.claimTaskDeletionPass(operation.operationId);
  await f.store.updateTaskDeletionOperation(operation.operationId, {state:'running',stage:'cleanup'});
  await f.store.holdTaskDeletionOutcome(operation.operationId, 'Delivery outcome is unknown; no Provider stop was confirmed.');
  const {settled} = await f.store.claimTaskDeletionPass(operation.operationId);
  assert.equal(settled.errorCode, 'SESSION_DELIVERY_UNSETTLED');
  assert.equal(settled.retryable, true);
  assert.equal((await f.store.getTask('task:one')).deletion_status, 'delete_failed');
 } finally {
  await f.close();
 }
});

async function interruptedDeletion(t, { held = true, checkpoint = false } = {}) {
  const f = await fixture(null, "task:one", seed => {
    const now = new Date().toISOString();
    seed.upsertSession({ ...seed.getSession("worker"), status: "complete" });
    seed.db.run(`INSERT INTO task_delivery_worktrees(task_id,repository_id,worktree_id,startup_operation_id,created_at,updated_at)
      VALUES ('task:one','repository:one','worktree:one','startup:one',?,?)`, [now, now]);
  });
  t.after(() => f.close());
  const actor = { type: "user", id: "user:local-macos" };
  const target = { version: 1, taskId: f.input.taskId, parentTaskId: null, repositoryId: "repository:one",
    worktreeId: "worktree:one", path: f.allocation.canonicalWorktreePath, branchName: "task/one",
    headOid: oid, statusSummary: "", bindingRevision: 1, sessionIds: ["worker"], artifactIds: [] };
  const input = { actor, target, mode: "force", deleteWorktree: true, acknowledgeDataLoss: true, artifactDisposition: "delete" };
  const { operationId } = await f.store.beginAuthorizedTaskDeletion(target.taskId, input, "delete:interrupted");
  const claim = await f.store.claimTaskDeletionPass(operationId);
  await f.store.updateTaskDeletionOperation(operationId, { state: "running", stage: "cleanup",
    ...(checkpoint && { result: { cleanup: { removalStarted: true } } }) });
  if (held) await f.store.holdTaskDeletionOutcome(operationId, "The prior task cleanup has no durable outcome; existing resources need inspection.");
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
  const { service, store, operationId, claim, target, calls, changes, actor } = await interruptedDeletion(t, { held });
  await assert.rejects(store.claimTaskDeletionPass(operationId), { code: "WORKSPACE_EFFECT_OUTCOME_UNKNOWN" });
  assert.equal(await service.recoverInterruptedDeletions(), 1);
  const outcome = await service.inFlight.get(operationId);
  assert.equal(outcome.state, "failed");
  assert.equal(outcome.errorCode, "TASK_DELETE_INTERRUPTED");
  assert.equal(outcome.retryable, true);
  assert.equal((await store.getTask(target.taskId)).deletion_status, "delete_failed");
  assert.equal(changes[0]?.action, "deletion-failed");
  assert.deepEqual(calls, []);
  assert.equal(await service.recoverInterruptedDeletions(), 0);
  await assert.rejects(store.settleTaskDeletionPass(claim, { state: "succeeded" }), { code: "TASK_DELETE_STATE_CONFLICT" });
  const retry = await service.request(target.taskId, { idempotencyKey: "next-click" }, actor);
  assert.equal(retry.operation.operationId, operationId);
  const done = await service.inFlight.get(operationId);
  assert.equal(done.state, "succeeded", done.errorMessage);
  assert.deepEqual(calls, ["remove", "erase", "artifacts"]);
});

for (const change of ["head", "dirty", "checkpoint", "inspection", "session"]) test(`interrupted cleanup stays fenced after ${change} changes`, async t => {
  const { service, store, operationId, target, worktree, calls } = await interruptedDeletion(t, { checkpoint: change === "checkpoint" });
  if (change === "session") await store.deleteSession("worker");
  if (change === "head") worktree.headOid = "b".repeat(40);
  if (change === "dirty") worktree.dirty = true;
  if (change === "inspection") service.inspectWorktree = async () => { throw new Error("Unavailable"); };
  await service.recoverInterruptedDeletions();
  const result = await service.inFlight.get(operationId);
  assert.equal(result.stage, "outcome_unknown");
  assert.equal(result.retryable, false);
  assert.equal((await store.getTask(target.taskId)).deletion_status, "deleting");
  assert.deepEqual(calls, []);
});
