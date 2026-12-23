import {drainCoordinationTestEffects,committedProductEvents} from "./helpers/coordinationEffectsTest.mjs";
import {projectWorkspaceTestStore} from "./helpers/projectWorkspaceTestStore.mjs";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from 'node:test';
import assert from 'node:assert/strict';
import Ajv from 'ajv';
import {CorptieStore} from '../src/store/corptieStore.mjs';
import {ChildTaskDeliveryRepository} from '../src/store/repositories/childTaskDeliveryRepository.mjs';
import {ProjectApplicationService} from '../src/application/projectApplicationService.mjs';
import {AsyncSessionMailboxService as SessionMailboxService} from '../src/application/asyncCoordinationServices.mjs';
import {AsyncExecutionChecklistService as ExecutionChecklistService} from '../src/application/asyncCoordinationServices.mjs';
import {ExecutionChecklistContinuationService} from '../src/application/executionChecklistContinuationService.mjs';
import {CoordinationDecisionService} from '../src/application/coordinationDecisionService.mjs';
import {AsyncCoordinationProgressService as CoordinationProgressService} from '../src/application/asyncCoordinationServices.mjs';
import {coordinationProgressSchema} from '../src/application/coordinationProgressProjection.mjs';
import {publicUserInput} from '../src/application/interactionInput.mjs';
import {ShadowSessionService,SHADOW_SCOPE} from '../src/application/shadowSessionService.mjs';
import {VerificationBudgetService} from '../src/application/verificationBudgetService.mjs';
import {callExecutionChecklistTool} from '../src/application/executionChecklistDynamicTools.mjs';
import {callVerificationBudgetTool} from '../src/application/verificationBudgetDynamicTools.mjs';
import {readConflictDecisionWait} from '../src/store/projectWorkspaceDataQueries.mjs';
import {sessionToolTestContext} from './helpers/sessionToolTestAuthority.mjs';

const tick=()=>new Promise(r=>setImmediate(r));
async function fixture(t,provider='codex-app-server'){
  const directory=await mkdtemp(join(tmpdir(),'corptie-checklist-worker-'));
  const store=new CorptieStore({dbPath:join(directory,'db.sqlite'),configPath:join(directory,'config.json'),dataRoot:directory,manageProcessEnvironment:false});
  await store.initialize({resolveDataPath:false,initializeRuntimeIndexes:false});
  store.testDefaultProviderId=provider;
  t.after(async()=>{await tick();await store.close();await rm(directory,{recursive:true,force:true});});
  const namedStore=projectWorkspaceTestStore(store);
  const agent=store.createAgent({name:'Worker'}),project=await new ProjectApplicationService({store:namedStore}).createProject({name:'Plans',contributorAgentIds:[agent.agentId]});
  const task=store.createWorkerSession({projectId:project.id,title:'Plan',mainAgentId:agent.agentId});
  const sessionId=task.id,logicalId=task.id;
  store.createSession({id:sessionId,agentId:agent.agentId,title:'Plan',provider,projectId:project.id,workerSessionId:task.id,sessionKind:'worker'});
  store.createLogicalSessionRoute({logicalSessionId:logicalId,legacySessionId:sessionId,providerId:provider,providerThreadId:'plan',providerSessionId:'provider:plan',boundCwd:'/tmp',sessionName:'Plan'});
  const route=store.getLogicalSession(logicalId),events=[],mailbox=new SessionMailboxService({store:namedStore});
  const checklists=new ExecutionChecklistService({store:namedStore}),repository=checklists.repository;
  const continuation=new ExecutionChecklistContinuationService({store:namedStore,checklists,mailbox,emitEvent:(...e)=>events.push(e)});
  const context={model:true,logicalSessionId:logicalId,turnId:'initial',bindingId:route.activeBinding.bindingId,instructionId:'instruction:initial'};
  let serial=0;
  const create=async (steps=[{text:'Implement'}],ctx={})=>(await checklists.mutate(task.id,{action:'create',operationId:`create:${++serial}`,expectedRevision:(await checklists.read(task.id))?.revision??0,steps},{...context,...ctx})).checklist;
  const change=async (plan,input)=>(await checklists.mutate(task.id,{planId:plan.planId,expectedRevision:(await checklists.read(task.id,{planId:plan.planId})).revision,operationId:`change:${++serial}`,...input},{...context,instructionId:plan.instructionId})).checklist;
  const flush=()=>drainCoordinationTestEffects(namedStore,{
    'checklist.reconcile':input=>continuation.reconcile(input.planId),
    'checklist.recover':input=>continuation.recover(input.after??''),
    'queue.wake':async()=>{}
  });
  return {store,namedStore,agent,project,task,sessionId,logicalId,route,get events(){return committedProductEvents(store);},mailbox,checklists,repository,continuation,create,change,flush};
}

test('startup only schedules the live owner when stale checklist rows survived deletion', async t => {
  const f = await fixture(t);
  const plan = await f.create();
  await f.change(plan, {action:'close'});
  await drainCoordinationTestEffects(f.namedStore, {'checklist.reconcile':async()=>{}});
  const stale = {...plan, planId:'old-plan', logicalSessionId:'logical:removed', instructionId:'old-instruction'};
  f.store.db.run("INSERT INTO erased_session_ids VALUES(?)", [stale.logicalSessionId]);
  f.store.db.run("INSERT INTO execution_checklist_plans VALUES(?,?,?,?,?,?)",
    [stale.planId, f.task.id, stale.logicalSessionId, stale.instructionId, JSON.stringify(stale), 'now']);
  f.store.db.run("INSERT INTO execution_checklist_runtime VALUES(?,1,'needs_attention',1,?,NULL,'{}','now')",
    [stale.planId, stale.logicalSessionId]);
  await f.continuation.recover();
  const scheduled = [];
  await drainCoordinationTestEffects(f.namedStore, {
    'checklist.reconcile': async ({planId}) => {
      scheduled.push(planId);
      await f.continuation.reconcile(planId);
    },
    'queue.wake':async()=>{}
  });
  // Reconciliation may schedule follow-up checks for the same plan.
  assert.deepEqual([...new Set(scheduled)], [plan.planId]);
  assert.equal(f.store.listAgentTasksForSession(f.sessionId).length,1);
});

test('an unrelated terminal event completes while another connection holds the writer', async t => {
  const f = await fixture(t);
  // Start the central port before taking the lock.
  await f.continuation.prepareEvent('WorkerSessionChanged', {workerSessionId: f.task.id});
  f.store.db.run('BEGIN IMMEDIATE');
  try {
    await f.continuation.onRuntimeEvent('AgentWorkCompleted', {sessionId: f.sessionId, turnId: 'unrelated'});
  } finally { f.store.db.run('ROLLBACK'); }
});

test('a stale event cannot mutate runtime or publish wakeups after an intervening edit', async t => {
  const f = await fixture(t);
  const plan = await f.create();
  const entry = {session: {id: f.sessionId}, event: {type:'turn.cancelled', turnId:'initial', payload:{reason:'user'}}};
  const prepared = await f.continuation.prepareEvent('turn.settled', entry);
  assert.equal(prepared.updates.length, 1);
  const runtime = await f.repository.runtime(plan.planId);
  await f.repository.saveRuntime(plan.planId, {...runtime, generation: runtime.generation + 1});
  const effects = () => f.store.selectOne("SELECT count(*) AS count FROM coordination_effect_queue").count;
  const before = effects();
  assert.equal(await f.continuation.applyEvent(prepared), false);
  assert.equal(effects(), before);
  assert.equal((await f.repository.runtime(plan.planId)).state, runtime.state);
});

for(const provider of ['codex-app-server','claude-sdk','openclacky','antigravity'])test(`${provider}: hidden unfinished plans enqueue once and never replay after recovery`,async t=>{
  const f=await fixture(t,provider),plan=(await f.create());(await f.change(plan,{action:'close'}));
  await Promise.all([f.continuation.reconcile(plan.planId),f.continuation.reconcile(plan.planId)]);
  const runtime=(await f.repository.runtime(plan.planId)),op=f.store.getAgentTask(runtime.operationId);
  assert.equal(op.status,'queued');assert.equal(op.localVisibility,'status_only');
  assert.equal(op.source.checklistContinuation.planId,plan.planId);
  const queued=[];
  f.store.reconcileInterruptedSessionExecutionAtStartup(undefined,[],null,{onQueued:id=>queued.push(id)});
  assert.deepEqual(queued,[op.operationId]);
  assert.equal(f.store.getMessageDelivery(op.source.deliveryId).status,"queued");
  const row=f.store.selectOne('SELECT * FROM session_mailbox_messages WHERE operation_id=?',[op.operationId]);
  (await f.continuation.validate(row,JSON.parse(row.authorization_json)));
  (await f.continuation.recover());await f.flush();
  assert.equal(f.store.listAgentTasksForSession(f.sessionId).length,1);
  const current=(await f.checklists.read(f.task.id,{planId:plan.planId}));
  (await f.checklists.control(f.task.id,{planId:plan.planId,action:'pause',expectedRevision:current.revision},{authenticated:true}));
  (await assert.rejects(async ()=>(await f.continuation.validate(row,JSON.parse(row.authorization_json))),{code:'CHECKLIST_CONTINUATION_RETIRED'}));
  await f.continuation.reconcile(plan.planId);
  assert.equal((await f.repository.runtime(plan.planId)).state,'paused_user');
});

