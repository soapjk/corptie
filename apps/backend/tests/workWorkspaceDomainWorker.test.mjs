import {testWorkerAt} from "./helpers/testWorkerAt.mjs";
import {SessionRuntimeReleaseService} from '../src/application/sessionRuntimeReleaseService.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,rm,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CorptieStore} from '../src/store/corptieStore.mjs';
import {AsyncCorptieStore} from '../src/store/asyncCorptieStore.mjs';
import {WorkSessionStartupCoordinator} from '../src/application/workSessionStartupCoordinator.mjs';
import {WorkApplicationService} from '../src/application/workApplicationService.mjs';
import {TaskCompletionService} from '../src/application/taskCompletionService.mjs';

const oid='a'.repeat(40),treeOid='b'.repeat(40),hash='c'.repeat(64);
async function fixture(fault=null){
 const directory=await mkdtemp(join(tmpdir(),'corptie-work-domain-'));
 const paths={dbPath:join(directory,'db.sqlite'),configPath:join(directory,'config.json'),dataRoot:directory};
 const seed=new CorptieStore(paths);let store;
 try{
  await seed.initialize();
  seed.createAgent({id:'agent:worker',name:'Worker',role:'independentContributor'});
  seed.createWorkspace({workspaceId:'workspace:one',rootPath:directory,canonicalRootPath:directory,kind:'linkedLocal',ownership:'userManaged',status:'ready'});
  const now=new Date().toISOString(),path=join(directory,'worktree');await mkdir(path);
  seed.db.run('INSERT INTO git_repositories (repository_id,workspace_id,common_git_dir,discovered_at,last_validated_at) VALUES (?,?,?,?,?)',['repository:one','workspace:one',join(directory,'.git'),now,now]);
  seed.db.run(`INSERT INTO git_worktrees (worktree_id,repository_id,path,canonical_path,git_dir,is_main,availability,head_oid,branch_ref,branch_name,detached,inventory_version,observed_at,raw_json) VALUES ('worktree:one','repository:one',?,?,?,0,'available',?,'refs/heads/task/one','task/one',0,'inventory:one',?,'{}')`,[path,path,join(directory,'.git','worktrees','one'),oid,now]);
  seed.createWork({id:'work:one',name:'Work',workspaceId:'workspace:one',contributorAgentIds:['agent:worker']});
  const task=seed.createTask({id:'task:one',workId:'work:one',title:'Authoritative_startup',mainAgentId:'agent:worker'});
  for(const [id,kind,cwd]of [['source','workChat',directory],['worker','worker',path]]){
   seed.createSession({id,title:id,provider:'provider:test',agentId:'agent:worker',sessionKind:kind,workId:'work:one',...(kind==='worker'?{taskId:task.id,deferTaskProjection:true}:{}),cwd});
   seed.createLogicalSessionRoute({logicalSessionId:`session:${id}`,legacySessionId:id,providerThreadId:`native:${id}`,providerSessionId:`native:${id}`,providerId:'provider:test',boundCwd:cwd,sessionName:id});
  }
  await seed.close();
  const options={...paths,readConcurrency:1,startupTimeoutMs:10000,...(fault?{createWorker: testWorkerAt(new URL('./fixtures/messageDomainDelayedAcknowledgementWorker.mjs',import.meta.url)),writeTimeoutMs:250,config:{messageDomainTestFault:{method:fault,delayMs:1000}}}:{})};
  store=new AsyncCorptieStore(options);await store.initialize();
  const counts={prepare:0,create:0,bind:0,activate:0,compensate:0};
  const input={taskId:task.id,sourceSessionId:'session:source',assigneeAgentId:'agent:worker',expectedTaskVersion:task.resource_version,providerId:'provider:test',idempotencyKey:'start-one'};
  const allocation={repositoryId:'repository:one',worktreeId:'worktree:one',canonicalWorktreePath:path,headIdentity:{kind:'branch',branch:'task/one'},sourceCommitOid:oid,sourceTreeOid:treeOid,baseRef:'main',repositoryInventoryVersion:'inventory:one',workspaceResourceVersion:1,reused:false};
  const service=()=>new WorkSessionStartupCoordinator({store,leaseOwner:'test-owner',authorizeStart:command=>store.authorizeWorkSessionStartup(command),
   prepareWorktree:async({startupOperationId})=>{counts.prepare++;return {...allocation,createdByStartupOperationId:startupOperationId};},
   inspectWorktree:async({allocation})=>allocation,
   providerWorkSessionPort:{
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

test('Work startup keeps authorization and version arbitration in the real writer',async()=>{
 const f=await fixture();try{
  await assert.rejects(f.store.allocateWorkSessionStartup(f.context,{...f.input,expectedTaskVersion:f.input.expectedTaskVersion+1}),{code:'TASK_VERSION_CONFLICT'});
  const claims=await Promise.allSettled([f.store.allocateWorkSessionStartup(f.context,f.input),f.store.allocateWorkSessionStartup(f.context,{...f.input,idempotencyKey:'another'})]);
  assert.equal(claims.filter(value=>value.status==='fulfilled').length,1);
  assert.equal(claims.find(value=>value.status==='rejected').reason.code,'START_ALREADY_IN_PROGRESS');
  assert.equal((await f.store.getTask(f.input.taskId)).current_session_id,null);
 }finally{await f.close();}
});

test('Work completion refusal commits its immutable audit without completing the Task',async()=>{
 const f=await fixture();try{
  const work=new WorkApplicationService({store:f.store});
  await assert.rejects(work.updateTask(f.input.taskId,{lifecycleState:'done'}),{code:'TASK_COMPLETION_INTENT_REQUIRED'});
  assert.equal((await work.getTask(f.input.taskId)).lifecycle_state,'todo');
  const audit=await new TaskCompletionService({store:f.store}).listAudit(f.input.taskId);
  assert.equal(audit.length,1);assert.equal(audit[0].result,'rejected');
 }finally{await f.close();}
});

for(const method of ['claimWorkSessionStartupEffect','recordWorkSessionProviderActivation','commitWorkSessionStartupReady']){
 test(`lost ${method} ACK survives restart without Provider replay or compensation`,async()=>{
  const f=await fixture(method);try{
   let ticks=0;const timer=setInterval(()=>ticks++,5);
   try{await assert.rejects(f.service().start(f.input),error=>error.outcome==='unknown'||error.code==='STORE_WRITE_OUTCOME_UNKNOWN');}
   finally{clearInterval(timer);}
   assert.ok(ticks>2,'the main event loop stays responsive while a writer acknowledgement is delayed');
   const before={...f.counts};await f.restart();
   if(method==='claimWorkSessionStartupEffect')assert.equal((await f.service().start(f.input)).status,'pending');
   else assert.equal((await f.service().start(f.input)).status,'ready');
   assert.equal(f.counts.activate,before.activate);assert.equal(f.counts.create,before.create);
   assert.equal(f.counts.compensate,0);
  }finally{await f.close();}
 });
}

test('an unresolved Git claim fences later writes after the process loses its receipt',async()=>{
 const f=await fixture();try{
  const scope=await f.store.readGitMutationScope('repository:one',f.allocation.canonicalWorktreePath);
  await f.store.claimGitWorkspaceEffect({scope,args:['commit','-m','local'],expectedHead:oid});
  const restarted=await f.restart();
  await assert.rejects(restarted.claimGitWorkspaceEffect({scope,args:['reset','--hard',oid],expectedHead:oid}),error=>error.code==='WORKSPACE_EFFECT_OUTCOME_UNKNOWN'&&error.outcome==='unknown');
 }finally{await f.close();}
});

test('Git effect completion rejects another owner and permits the confirmed next operation',async()=>{
 const f=await fixture();try{
  const scope=await f.store.readGitMutationScope('repository:one',f.allocation.canonicalWorktreePath);
  const claim=await f.store.claimGitWorkspaceEffect({scope,args:['commit','-m','local'],expectedHead:oid});
  const changed={...claim,claimId:'wrong-owner'};
  await assert.rejects(f.store.settleGitWorkspaceEffect(changed,{outcome:'completed',observedHead:treeOid}),{code:'GIT_EFFECT_CLAIM_CHANGED'});
  const completed=await f.store.settleGitWorkspaceEffect(claim,{outcome:'completed',observedHead:treeOid});
  assert.equal(completed.outcome,'completed');
  assert.ok((await f.store.claimGitWorkspaceEffect({scope,args:['commit','-m','next'],expectedHead:treeOid})).claimId);
 }finally{await f.close();}
});


test('Git completion survives an inventory refresh and releases the repository',async()=>{
 const f=await fixture();try{
  const scope=await f.store.readGitMutationScope('repository:one',f.allocation.canonicalWorktreePath);
  const claim=await f.store.claimGitWorkspaceEffect({scope,args:['commit','-m','local'],expectedHead:oid});
  const repository=await f.store.getGitRepository('repository:one'),tree=await f.store.getGitWorktree('worktree:one');
  await f.store.upsertGitWorkspaceSnapshot({repository:{id:repository.id,commonGitDirCanonicalPath:join(f.paths.dataRoot,'.git')},inventoryVersion:'inventory:changed',partial:true,worktrees:[{...tree,headOid:treeOid,gitDirCanonicalPath:join(f.paths.dataRoot,'.git','worktrees','one')}]});
  const receipt=await f.store.settleGitWorkspaceEffect(claim,{outcome:'completed',observedHead:treeOid});
  assert.equal(receipt.outcome,'completed');
  const next=await f.store.readGitMutationScope('repository:one',f.allocation.canonicalWorktreePath);
  assert.ok((await f.store.claimGitWorkspaceEffect({scope:next,args:['reset','--hard',oid],expectedHead:treeOid})).claimId);
 }finally{await f.close();}
});

test('an expired preparation claim without owned inventory closes once and retains resources',async()=>{
 const f=await fixture();try{
  const op=await f.store.allocateWorkSessionStartup(f.context,f.input);
  await f.store.claimWorkSessionStartupEffect(f.context,op,'prepare_worktree');
  const service=f.service();
  service.clock=()=>new Date(Date.parse(f.context.now)+60000).toISOString();
  service.leaseOwner='replacement';
  const result=await service.recover(op.startup_operation_id);
  assert.equal(result.phase,'failed_manual_cleanup');
  assert.equal((await service.recover(op.startup_operation_id)).phase,result.phase);
  assert.equal(f.counts.prepare,0);
 }finally{await f.close();}
});

test('an expired preparation claim reuses the inspected owned worktree without another allocation',async()=>{
 const f=await fixture();try{
  const op=await f.store.allocateWorkSessionStartup(f.context,f.input);
  await f.store.claimWorkSessionStartupEffect(f.context,op,'prepare_worktree');
  await f.store.claimWorktreeForStartup(op.startup_operation_id,'worktree:one','repository:one');
  const service=f.service();
  service.clock=()=>new Date(Date.parse(f.context.now)+60000).toISOString();
  service.leaseOwner='replacement';
  service.inspectWorktree=async()=>({...f.allocation,reused:true,createdByStartupOperationId:op.startup_operation_id});
  assert.equal((await service.recover(op.startup_operation_id)).status,'ready');
  assert.equal(f.counts.prepare,0);
 }finally{await f.close();}
});

test('interrupted Git writes leave one cleanup record and release the original fence',async()=>{
 const f=await fixture();try{
  const scope=await f.store.readGitMutationScope('repository:one',f.allocation.canonicalWorktreePath);
  const claim=await f.store.claimGitWorkspaceEffect({scope,args:['commit','-m','x'],expectedHead:oid});
  const input={outcome:'unknown',observedHead:oid,errorCode:'SIGTERM'};
  const settled=await f.store.settleGitWorkspaceEffect(claim,input);
  assert.equal(settled.outcome,'rejected');
  assert.equal(settled.resources_retained,true);
  assert.equal((await f.store.settleGitWorkspaceEffect(claim,input)).cleanupId,settled.cleanupId);
  assert.ok((await f.store.claimGitWorkspaceEffect({scope,args:['add','.'],expectedHead:oid})).claimId);
 }finally{await f.close();}
});

test('completion rejects unauthenticated preparation before invoking child Git work',async()=>{
 const f=await fixture();try{
  const child=await f.store.workTaskCreateTask({id:'task:child',workId:'work:one',title:'Child',parentTaskId:f.input.taskId,mainAgentId:'agent:worker'});
  const service=new TaskCompletionService({store:f.store});let prepared=0;
  service.childDelivery={prepareVersion:async()=>{prepared++;throw new Error('must not prepare');}};
  await assert.rejects(service.issueUserIntent(child.id,{requestId:'malicious'}, {type:'session',id:'source'}),{code:'DIRECT_USER_INTENT_REQUIRED'});
  assert.equal(prepared,0);assert.equal((await f.store.getTask(f.input.taskId)).lifecycle_state,'todo');
 }finally{await f.close();}
});

test('lost completion ACK reuses the committed receipt after restart',async()=>{
 const f=await fixture('completeTaskFromUserIntent');try{
  let service=new TaskCompletionService({store:f.store});const task=await f.store.getTask(f.input.taskId);
  const actor={type:'user',id:'user:local-macos'};
  const intent=await service.issueUserIntent(task.id,{requestId:'complete-once',interactionId:'click-once',uiSurface:'task_completion_confirmation',displayedTaskId:task.id,displayedTaskTitle:task.title},actor);
  const input={requestId:'complete-once',idempotencyKey:'complete-once',intentToken:intent.intentToken};
  await assert.rejects(service.completeFromUser(task.id,input,actor),{code:'STORE_WRITE_OUTCOME_UNKNOWN'});
  const restarted=await f.restart();service=new TaskCompletionService({store:restarted});
  const replay=await service.completeFromUser(task.id,input,actor);
  assert.equal(replay.idempotentReplay,true);assert.equal(replay.task.lifecycle_state,'done');
  const audit=await service.listAudit(task.id);assert.equal(audit.filter(operation=>operation.result!=='rejected').length,1);
 }finally{await f.close();}
});


test('lost runtime release claim resolves unknown and fences restore after restart',async()=>{
 const f=await fixture('claimArchivedSessionRuntimeRelease');try{
  await f.store.createSession({id:'assistant:release', title:'Assistant', provider:'provider:test', sessionKind:'assistantChat', agentId:'agent:worker'});
  await f.store.archiveSession('assistant:release',true);let disconnects=0,resumes=0;
  const sessionService={disconnectSession:async()=>{disconnects++;},resumeSession:async()=>{resumes++;}};
  const service=new SessionRuntimeReleaseService({store:f.store,sessionService});
  assert.equal((await service.request('assistant:release')).status,'unknown');assert.equal(disconnects,0);
  const restarted=await f.restart(),recovered=new SessionRuntimeReleaseService({store:restarted,sessionService});
  assert.equal((await recovered.request('assistant:release')).status,'unknown');
  await assert.rejects(recovered.restore('assistant:release'),{code:'WORKSPACE_EFFECT_OUTCOME_UNKNOWN'});
  assert.equal(disconnects,0);assert.equal(resumes,0);
 }finally{await f.close();}
});

test('lost Task tombstone ACK reconciles only its persisted cleanup owner after restart',async()=>{
 const f=await fixture('finalizeTaskDeletion');try{
  const task=await new WorkApplicationService({store:f.store}).createTask({workId:'work:one',title:'Retire_without_session',mainAgentId:'agent:worker'});
  const op=await f.store.beginTaskDeletionOperation(task.id,{actor:{type:'user',id:'user:local-macos'}},'delete:lost-ack');
  await f.store.claimTaskDeletionPass(op.operationId);
  await f.store.updateTaskDeletionOperation(op.operationId,{state:'running',stage:'finalizing',startedAt:new Date().toISOString()});
  await assert.rejects(f.store.finalizeTaskDeletion(task.id),error=>error.code==='STORE_WRITE_OUTCOME_UNKNOWN'&&error.outcome==='unknown');
  const restarted=await f.restart();assert.equal(await restarted.getTask(task.id),null,'ordinary reads keep retired Tasks hidden');
  const recovered=await restarted.claimTaskDeletionPass(op.operationId);
  assert.equal(recovered.settled.state,'succeeded');assert.equal(recovered.settled.result.taskId,task.id);assert.equal(recovered.settled.result.resources.alreadyDeleted,true);
  assert.deepEqual(await restarted.claimTaskDeletionPass(op.operationId),recovered,'settled recovery does not create a new cleanup claim');
 }finally{await f.close();}
});

test('a tombstone cannot revive an older failed deletion or settle a task with no terminal proof',async()=>{
 const f=await fixture();try{
  const task=await new WorkApplicationService({store:f.store}).createTask({workId:'work:one',title:'Retire_current_owner',mainAgentId:'agent:worker'});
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