test('device trust blocks automatic delivery across recovery until the item is released',async t=>{
  const f=await fixture(t);
  const plan=await f.create(),itemId=plan.steps[0].stepId;
  await f.change(plan,{action:'status',itemId,status:'blocked',requiresUser:true,reason:'等待设备端信任'});
  await f.change(plan,{action:'close'});
  await f.continuation.recover();
  await f.flush();
  const waiting=await f.repository.runtime(plan.planId);
  assert.equal(waiting.state,'waiting_user');
  assert.equal(waiting.reason,'等待设备端信任');
  assert.equal(f.store.listAgentTasksForSession(f.sessionId).length,0);
  await f.change(plan,{action:'status',itemId,status:'pending'});
  await f.flush();
  assert.equal(f.store.listAgentTasksForSession(f.sessionId).length,1);
});

test('a resolved tracked dependency releases the blocked item across reconciles',async t=>{
  const f=await fixture(t);
  const dependency=await f.create([{text:'Dependency'}],{instructionId:'instruction:dependency',turnId:'dependency'});
  await f.change(dependency,{action:'status',itemId:dependency.steps[0].stepId,status:'completed'});
  const plan=await f.create(),itemId=plan.steps[0].stepId;
  await f.change(plan,{action:'status',itemId,status:'blocked',reason:'等待依赖完成'});
  await f.repository.wait(plan.planId,{kind:'step',stepId:itemId,workerSessionId:f.task.id,
    dependencyPlanId:dependency.planId,resourceId:dependency.steps[0].stepId});
  await f.continuation.reconcile(plan.planId);
  await f.flush();
  const current=await f.checklists.read(f.task.id,{planId:plan.planId});
  assert.equal(current.steps[0].status,'pending');
  assert.equal(current.steps[0].reason,null);
  assert.equal(f.store.listAgentTasksForSession(f.sessionId).length,1);
});

test('repeated reconciles never enqueue a second continuation on top of an in-flight one',async t=>{
  const f=await fixture(t),plan=(await f.create());
  await f.continuation.reconcile(plan.planId);
  const first=(await f.repository.runtime(plan.planId));
  assert.equal(first.state,'queued');
  const firstId=first.operationId,firstSeq=first.sequence;
  for(let i=0;i<8;i++){await f.continuation.reconcile(plan.planId);await f.flush();}
  const after=(await f.repository.runtime(plan.planId));
  assert.equal(after.operationId,firstId);
  assert.equal(after.sequence,firstSeq);
  assert.equal(f.store.listAgentTasksForSession(f.sessionId).length,1);
  const retired=f.store.getAgentTask(firstId);
  assert.equal(retired.status,'queued');
});

test('a retired continuation failure cannot drive a replacement operation',async t=>{
  const f=await fixture(t),plan=(await f.create());
  await f.continuation.reconcile(plan.planId);
  const runtime=(await f.repository.runtime(plan.planId)),oldId=runtime.operationId;
  const old=f.store.getAgentTask(oldId);
  // A newer operation has already taken over the pointer. The old dispatch is
  // failing because it was retired by that takeover, not because the plan
  // needs another step dispatched.
  f.store.enqueueAgentTask({operationId:'continuation:newer',agentId:f.agent.agentId,sessionId:f.sessionId,kind:'user',priority:5,text:'newer',
    source:old.source});
  (await f.repository.saveRuntime(plan.planId,{...runtime,operationId:'continuation:newer',sequence:(runtime.sequence??0)+1,state:'queued'}));
  f.store.updateAgentTask(oldId,{status:'failed',lastError:'原清单续作已暂停、被替换或会话发生变化。',
    source:{...old.source,dispatchBlock:{code:'CHECKLIST_CONTINUATION_RETIRED',message:'retired',kind:'rejected'}}});
  const retiredFromStore=f.store.getAgentTask(oldId);
  (await f.continuation.onRuntimeEvent('AgentWorkFailed',{sessionId:f.sessionId,task:retiredFromStore}));
  await f.flush();
  const after=(await f.repository.runtime(plan.planId));
  assert.equal(after.operationId,'continuation:newer');
  assert.notEqual(after.state,'needs_attention');
  assert.equal(f.store.listAgentTasksForSession(f.sessionId).length,2);
});

test('independent inputs keep separate plans and late updates cannot steal the current pointer',async t=>{
  const f=await fixture(t),first=(await f.create()),second=(await f.create([{text:'Second'}],{instructionId:'instruction:second',turnId:'second'}));
  assert.equal((await f.repository.runtime(first.planId)).state,'idle');
  (await f.change(first,{action:'status',itemId:first.steps[0].stepId,status:'inProgress'}));
  assert.equal((await f.checklists.read(f.task.id)).planId,second.planId);
  assert.equal((await f.checklists.read(f.task.id,{planId:first.planId})).steps[0].status,'inProgress');
});

test("adding work to a completed checklist reopens the same plan and finalizes only the new work", async t => {
  const f = await fixture(t);
  const plan = await f.create();
  await f.change(plan,{action:"status",itemId:plan.steps[0].stepId,status:"completed"});
  await f.continuation.reconcile(plan.planId);
  assert.equal((await f.repository.runtime(plan.planId)).finalized,true);
  const current = await f.checklists.read(f.task.id);
  const {checklist:extended} = await f.checklists.mutate(f.task.id,{action:"add",planId:plan.planId,
    operationId:"extend",text:"Follow-up",expectedRevision:current.revision},
    {model:true,logicalSessionId:f.logicalId,instructionId:"follow-up",turnId:"other"});
  assert.equal(extended.planId,plan.planId);
  assert.equal(extended.completedCount,1);
  assert.equal((await f.repository.runtime(plan.planId)).finalized,false);
  await f.change(extended,{action:"status",itemId:extended.steps[1].stepId,status:"completed"});
  await f.continuation.reconcile(plan.planId);
  assert.equal((await f.repository.runtime(plan.planId)).finalized,true);
  assert.equal(f.store.listAgentTasksForSession(f.sessionId).length,0);
});

test('verification waits until every implementation step is complete and cannot inherit old assignment revision',async t=>{
  const f=await fixture(t),plan=(await f.create([{text:'Implement'},{text:'Verify',phase:'verification'}]));
  decisionService(f);
  const child=f.store.createWorkerSession({projectId:f.project.id,title:'Child',mainAgentId:f.agent.agentId,parentWorkerSessionId:f.task.id});
  (await f.change(plan,{action:'assign',itemId:plan.steps[0].stepId,workerSessionId:child.id}));
  (await f.change(plan,{action:'edit',itemId:plan.steps[0].stepId,text:'Changed implementation'}));
  let current=(await f.checklists.read(f.task.id,{planId:plan.planId}));
  assert.notEqual(current.steps[0].executionRevision,current.steps[0].assignment.executionRevision);
  await f.continuation.reconcile(plan.planId);
  assert.deepEqual((await f.repository.runtime(plan.planId)).nextStepIds,[plan.steps[0].stepId]);
  f.store.updateAgentTask((await f.repository.runtime(plan.planId)).operationId,{status:'completed'});
  (await f.change(plan,{action:'status',itemId:plan.steps[0].stepId,status:'completed'}));
  await f.continuation.reconcile(plan.planId);
  assert.deepEqual((await f.repository.runtime(plan.planId)).nextStepIds,[plan.steps[1].stepId]);
});

test('user and budget pauses are visible and only a fresh budget release resumes its original root',async t=>{
  const f=await fixture(t),plan=(await f.create());
  const budget=new VerificationBudgetService({store:f.namedStore}),runtime=await f.repository.runtime(plan.planId);
  await budget.setDefault(1);
  assert.equal(runtime.budgetSessionId,f.logicalId);
  assert.notEqual(runtime.instructionId,runtime.budgetSessionId);
  const scope={instructionId:f.logicalId,workerSessionId:f.task.id,sessionId:f.logicalId};
  await budget.reserve(scope,'fixture:spent');
  await budget.finish(f.logicalId,'fixture:spent','failed');
  await budget.notifyPaused(scope);
  await assert.rejects(f.checklists.control(f.task.id,{planId:plan.planId,action:'resume',expectedRevision:plan.revision},
    {authenticated:true}),{code:'VERIFICATION_BUDGET_EXHAUSTED'});
  await f.continuation.reconcile(plan.planId);
  assert.equal((await f.repository.runtime(plan.planId)).state,'paused_budget');
  const shown=(await f.checklists.display((await f.checklists.read(f.task.id))));assert.equal(shown.continuation.canResume,false);
  (await assert.rejects(async ()=>(await f.checklists.control(f.task.id,{planId:plan.planId,action:'resume',expectedRevision:shown.revision},{authenticated:true})),{code:'VERIFICATION_BUDGET_EXHAUSTED'}));
  const added=await budget.extend(f.task.id,f.logicalId,{requestId:'extra'});
  assert.equal(added.paused,true);
  assert.deepEqual((await f.continuation.prepareEvent('VerificationBudgetChanged',{...added,instructionId:'unrelated'})).wake,[]);
  const resumed=await budget.extend(f.task.id,f.logicalId,{requestId:'continue',resume:true});
  assert.deepEqual((await f.continuation.prepareEvent('VerificationBudgetChanged',resumed)).wake,[plan.planId]);
  await f.continuation.reconcile(plan.planId);
  assert.equal((await f.repository.runtime(plan.planId)).pauseReason,null);
  assert.ok((await f.repository.runtime(plan.planId)).operationId);
});

test('stopping verification holds the original plan even when its balance is extended',async t=>{
  const f=await fixture(t),plan=await f.create();
  const budget=new VerificationBudgetService({store:f.namedStore});
  await budget.reserve({instructionId:f.logicalId,workerSessionId:f.task.id,sessionId:f.logicalId},'before-stop');
  await budget.finish(f.logicalId,'before-stop','passed');
  await budget.stop(f.task.id,f.logicalId);
  await budget.extend(f.task.id,f.logicalId,{requestId:'add',amount:1,resume:true});
  await f.continuation.reconcile(plan.planId);
  const runtime=await f.repository.runtime(plan.planId);
  assert.equal(runtime.state,'paused_user');
  assert.equal(runtime.pauseReason,'user');
  assert.equal(f.store.listAgentTasksForSession(f.sessionId).length,0);
  await assert.rejects(f.checklists.control(f.task.id,{planId:plan.planId,action:'resume',expectedRevision:plan.revision},
    {authenticated:true}),{code:'VERIFICATION_STOPPED_BY_USER'});
});

test('old progress-only snapshots stay inactive and uncertain restart results never repeat side effects',async t=>{
  const f=await fixture(t),plan=(await f.create());
  f.store.db.run('DELETE FROM execution_checklist_runtime');
  assert.equal(await f.continuation.reconcile(plan.planId),null);
  assert.equal((await f.checklists.display(plan)).continuation,null);
  (await f.repository.saveRuntime(plan.planId,{enabled:true,state:'idle',generation:0,responsibleSessionId:f.logicalId,sourceOperationId:'failed:original'}));
  f.store.enqueueAgentTask({operationId:'failed:original',agentId:f.agent.agentId,sessionId:f.sessionId,kind:'user',priority:0,text:'Do work',source:{messageId:'original-question'}});
  f.store.upsertTimelineItemProjection(f.sessionId,{id:'original-question',turnId:'original-turn',type:'userMessage',
    text:'Do work',status:'failed',turnStatus:'failed'});
  f.store.updateAgentTask('failed:original',{status:'failed'});
  (await f.continuation.recover());await f.flush();
  assert.equal((await f.repository.runtime(plan.planId)).state,'needs_attention');
  assert.equal(f.store.listAgentTasksForSession(f.sessionId).length,1);
  const notice=f.events.find(e=>e[0]==='SessionCoordinationMilestone')[1].item;
  assert.match(notice.text,/不会自动重放/);
  assert.equal(JSON.parse(notice.rawMetadataJSON).replyToMessageId,'original-question');
  assert.equal(JSON.parse(f.store.getSessionItem(f.sessionId,notice.id).rawMetadataJSON).replyToMessageId,'original-question');
});

test('a completed coordination request keeps its failed continuation in the checklist only', async t => {
  const f = await fixture(t);
  const plan = await f.create();
  await f.continuation.reconcile(plan.planId);
  const runtime = await f.repository.runtime(plan.planId);
  f.store.updateAgentTask(runtime.operationId, {status:'failed'});
  f.store.db.run("INSERT INTO coordination_requests(request_id,main_session_id,parent_worker_session_id,message_id,status,created_at,updated_at) VALUES(?,?,?,?, 'completed',?,?)",
    ['request:original', f.logicalId, f.task.id, 'original', plan.updatedAt, plan.updatedAt]);
  f.store.db.run("UPDATE execution_checklist_plans SET body_json=json_set(body_json,'$.originRequestId',?) WHERE plan_id=?",
    ['request:original', plan.planId]);
  const id = `checklist-notice:${plan.planId}:failure:0`;
  f.store.upsertTimelineItemProjection(f.sessionId, {id, turnId:id, type:'agentMessage', text:'old failure',
    rawMetadataJSON:JSON.stringify({coordinationEvent:{kind:'failure',batchId:plan.planId}})});
  await f.continuation.recover();
  await f.flush();
  assert.equal((await f.repository.runtime(plan.planId)).state, 'needs_attention');
  assert.equal(f.store.getSessionItem(f.sessionId, id), null);
  assert.equal(f.events.some(([type, payload]) => type === 'SessionCoordinationMilestone' && payload.item?.id === id), false);
});

test('historical failure presentation retires only the superseded generation and keeps the audit row',async t=>{
  const f=await fixture(t),plan=await f.create();
  const runtime=await f.repository.runtime(plan.planId);
  await f.repository.saveRuntime(plan.planId,{...runtime,generation:1});
  const id=generation=>'checklist-notice:'+plan.planId+':failure:'+generation;
  for(const generation of [0,1])f.store.upsertTimelineItemProjection(f.sessionId,{
    id:id(generation),turnId:id(generation),type:'agentMessage',text:'failure',
    rawMetadataJSON:JSON.stringify({coordinationEvent:{kind:'failure',batchId:plan.planId}})});
  assert.equal(f.store.getSessionItem(f.sessionId,id(0)),null);
  assert.ok(f.store.getSessionItem(f.sessionId,id(1)));
  assert.ok(f.store.selectOne("SELECT 1 FROM session_items WHERE session_id=? AND id=?",[f.sessionId,id(0)]));
});

test('finished turns without progress stop with one actionable failure rather than a repeating loop',async t=>{
  const f=await fixture(t),plan=(await f.create());await f.continuation.reconcile(plan.planId);
  const op=f.store.getAgentTask((await f.repository.runtime(plan.planId)).operationId);
  f.store.updateAgentTask(op.operationId,{status:'completed',targetTurnId:'auto:turn'});
  (await f.continuation.onRuntimeEvent('SessionCoordinationCompleted',{sessionId:f.sessionId,turnId:'auto:turn'}));await f.flush();
  assert.equal((await f.repository.runtime(plan.planId)).state,'needs_attention');
  await f.continuation.reconcile(plan.planId);
  assert.equal(f.store.listAgentTasksForSession(f.sessionId).length,1);
  assert.equal(f.store.getItems(f.sessionId).filter(i=>i.id.startsWith('checklist-notice:')).length,1);
  assert.match((await f.repository.runtime(plan.planId)).reason,/未推进/);
});

test('completion is finalized once and repeated reconciliation adds no delivery messages',async t=>{
  const f=await fixture(t),plan=(await f.create());(await f.change(plan,{action:'status',itemId:plan.steps[0].stepId,status:'completed'}));
  await f.continuation.reconcile(plan.planId);await f.continuation.reconcile(plan.planId);
  assert.equal((await f.repository.runtime(plan.planId)).state,'completed');
  assert.equal(f.events.filter(e=>e[0]==='ExecutionChecklistCompleted').length,1);
  assert.equal(f.store.getItems(f.sessionId).filter(i=>i.id.startsWith('checklist-notice:')).length,1);
});

test('continuation inherits the original verification instruction identity, not a fresh quota',async t=>{
  const f=await fixture(t);
  f.store.enqueueAgentTask({operationId:'root',agentId:f.agent.agentId,sessionId:f.sessionId,kind:'user',priority:0,text:'Implement',source:{type:'desktop',messageId:'original-message'}});
  const budget=new VerificationBudgetService({store:f.namedStore});
  f.store.updateAgentTask('root',{status:'completed'});
  const plan=(await f.create(undefined,{sourceOperationId:'root'}));
  await f.continuation.reconcile(plan.planId);
  const op=f.store.selectOne('SELECT * FROM agent_operations WHERE operation_id=?',[(await f.repository.runtime(plan.planId)).operationId]);
  assert.equal((await budget.operationRoot(op)).instructionId,(await budget.operationRoot(f.store.selectOne("SELECT * FROM agent_operations WHERE operation_id='root'"))).instructionId);
  assert.equal(plan.instructionId,'root');
  assert.equal((await budget.operationRoot(op)).instructionId,f.logicalId);
});

function decisionService(f){
  // Seed a historical, fully bound delegation. Authorization and recipient
  // selection still run in the real database Worker for every command.
  if(!f.store.getLogicalSession('logical:shadow')){
    f.store.createOwnedSession({logicalSessionId:'logical:shadow',agentId:f.agent.agentId,title:'Shadow',providerId:f.store.getLogicalSession(f.logicalId).activeBinding.providerId,projectId:f.project.id,sessionKind:'worker'});
    f.store.createLogicalSessionRoute({logicalSessionId:'logical:shadow',legacySessionId:'logical:shadow',providerId:f.store.getLogicalSession(f.logicalId).activeBinding.providerId,providerThreadId:'shadow',providerSessionId:'provider:shadow',boundCwd:'/tmp',sessionName:'Shadow'});
    const now=new Date().toISOString();
    f.store.db.run(`INSERT INTO coordination_shadow_sessions(main_session_id,parent_worker_session_id,shadow_session_id,state,scope_json,created_at,updated_at) VALUES(?,?,?,'ready',?,?,?)`,[f.logicalId,f.task.id,'logical:shadow',JSON.stringify(SHADOW_SCOPE),now,now]);
  }
  const shadow=new ShadowSessionService({store:f.namedStore});
  return new CoordinationDecisionService({...f,store:f.namedStore,shadow,continuations:f.continuation});
}
const question={category:'business',question:'Which retention policy should be applied?',topicKey:'retention',options:[{id:'short',label:'Short'},{id:'long',label:'Long'}],recommendation:'Short',impact:'Storage usage',stepIds:[],allowsText:true};
test('a delegated checklist charges its original balance and pauses the actual shadow operation', async t => {
  const f=await fixture(t), plan=await f.create(), decisions=decisionService(f);
  const scope={mainId:f.logicalId,shadowId:'logical:shadow',planId:plan.planId};
  const decision=await decisions.propose(scope,{...question,stepIds:[plan.steps[0].stepId]});
  const item=f.store.getSessionItem(f.sessionId,decision.id);
  await decisions.answer(f.sessionId,decision.id,{[item.userInput.questions[0].id]:['Short']},{type:'desktop'});
  const runtime=await f.repository.runtime(plan.planId);
  assert.equal(runtime.responsibleSessionId,scope.shadowId);
  assert.equal(runtime.budgetSessionId,f.logicalId);
  const op=f.store.claimAgentTask(runtime.operationId);
  assert.equal(op.sessionId,'logical:shadow');
  const shadow=f.store.getLogicalSession(scope.shadowId);
  const context=sessionToolTestContext(f.store,{sessionId:scope.shadowId,providerBindingId:shadow.activeBinding.bindingId});
  const budget=new VerificationBudgetService({store:f.namedStore,workingDirectory:()=>'/tmp',
    run:async()=>{throw Object.assign(new Error('failed'),{code:1});}});
  await budget.setDefault(1);
  assert.equal((await budget.inspect(context)).instructionId,f.logicalId);
  const receipt=await budget.execute(context,{executionId:'shadow:run',developmentComplete:true,commands:[{file:'check',args:[]}]});
  assert.equal(receipt.budget.used,1);
  assert.equal(receipt.budget.pauseReason,'budget');
  assert.equal(receipt.budget.runs[0].executorSessionId,scope.shadowId);
  assert.equal(receipt.budget.runs[0].executorWorkerSessionId,f.task.id);
  assert.equal(await budget.read(scope.shadowId),null);
  assert.equal((await budget.stateForOperation(op.operationId)).instructionId,f.logicalId);
  const ledger=f.store.selectOne("SELECT pause_targets_json FROM verification_budgets WHERE instruction_id=?",[f.logicalId]);
  assert.deepEqual(JSON.parse(ledger.pause_targets_json),[{operationId:op.operationId,sessionId:op.sessionId}]);
  await f.continuation.reconcile(plan.planId);
  assert.equal((await f.repository.runtime(plan.planId)).state,'paused_budget');
  f.store.updateAgentTask(op.operationId,{status:'completed'});
  await budget.control(f.logicalId,{action:'extend',instructionId:f.logicalId,amount:1,resume:true},{requestId:'continue-shadow'});
  const resumed=await f.repository.runtime(plan.planId);
  assert.notEqual(resumed.operationId,op.operationId);
  assert.equal((await budget.stateForOperation(resumed.operationId)).instructionId,f.logicalId);
  assert.equal((await budget.stateForOperation(op.operationId)).instructionId,f.logicalId);
  assert.equal((await budget.read(f.logicalId)).used,1);
});

test('one genuine question is visible on paired clients and an answer queues exactly one shadow action',async t=>{
  const f=await fixture(t),plan=(await f.create()),decisions=decisionService(f),scope={mainId:f.logicalId,shadowId:'logical:shadow',planId:plan.planId};
  assert.equal((await decisions.propose(scope,{...question,category:'engineering'})),null);
  assert.equal((await decisions.propose(scope,'.')),null);
  const first=(await decisions.propose(scope,question)),again=(await decisions.propose(scope,question));
  assert.equal(first.id,again.id);assert.equal(first.revision,again.revision);
  const item=f.store.getSessionItem(f.sessionId,first.id),visible=publicUserInput(item.userInput);
  assert.ok(visible);assert.match(visible.questions[0].question,/Which retention/);assert.match(visible.questions[0].question,/Storage/);
  const answer={[visible.questions[0].id]:['Short']};
  const receipt=await decisions.answer(f.sessionId,first.id,answer,{type:'remote-client'});
  assert.ok(receipt.messageId);assert.equal((await decisions.answer(f.sessionId,first.id,answer,{type:'desktop'})).reused,true);
  assert.equal((await decisions.pending(f.logicalId)).length,0);assert.equal(f.store.listAgentTasksForSession('logical:shadow').length,1);
  assert.equal((await decisions.propose(scope,question)).status,'answered');
});

test('stale answers and untrusted senders cannot resolve or replace a changed decision',async t=>{
  const f=await fixture(t),plan=(await f.create()),decisions=decisionService(f),scope={mainId:f.logicalId,shadowId:'logical:shadow',planId:plan.planId};
  const old=(await decisions.propose(scope,question)),oldItem=f.store.getSessionItem(f.sessionId,old.id),answer={[oldItem.userInput.questions[0].id]:['Short']};
  await assert.rejects((decisions.answer(f.sessionId,old.id,answer,{type:'background'})),{code:'SHADOW_DECISION_USER_REQUIRED'});
  const admission = await decisions.prepareAnswer(f.sessionId,old.id,answer,{type:'desktop'});
  await decisions.propose(scope,{...question,existingDecisionId:old.id,question:'Choose the updated retention policy now?'});
  await assert.rejects(f.namedStore.command("coordinationDecisionAnswer",
    [f.sessionId,old.id,answer,{type:'desktop'},admission.questionRevision]),{code:'SHADOW_DECISION_CHANGED'});
  assert.equal((await decisions.pending(f.logicalId)).length,1);assert.equal(f.store.listAgentTasksForSession('logical:shadow').length,0);
});

test('one plan card replaces updates across children and carries an honest overall state',async t=>{
  const f=await fixture(t),plan=(await f.create([{text:'Backend'},{text:'Client'},{text:'Validate',phase:'verification'}]));
  for(const step of plan.steps.slice(0,2)){
    const child=f.store.createWorkerSession({projectId:f.project.id,title:step.text,mainAgentId:f.agent.agentId,parentWorkerSessionId:f.task.id});
    (await f.change(plan,{action:'assign',itemId:step.stepId,workerSessionId:child.id}));
  }
  const progress=new CoordinationProgressService({store:f.namedStore});progress.checklists=f.checklists;
  (await progress.refreshGroup(plan.planId));(await f.change(plan,{action:'status',itemId:plan.steps[0].stepId,status:'completed'}));(await progress.refreshGroup(plan.planId));
  const cards=f.store.getItems(f.sessionId).filter(i=>i.type==='coordinationProgress');assert.equal(cards.length,1);
  assert.equal(cards[0].coordinationProgress.total,2);assert.equal(cards[0].coordinationProgress.finalized,false);
  assert.ok(new Ajv({strict:false}).compile(coordinationProgressSchema)(cards[0].coordinationProgress));
  assert.equal((await progress.latest(f.task.id)).groupId,plan.planId);
});

test('a cancellation belongs only to the plan anchored to that turn',async t=>{
  const f=await fixture(t),one=await f.create();
  const two=await f.create([{text:'Independent'}],{turnId:'second',instructionId:'instruction:second'});
  const prepared=await f.continuation.prepareEvent('turn.settled',{session:{id:f.sessionId},
    event:{type:'turn.cancelled',turnId:'initial',payload:{reason:'user'}}});
  assert.deepEqual(prepared.updates.map(entry=>entry.planId),[one.planId]);
  assert.ok(await f.continuation.applyEvent(prepared));
  assert.equal((await f.repository.runtime(one.planId)).pauseReason,'user');
  assert.notEqual((await f.repository.runtime(two.planId)).pauseReason,'user');
});

test('a missing operation releases a stale wait without completing the item or clearing a real blocker',async t=>{
  const f=await fixture(t),plan=await f.create();
  const stepId=plan.steps[0].stepId,wait={stepId,kind:'operation',resourceId:'operation:missing'};
  await f.change(plan,{action:'status',itemId:stepId,status:'blocked',reason:'Waiting for approval'});
  await f.repository.wait(plan.planId,wait);
  assert.equal(await f.continuation.resolveWait(wait),false);
  await f.continuation.reconcile(plan.planId);
  assert.deepEqual(await f.repository.waits(plan.planId),[]);
  assert.equal((await f.checklists.read(f.task.id,{planId:plan.planId})).steps[0].status,'blocked');
});

async function claimRetainedDelivery(f,child) {
  const operation=new ChildTaskDeliveryRepository(f.store).createFromApproval({operationId:'approval:'+child.id},
    {version:2,workerSessionId:child.id,parentWorkerSessionId:f.task.id,projectId:f.project.id,title:child.title,
      workerSessionRevision:child.revision,sessionIds:[],git:null,artifacts:[]},
    {type:'parent_session',id:f.logicalId},'deliver_only');
  return f.namedStore.command('childDeliveryClaimOperation',[operation]);
}
const finishDelivery=(f,claim)=>f.namedStore.command('childDeliveryAdvance',[claim,{state:'completed',phase:'completed'}]);

test('retained delivery corrects the first parent and child delta and wakes only its current batch and plan once',async t=>{
  const f=await fixture(t);
  decisionService(f);
  const child=f.store.createWorkerSession({projectId:f.project.id,title:'Reused',mainAgentId:f.agent.agentId,parentWorkerSessionId:f.task.id});
  const records=f.store.records.coordinationProgress;
  for(const [id,time] of [['previous','2025-01-01'],['current','2025-01-02']]) {
    records.createBatch('batch:'+id,f.task.id,f.logicalId,'turn:'+id,time);
    f.store.db.run(`INSERT INTO session_coordination_dispatches(dispatch_id,source_session_id,parent_worker_session_id,source_role_id,
      idempotency_key,request_json,runtime_json,mode_at_admission,status,target_worker_session_id,progress_batch_id,created_at,updated_at)
      VALUES(?,?,?,?,?,'{"action":"send"}','{}',1,'completed',?,?,?,?)`,
      [id,f.logicalId,f.task.id,f.agent.agentId,id,child.id,'batch:'+id,time,time]);
    records.insertAssignment('batch:'+id,id,id,child.id,time);
  }
  const prior=await f.create([{text:'Earlier request'}],{turnId:'earlier',instructionId:'instruction:earlier'});
  await f.change(prior,{action:'assign',itemId:prior.steps[0].stepId,dispatchId:'previous'});
  const plan=await f.create([{text:'Layout'},{text:'Logo'},{text:'Review',phase:'verification'}]);
  await f.change(plan,{action:'assign',itemIds:plan.steps.slice(0,2).map(s=>s.stepId),dispatchId:'current'});
  const claim=await claimRetainedDelivery(f,child);
  const progress=new CoordinationProgressService({store:f.namedStore});
  const snapshot=await progress.refresh('batch:current');
  assert.equal(Object.hasOwn(snapshot.items[0],'deliveryOperationId'),false);
  await f.flush();
  const cached=()=>JSON.parse(f.store.selectOne("SELECT state_json FROM coordination_progress_assignments WHERE dispatch_id='current'").state_json);
  assert.equal(cached().deliveryOperationId,claim.operationId);
  assert.equal(f.store.hierarchySummaries([f.task.id]).get(f.task.id).runningChildCount,1);
  const before=f.store.stateRevision();
  await finishDelivery(f,claim);
  const delta=await f.namedStore.readClientControlPlaneChanges(before,{});
  const hierarchy=id=>delta.upserts.workerSessions.find(task=>task.id===id).hierarchy;
  assert.equal(hierarchy(f.task.id).runningChildCount,0);
  assert.equal(hierarchy(child.id).activity.state,'delivered');
  assert.equal(cached().state,'running');
  const after=f.store.stateRevision();
  await finishDelivery(f,claim);
  assert.equal(f.store.stateRevision(),after);
  const pending=kind=>f.namedStore.readPendingCoordinationEffects({kinds:[kind]});
  assert.deepEqual((await pending('progress.refresh')).map(e=>e.input.batchId),['batch:current']);
  assert.deepEqual((await pending('checklist.reconcile')).map(e=>e.input.planId),[plan.planId]);
  await drainCoordinationTestEffects(f.namedStore,{'progress.refresh':input=>progress.refresh(input.batchId)});
  await f.flush();
  assert.equal(cached().state,'delivered');
  assert.equal((await f.checklists.read(f.task.id,{planId:prior.planId})).completedCount,0);
  const stored=await f.checklists.read(f.task.id,{planId:plan.planId});
  assert.deepEqual(stored.steps.map(s=>s.status),['completed','completed','pending']);
  for(const step of stored.steps.slice(0,2))assert.deepEqual(step.completionEvidence,{deliveryOperationId:claim.operationId,dispatchId:'current'});
  const tasks=f.store.listAgentTasksForSession('logical:shadow');
  assert.equal(tasks.length,1);
  assert.deepEqual(tasks[0].source.checklistContinuation.stepIds,[plan.steps[2].stepId]);
});

for(const status of ['completed','failed'])test(`retained delivery after a ${status} turn only releases a no-progress stop`,async t=>{
  const f=await fixture(t);
  decisionService(f);
  const child=f.store.createWorkerSession({projectId:f.project.id,title:'Assigned',mainAgentId:f.agent.agentId,parentWorkerSessionId:f.task.id});
  const plan=await f.create([{text:'Implement'},{text:'Verify',phase:'verification'}]);
  await f.change(plan,{action:'assign',itemId:plan.steps[0].stepId,workerSessionId:child.id});
  await f.flush();
  const op=f.store.getAgentTask((await f.repository.runtime(plan.planId)).operationId);
  f.store.updateAgentTask(op.operationId,{status,targetTurnId:'auto:turn'});
  await f.continuation.onRuntimeEvent('SessionCoordinationCompleted',{sessionId:op.sessionId,turnId:'auto:turn'});
  await f.flush();
  const stopped=await f.repository.runtime(plan.planId);
  assert.equal(stopped.state,'needs_attention');
  assert.match(stopped.reason,status==='failed'?/执行失败/:/未推进/);
  const other=f.store.createWorkerSession({projectId:f.project.id,title:'Unrelated',mainAgentId:f.agent.agentId,parentWorkerSessionId:f.task.id});
  await finishDelivery(f,await claimRetainedDelivery(f,other));
  assert.deepEqual(await f.namedStore.readPendingCoordinationEffects({kinds:['checklist.reconcile']}),[]);
  await finishDelivery(f,await claimRetainedDelivery(f,child));
  await f.flush();
  const next=f.store.getAgentTask((await f.repository.runtime(plan.planId)).operationId);
  if(status==='failed'){
    assert.equal(next.operationId,op.operationId);
    assert.equal((await f.repository.runtime(plan.planId)).reason,stopped.reason);
    assert.equal((await f.checklists.read(f.task.id,{planId:plan.planId})).completedCount,0);
    return;
  }
  assert.notEqual(next.operationId,op.operationId);
  assert.deepEqual(next.source.checklistContinuation.stepIds,[plan.steps[1].stepId]);
});

test('a manual child refreshes its cached card while the parent checklist remains paused',async t=>{
  const f=await fixture(t);
  decisionService(f);
  const child=f.store.createWorkerSession({projectId:f.project.id,title:'Paused',mainAgentId:f.agent.agentId,parentWorkerSessionId:f.task.id});
  const plan=await f.create();
  const assigned=await f.change(plan,{action:'assign',itemId:plan.steps[0].stepId,workerSessionId:child.id});
  await f.checklists.control(f.task.id,{planId:plan.planId,action:'pause',expectedRevision:assigned.revision},{authenticated:true});
  await f.flush();
  const records=f.store.records.coordinationProgress;
  records.createBatch('manual',f.task.id,f.logicalId,'manual:turn',child.created_at);
  records.attachWorkerSession('manual',child.id,child.id,child.created_at);
  const claim=await claimRetainedDelivery(f,child);
  const progress=new CoordinationProgressService({store:f.namedStore});
  await progress.refresh('manual');
  await finishDelivery(f,claim);
  assert.deepEqual((await f.namedStore.readPendingCoordinationEffects({kinds:['progress.refresh']})).map(e=>e.input.batchId),['manual']);
  assert.deepEqual(await f.namedStore.readPendingCoordinationEffects({kinds:['checklist.reconcile']}),[]);
  assert.equal((await f.repository.runtime(plan.planId)).state,'paused_user');
  assert.equal((await f.checklists.read(f.task.id,{planId:plan.planId})).completedCount,0);
  assert.equal(f.store.listAgentTasksForSession('logical:shadow').length,0);
});

test('a delivery receipt survives reclamation but cannot certify verification or a later delivery phase',async t=>{
  const f=await fixture(t),plan=await f.create([{text:'Implement'},{text:'Verify',phase:'verification'},{text:'Deliver',phase:'delivery'}]);
  const child=f.store.createWorkerSession({projectId:f.project.id,title:'Delivered_child',mainAgentId:f.agent.agentId,parentWorkerSessionId:f.task.id});
  await f.change(plan,{action:'assign',itemIds:plan.steps.map(step=>step.stepId),workerSessionId:child.id});
  const now=new Date(Date.now()+1000).toISOString();
  f.store.db.run(`INSERT INTO child_session_delivery_operations(operation_id,child_worker_session_id,parent_worker_session_id,project_id,approval_operation_id,snapshot_json,actor_json,state,created_at,updated_at)
    VALUES(?,?,?,?,?,'{}','{}','completed',?,?)`,['delivered',child.id,f.task.id,f.project.id,'approval:delivery',now,now]);
  (await f.continuation.recordDeliveredChild(child.id));
  f.store.db.run('DELETE FROM child_session_delivery_operations WHERE child_worker_session_id=?',[child.id]);
  const stored=(await f.checklists.read(f.task.id,{planId:plan.planId}));
  assert.equal(stored.steps[0].status,'completed');assert.equal(stored.steps[0].completionEvidence.deliveryOperationId,'delivered');
  assert.deepEqual(stored.steps.slice(1).map(step=>step.status),['pending','pending']);
});

test('pause and resume requests retain retry identity and cannot consume a changed question as an unrelated answer',async t=>{
  const f=await fixture(t),plan=(await f.create()),input={action:'pause',planId:plan.planId,expectedRevision:plan.revision,operationId:'control:pause'};
  const first=(await f.checklists.control(f.task.id,input,{authenticated:true})),second=(await f.checklists.control(f.task.id,input,{authenticated:true}));
  assert.equal(first.receipt.revision,second.receipt.revision);assert.equal((await f.repository.runtime(plan.planId)).generation,1);
  (await assert.rejects(async ()=>(await f.checklists.control(f.task.id,{...input,action:'resume'},{authenticated:true})),{code:'CHECKLIST_OPERATION_CONFLICT'}));
});

test('answering a dependency is the continuation itself, not a second queued planner turn',async t=>{
  const f=await fixture(t),plan=(await f.create()),decisions=decisionService(f);
  const decision=(await decisions.propose({mainId:f.logicalId,shadowId:'logical:shadow',planId:plan.planId},{...question,stepIds:[plan.steps[0].stepId]}));
  (await f.repository.wait(plan.planId,{stepId:plan.steps[0].stepId,kind:'decision',resourceId:decision.id}));
  await f.continuation.reconcile(plan.planId);assert.equal((await f.repository.runtime(plan.planId)).state,'waiting_user');
  const item=f.store.getSessionItem(f.sessionId,decision.id);
  await decisions.answer(f.sessionId,decision.id,{[item.userInput.questions[0].id]:['Short']},{type:'desktop'});await f.flush();
  assert.equal(f.store.listAgentTasksForSession('logical:shadow').length,1);
  assert.ok((await f.repository.runtime(plan.planId)).operationId);
  assert.equal((await f.repository.waits(plan.planId)).length,0);
  assert.equal((await f.repository.runtime(plan.planId)).state,'running');
});

test('a budget resume binds to the existing plan without creating a second automatic operation',async t=>{
  const f=await fixture(t),plan=await f.create(undefined,{sourceOperationId:'interrupted:original'});
  const independent=await f.create([{text:'Other instruction'}],{sourceOperationId:'other',turnId:'other',instructionId:'other'});
  const runtime=(await f.repository.runtime(plan.planId));(await f.repository.saveRuntime(plan.planId,{...runtime,state:'paused_budget',pauseReason:'budget'}));
  const queued=(await f.mailbox.enqueueExternalOperation({operationId:'budget:resume',agentId:f.agent.agentId,sessionId:f.sessionId,kind:'user',priority:10,text:'Continue original work',source:{verificationContinuation:{instructionId:f.logicalId,sourceOperationId:'interrupted:original'}}},{sourceType:'system',authorization:{sourceId:'budget:resume',ownerLogicalSessionId:f.logicalId}}));
  await f.continuation.bindInstructionResume(f.logicalId,queued.task);
  assert.equal((await f.repository.runtime(independent.planId)).operationId,null);
  await f.continuation.reconcile(plan.planId);
  assert.equal((await f.repository.runtime(plan.planId)).operationId,'budget:resume');
  assert.equal(f.store.listAgentTasksForSession(f.sessionId).length,1);
  assert.equal(f.store.getAgentTask('budget:resume').source.executionPlanId,plan.planId);
  assert.equal(f.store.getAgentTask('budget:resume').source.checklistContinuation.instructionId,runtime.instructionId);
});

test('legacy question duplicates become one visible decision while placeholders stay historical',async t=>{
  const f=await fixture(t),decisions=decisionService(f);
  f.store.db.run('UPDATE coordination_shadow_sessions SET requirement_revision=1 WHERE main_session_id=?',[f.logicalId]);
  for(const [id,question] of [['legacy:a','Choose a retention policy?'],['legacy:b','Choose a retention policy?'],['legacy:placeholder','/not-used']]){
    f.store.db.run(`INSERT INTO coordination_shadow_reports VALUES(?,?,? ,?,1,?,?,?)`,[id,f.logicalId,'old:shadow',id,'Progress update',JSON.stringify({question}),'2026-11-01']);
    f.store.upsertTimelineItemProjection(f.sessionId,{id,turnId:id,type:'agentMessage',text:'Progress update',status:'completed',turnStatus:'completed',rawMetadataJSON:JSON.stringify({coordinationEvent:{kind:'decision'},decision:{question}})});
  }
  await decisions.recoverLegacy();await decisions.recoverLegacy();
  assert.equal((await decisions.pending(f.logicalId)).length,1);
  assert.equal(JSON.parse(f.store.getSessionItem(f.sessionId,'legacy:placeholder').rawMetadataJSON).coordinationEvent.kind,'summary');
  const rows=f.store.selectAll("SELECT decision_json FROM coordination_shadow_reports WHERE report_id IN ('legacy:a','legacy:b')");
  assert.equal(JSON.parse(rows[0].decision_json).legacyMigration,JSON.parse(rows[1].decision_json).legacyMigration);
});

test('null scaffolding and punctuation never become actionable user questions',async t=>{
 const f=await fixture(t),d=decisionService(f),scope={mainId:f.logicalId,shadowId:'logical:shadow'};
 for(const question of [':null','： null','**null**','null.','{"question":null}','undefined','/not-used','---','???'])assert.equal((await d.propose(scope,{question})),null,question);
 assert.equal((await d.pending(f.logicalId)).length,0);assert.equal(f.store.getItems(f.sessionId).length,0);
});

test('configuration questions reuse their subject and parameter identity despite wording and order',async t=>{
 const f=await fixture(t),d=decisionService(f),scope={mainId:f.logicalId,shadowId:'logical:shadow'};
 const variants=[
 '自动快照仍需批准 commits、deltaBytes、maxAgeMs、maxCipherBytes、retryMs 的值，或提供已授权配置位置；批准前保持未配置。',
 '自动快照仍缺 commits、deltaBytes、maxAgeMs、maxCipherBytes、retryMs 的批准值或已授权配置位置，批准前保持未配置；未经批准的完整校验回退不启用。',
 '自动快照的 retryMs、commits、maxAgeMs、deltaBytes、maxCipherBytes 仍需批准值或已授权配置位置；批准前保持未配置。'];
 const first=(await d.propose(scope,{question:variants[0]}));
 for(const q of variants.slice(1))assert.equal((await d.propose(scope,{question:q})).id,first.id);
 assert.equal((await d.pending(f.logicalId)).length,1);assert.equal(f.store.getItems(f.sessionId).filter(i=>i.type==='userInput').length,1);
 const item=f.store.getSessionItem(f.sessionId,first.id);await d.answer(f.sessionId,first.id,{[item.userInput.questions[0].id]:['Use existing authorized configuration']},{type:'desktop'});
 assert.equal((await d.propose(scope,{question:variants[0]})).status,'answered');assert.equal(f.store.listAgentTasksForSession('logical:shadow').length,1);
 for(const q of ['日志快照仍需批准 commits、deltaBytes、maxAgeMs、maxCipherBytes、retryMs 的值。','删除自动快照 commits、deltaBytes、maxAgeMs、maxCipherBytes、retryMs 的配置？','自动快照仍需批准 commits、deltaBytes 的值。','自动快照仍需批准 commits、deltaBytes、maxAgeMs、maxCipherBytes、retryMs 的值，最长等待 300 秒。'])assert.notEqual((await d.propose(scope,{question:q})).id,first.id);
});

test('repair removes invalid and duplicate existing cards, rewires waits, and rejects old card answers',async t=>{
 const f=await fixture(t),plan=(await f.create()),d=decisionService(f);
 const questions=['自动快照仍需批准 commits、deltaBytes 的值。','自动快照的 commits、deltaBytes 仍缺批准值。',':null'];
 for(let i=0;i<questions.length;i++){
  const id=`old:${i}`,topicKey=JSON.stringify([plan.planId,questions[i]]),value={id,mainId:f.logicalId,shadowId:'logical:shadow',planId:plan.planId,status:'pending',revision:1,questionRevision:1,question:questions[i],topicKey,options:[],allowsText:true,stepIds:[plan.steps[0].stepId],createdAt:`2026-11-01T00:00:0${i}Z`};
  f.store.db.run('INSERT INTO coordination_decisions VALUES(?,?,?,?,?,?,?,?,?)',[id,f.logicalId,plan.planId,topicKey,'pending',1,JSON.stringify(value),value.createdAt,value.createdAt]);(await d.publish(value));
 }
 (await f.repository.wait(plan.planId,{stepId:plan.steps[0].stepId,kind:'decision',resourceId:'old:1'}));
 (await d.repairExisting());(await d.repairExisting());
 assert.equal((await d.pending(f.logicalId)).length,1);assert.equal(f.store.getItems(f.sessionId).filter(i=>i.type==='userInput').length,1);
 assert.equal((await f.repository.waits(plan.planId))[0].resourceId,'old:0');
 await assert.rejects((d.answer(f.sessionId,'old:1',{}, {type:'desktop'})),{code:'USER_INPUT_NOT_PENDING'});
 assert.equal(f.store.listAgentTasksForSession('logical:shadow').length,0);
});

test('answer choices and plan scope prevent unrelated decisions from merging',async t=>{
 const f=await fixture(t),firstPlan=(await f.create()),d=decisionService(f),scope={mainId:f.logicalId,shadowId:'logical:shadow',planId:firstPlan.planId};
 const first=(await d.propose(scope,question));
 const changed=(await d.propose(scope,{...question,options:[{id:'other',label:'Different policy'}]}));assert.notEqual(changed.id,first.id);
 const secondPlan=(await f.create([{text:'Second request'}],{instructionId:'second',turnId:'second'}));
 const second=(await d.propose({...scope,planId:secondPlan.planId},{...question,existingDecisionId:first.id}));assert.notEqual(second.id,first.id);
 (await d.repairExisting());assert.equal((await d.pending(f.logicalId)).length,3);
});

test('startup restores only the confirmed crossed assignment to its previous recorded blocker',async t=>{
  const f=await fixture(t),plan=await f.create();
  const step=plan.steps[0];
  const reason="五文件已提交，需单独核对第六个文件";
  await f.change(plan,{action:"status",itemId:step.stepId,status:"blocked",reason,operationId:"child-git-final-1"});
  const row=await f.checklists.read(f.task.id,{planId:plan.planId});
  const dispatchId="dispatch:0d9648ae-4bc0-43a2-a0dd-22e431655034";
  f.store.db.run(`INSERT INTO session_coordination_dispatches(dispatch_id,source_session_id,parent_worker_session_id,source_role_id,idempotency_key,
    request_json,runtime_json,mode_at_admission,status,created_at,updated_at) VALUES(?,?,?,?,?,'{}','{}',1,'completed','now','now')`,
    [dispatchId,f.logicalId,f.task.id,f.agent.agentId,"apple"]);
  Object.assign(row.steps[0],{status:"completed",assignment:{dispatchId},completionEvidence:{deliveryOperationId:"child-delivery:f48eaeab-a237-4ce6-9519-7bb258deac1f"}});
  f.store.db.run("UPDATE execution_checklist_plans SET body_json=? WHERE plan_id=?",[JSON.stringify(row),row.planId]);
  await f.continuation.recover();
  const restored=await f.checklists.read(f.task.id,{planId:plan.planId});
  assert.equal(restored.steps[0].reason,reason);
  assert.equal(restored.steps[0].status,"blocked");
  assert.equal(restored.steps[0].assignment,undefined);
  assert.equal(restored.steps[0].completionEvidence,undefined);
  assert.equal(restored.completedCount,0);
});

test("a fixed instruction cannot be expanded or silently reordered by a model",async t=>{
  const f=await fixture(t);
  const context={model:true,logicalSessionId:f.logicalId,turnId:"original",bindingId:f.route.activeBinding.bindingId,instructionId:"fixed"};
  const {checklist:plan}=await f.checklists.mutate(f.task.id,{action:"create",fixed:true,
    operationId:"start-fixed",expectedRevision:0,steps:[{text:"one"},{text:"two"}]},context);
  assert.equal((await f.repository.runtime(plan.planId)).fixed,true);
  await assert.rejects(f.change(plan,{action:"add",text:"extra"}),{code:"CHECKLIST_FIXED_SCOPE"});
  await assert.rejects(f.change(plan,{action:"move",itemId:plan.steps[0].stepId,position:1}),{code:"CHECKLIST_FIXED_SCOPE"});
  await assert.rejects(f.change(plan,{action:"status",itemId:plan.steps[1].stepId,status:"completed"}),
    {code:"CHECKLIST_PREREQUISITES_PENDING"});
  await f.change(plan,{action:"status",itemId:plan.steps[0].stepId,status:"completed"});
  await f.flush();
  assert.deepEqual((await f.repository.runtime(plan.planId)).nextStepIds,[plan.steps[1].stepId]);
});

test("a technical failure never invents a pending decision or clears the user's pause",async t=>{
  const f=await fixture(t), plan=await f.create(), itemId=plan.steps[0].stepId;
  await f.repository.wait(plan.planId,{kind:"operation",resourceId:"retired",stepId:itemId,workerSessionId:f.task.id});
  await f.flush();
  const stopped=await f.repository.runtime(plan.planId);
  assert.equal(stopped.state,"needs_attention");
  assert.match(stopped.reason,/retired/);
  assert.equal(f.store.listAgentTasksForSession(f.sessionId).length,0);
  const current=await f.checklists.read(f.task.id,{planId:plan.planId});
  await f.checklists.control(f.task.id,{planId:plan.planId,action:"pause",expectedRevision:current.revision},{authenticated:true});
  await f.change(plan,{action:"status",itemId,status:"pending"});
  await f.flush();
  assert.equal((await f.repository.runtime(plan.planId)).state,"paused_user");
  assert.equal(f.store.listAgentTasksForSession(f.sessionId).length,0);
});

function hostGoal(f,args,commandId="goal:start",overrides={}) {
  return f.checklists.goalCommand({workerSessionId:f.task.id,sessionId:f.sessionId,
    bindingId:f.route.activeBinding.bindingId,commandId,sourceType:"desktop",args,...overrides});
}

test("goals preserve user ownership, one driver and the exact objective across pause, recovery and other cards",async t=>{
  const f=await fixture(t);
  await assert.rejects(hostGoal(f,"deliver","no",{sourceType:"mailbox_event"}),{code:"GOAL_SESSION_CHANGED"});
  const first=await hostGoal(f,"deliver");
  assert.deepEqual(await hostGoal(f,"deliver"),first);
  await assert.rejects(hostGoal(f,"replace"),{code:"CHECKLIST_OPERATION_CONFLICT"});
  await hostGoal(f,"pause","goal:pause");
  await f.continuation.recover();
  await f.flush();
  assert.equal((await f.repository.runtime(first.planId)).state,"paused_user");
  assert.equal(f.store.listAgentTasksForSession(f.sessionId).length,0);
  const other=await f.create();
  await hostGoal(f,"resume","goal:resume");
  await f.continuation.reconcile(first.planId);
  await f.continuation.reconcile(first.planId);
  const runtime=await f.repository.runtime(first.planId);
  const work=f.store.getAgentTask(runtime.operationId);
  assert.match(work.text,/deliver/);
  assert.equal(work.source.checklistContinuation.executeStep,runtime.goal.acceptanceStepId);
  assert.equal(work.source.checklistContinuation.instructionId,"goal:start");
  assert.equal((await f.repository.runtime(other.planId)).goal,undefined);
  assert.equal(f.store.listAgentTasksForSession(f.sessionId).filter(op=>op.source.checklistContinuation?.planId===first.planId).length,1);
  await hostGoal(f,"pause","goal:hold");
  await assert.rejects(hostGoal(f,"resume","goal:resume-busy"),{code:"GOAL_EXECUTION_IN_FLIGHT"});
  await assert.rejects(hostGoal(f,"resume","goal:stale",{bindingId:"old"}),{code:"GOAL_SESSION_CHANGED"});
  await hostGoal(f,"clear","goal:clear");
  assert.equal((await f.repository.runtime(first.planId)).state,"cancelled");
});

test("a Goal accepts only the final item with evidence after its own remaining work",async t=>{
  const f=await fixture(t),{planId}=await hostGoal(f,"解释合并受阻的原因");
  const plan=await f.checklists.read(f.task.id,{planId}), itemId=plan.steps[0].stepId;
  await assert.rejects(f.change(plan,{action:"edit",itemId,text:"replace"}),{code:"GOAL_OBJECTIVE_FIXED"});
  const complete={action:"status",itemId,status:"completed"};
  await assert.rejects(f.change(plan,complete),{code:"GOAL_EVIDENCE_REQUIRED"});
  const extended=await f.change(plan,{action:"add",text:"核对原始回执"});
  await assert.rejects(f.change(plan,{...complete,reason:"已完成"}),{code:"CHECKLIST_PREREQUISITES_PENDING"});
  await f.change(plan,{...complete,itemId:extended.steps.at(-1).stepId});
  const final=await f.change(plan,{...complete,reason:"已逐项解释原作业和修复派发的相互等待，附原作业回执。"});
  assert.equal(final.steps[0].completionEvidence.instructionId,plan.instructionId);
  await f.flush();
  assert.equal((await f.repository.runtime(planId)).state,"completed");
  assert.equal(f.store.listAgentTasksForSession(f.sessionId).length,0);
});

test("verification requires the actual run, summary and current implementation",async t=>{
  const f=await fixture(t);
  const plan=await f.create([{text:"write"},{text:"verify",phase:"verification"}]);
  const finish={action:"status",itemId:plan.steps[1].stepId,status:"completed"};
  await f.change(plan,{...finish,itemId:plan.steps[0].stepId});
  await f.continuation.reconcile(plan.planId);
  const op=f.store.claimAgentTask((await f.repository.runtime(plan.planId)).operationId);
  assert.equal(op.source.checklistContinuation.executeStep,finish.itemId);
  await assert.rejects(f.change(plan,{...finish,reason:"only text"}),{code:"CHECKLIST_VERIFICATION_REQUIRED"});
  const context=sessionToolTestContext(f.store,{sessionId:f.logicalId,providerBindingId:f.route.activeBinding.bindingId});
  const budget=new VerificationBudgetService({store:f.namedStore,workingDirectory:()=>"/tmp",run:async()=>({stdout:"ok",stderr:""})});
  const request={planId:plan.planId,executionId:"verify:batch",developmentComplete:true,commands:[{file:"check",args:[]}]};
  const receipt=await budget.execute(context,request);
  assert.equal(receipt.results[0].ok,true);
  const { verification } = await f.repository.runtime(plan.planId);
  const charge = (changes = {}, worker = f.task.id) =>
    f.store.records.executionChecklistPlans.verificationCharge(worker, { ...verification, ...changes });
  assert.equal(charge().status, "passed");
  assert.ok(charge().createdAt);
  for (const key of ["budgetSessionId", "executionId", "operationId", "logicalSessionId"]) {
    assert.ok(!charge({ [key]: "another" }), key);
  }
  assert.ok(!charge({}, "another"));
  await assert.rejects(f.change(plan,finish),{code:"CHECKLIST_EVIDENCE_REQUIRED"});
  const final=await f.change(plan,{...finish,reason:"check passed"});
  assert.equal(final.steps[1].completionEvidence.executionId,request.executionId);
  const updated=await f.change(plan,{action:"status",itemId:plan.steps[0].stepId,status:"pending"});
  assert.equal(updated.steps[1].status,"pending");
  assert.equal(updated.steps[1].completionEvidence,undefined);
  await f.change(plan,{...finish,itemId:plan.steps[0].stepId});
  await assert.rejects(f.change(plan,{...finish,reason:"old run"}),{code:"CHECKLIST_VERIFICATION_REQUIRED"});
});

test("answer, verification and automation wake-up keep the same plan even when another plan is current", async t => {
  const f = await fixture(t);
  const plan = await f.create([{text:"Implement"},{text:"Verify",phase:"verification"}]);
  const context = sessionToolTestContext(f.store, {sessionId:f.logicalId,providerBindingId:f.route.activeBinding.bindingId});
  const tool = args => callExecutionChecklistTool(f.checklists, {context,arguments:args});
  const start = (operationId, source) => {
    f.store.enqueueAgentTask({operationId,agentId:f.agent.agentId,sessionId:f.sessionId,kind:"user",priority:10,
      text:"Continue",source});
    assert.ok(f.store.claimAgentTask(operationId));
  };
  start("answer",{type:"desktop",userInputTurnId:"initial",userInputItemId:"question"});
  const {checklist} = await tool({action:"get"});
  assert.equal(checklist.planId,plan.planId);
  let launches = 0;
  const budget = new VerificationBudgetService({store:f.namedStore,workingDirectory:()=>"/tmp",
    run:async()=>{ launches++; return {stdout:"ok",stderr:""}; }});
  const run = (executionId, planId) => callVerificationBudgetTool(budget,{context,arguments:{
    action:"run",executionId,planId,developmentComplete:true,commands:[{file:"check",args:[]}]}});
  await assert.rejects(run("absent","plan:foreign"),{code:"CHECKLIST_NOT_FOUND"});
  await assert.rejects(run("early",plan.planId),{code:"CHECKLIST_PREREQUISITES_PENDING"});
  assert.equal((await budget.inspect(context)).currentState.used,0);
  const changed = (await tool({action:"status",planId:checklist.planId,itemId:checklist.steps[0].stepId,
    status:"completed",operationId:"answer:done",expectedRevision:checklist.revision})).checklist;
  const other = await f.create([{text:"Other verification",phase:"verification"}],{turnId:"answer",sourceOperationId:"answer"});
  await f.checklists.control(f.task.id,{action:"pause",planId:other.planId,expectedRevision:other.revision},{authenticated:true});
  await assert.rejects(run("paused",other.planId),{code:"CHECKLIST_CONTINUATION_RETIRED"});
  const paused = (await tool({action:"get",planId:other.planId})).checklist;
  assert.equal(paused.continuation.state,"paused_user");
  await run("standalone");
  assert.equal((await f.repository.runtime(other.planId)).verification,undefined);
  const result = await run("verify:answer",plan.planId);
  assert.equal(result.results[0].ok,true);
  assert.equal((await f.repository.runtime(plan.planId)).verification.operationId,"answer");
  assert.equal((await run("verify:answer",other.planId)).launch,false);
  assert.equal((await f.repository.runtime(other.planId)).verification,undefined);
  f.store.updateAgentTask("answer",{status:"completed"});
  start("wakeup",{type:"scheduled_session_task",triggerKind:"process"});
  const finish = {action:"status",status:"completed",reason:"check passed",operationId:"wake:finish"};
  await assert.rejects(tool({...finish,planId:other.planId,itemId:other.steps[0].stepId,expectedRevision:paused.revision}),
    {code:"CHECKLIST_VERIFICATION_REQUIRED"});
  const command = {...finish,planId:plan.planId,itemId:plan.steps[1].stepId,expectedRevision:changed.revision};
  const completed = await tool(command);
  assert.equal(completed.checklist.completedCount,2);
  assert.equal(completed.checklist.steps[1].completionEvidence.executionId,"verify:answer");
  assert.deepEqual((await tool(command)).receipt,completed.receipt);
  assert.equal((await tool({action:"get"})).checklist.planId,other.planId);
  assert.equal((await f.checklists.read(f.task.id,{planId:other.planId})).completedCount,0);
  assert.equal(launches,2);
  await f.continuation.reconcile(plan.planId);
  assert.equal((await f.repository.runtime(plan.planId)).state,"completed");
  assert.equal(f.store.listAgentTasksForSession(f.sessionId).length,2);
});

test("a verification without a live operation still requires the exact receipt for this Session and plan", async t => {
  const f = await fixture(t);
  const plan = await f.create([{text:"Check",phase:"verification"}]);
  const context = sessionToolTestContext(f.store,{sessionId:f.logicalId,providerBindingId:f.route.activeBinding.bindingId});
  const budget = new VerificationBudgetService({store:f.namedStore,workingDirectory:()=>"/tmp",
    run:async()=>({stdout:"ok",stderr:""})});
  const request = {planId:plan.planId,executionId:"verify:idle",developmentComplete:true,commands:[{file:"check",args:[]}]};
  await budget.execute(context,request);
  const {verification} = await f.repository.runtime(plan.planId);
  assert.equal(verification.operationId,null);
  const completed = await f.change(plan,{action:"status",itemId:plan.steps[0].stepId,status:"completed",reason:"check passed"});
  assert.equal(completed.steps[0].completionEvidence.executionId,request.executionId);
  await assert.rejects(budget.execute(context,{...request,executionId:"verify:done"}),{code:"CHECKLIST_VERIFICATION_STEP_REQUIRED"});
  assert.equal((await budget.inspect(context)).currentState.used,1);
});

test("budget resume follows the plan that was verified by a follow-up, leaving its independent plan untouched", async t => {
  const f = await fixture(t);
  const plan = await f.create([{text:"Verify",phase:"verification"}]);
  f.store.enqueueAgentTask({operationId:"follow-up",agentId:f.agent.agentId,sessionId:f.sessionId,kind:"user",priority:10,
    text:"Verify the first plan",source:{type:"remote-client"}});
  f.store.claimAgentTask("follow-up");
  const other = await f.create([{text:"Other"}],{sourceOperationId:"follow-up",turnId:"follow-up"});
  const context = sessionToolTestContext(f.store,{sessionId:f.logicalId,providerBindingId:f.route.activeBinding.bindingId});
  const budget = new VerificationBudgetService({store:f.namedStore,workingDirectory:()=>"/tmp",
    run:async()=>{throw Object.assign(new Error("failed"),{code:1});}});
  await budget.setDefault(1);
  const request = {planId:plan.planId,executionId:"verify:failed",developmentComplete:true,commands:[{file:"check",args:[]}]};
  assert.equal((await budget.execute(context,request)).budget.pauseReason,"budget");
  await assert.rejects(f.change(plan,{action:"status",itemId:plan.steps[0].stepId,status:"completed",reason:"failed"}),
    {code:"CHECKLIST_VERIFICATION_REQUIRED"});
  await f.continuation.reconcile(plan.planId);
  f.store.updateAgentTask("follow-up",{status:"completed"});
  await budget.control(f.logicalId,{action:"extend",instructionId:f.logicalId,amount:1,resume:true},{requestId:"resume:first"});
  const resumed = f.store.getAgentTask((await f.repository.runtime(plan.planId)).operationId);
  assert.equal(resumed.source.executionPlanId,plan.planId);
  assert.equal((await f.repository.runtime(other.planId)).operationId,null);
  await f.mailbox.validateOperation(resumed);
});

test("integration evidence covers only its own worker, receipt, snapshot and verification interval", async t => {
  const { store, task } = await fixture(t);
  const start = "2026-12-22T12:00:00.000Z", end = "2026-12-22T12:30:00.000Z";
  store.db.run(`INSERT INTO session_integration_snapshots
    (snapshot_id,worker_session_id,worktree_id,parent_head_oid,hierarchy_revision,binding_revision,scope_hash,payload_json,content_hash,created_at)
    VALUES ('snapshot',?,'tree','head',1,1,'scope','{}','hash',?)`, [task.id, start]);
  store.db.run(`INSERT INTO session_integration_acceptances
    (receipt_id,snapshot_id,worker_session_id,assessment_hash,evidence_json,created_at)
    VALUES ('receipt','snapshot',?,'assessment','{}',?)`, [task.id, end]);
  const covers = (time, worker = task.id, receipt = "receipt", snapshot = "snapshot") =>
    store.records.executionChecklistPlans.integrationCoversVerification(worker, receipt, snapshot, time);
  assert.equal(covers(start), true);
  assert.equal(covers(end), true);
  assert.equal(covers("2026-12-22T11:59:59.999Z"), false);
  assert.equal(covers("2026-12-22T12:30:00.001Z"), false);
  assert.equal(covers(start, "other"), false);
  assert.equal(covers(start, task.id, "other"), false);
  assert.equal(covers(start, task.id, "receipt", "other"), false);
});

test("a conflict decision reads the original instruction even when the card is hidden or another plan is open",async t=>{
  const f=await fixture(t),original=await f.create(),itemId=original.steps[0].stepId;
  await f.change(original,{action:"status",itemId,status:"blocked",requiresUser:true,reason:"请确认保留哪一个版本"});
  await f.change(original,{action:"close"});
  await f.create([{text:"other"}],{instructionId:"separate"});
  assert.deepEqual(readConflictDecisionWait(f.store,f.task.id,f.sessionId,original.instructionId),
    {stepId:itemId,question:"请确认保留哪一个版本"});
  await f.change(original,{action:"status",itemId,status:"blocked",reason:"缺少迁移版本"});
  assert.deepEqual(readConflictDecisionWait(f.store,f.task.id,f.sessionId,original.instructionId),
    {kind:"blocked",stepId:itemId,question:"缺少迁移版本"});
});
