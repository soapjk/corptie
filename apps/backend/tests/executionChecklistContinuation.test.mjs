import {drainCoordinationTestEffects,committedProductEvents} from "./helpers/coordinationEffectsTest.mjs";
import { TaskSummaryRepository } from "../src/store/taskSummaryRepository.mjs";
import { automationEvidence, currentAutomationScope } from "../src/store/projectSessionAutomation.mjs";
import { completedCleanupStamp } from "../src/domain/taskDeletionUser.mjs";
import { SessionCleanup } from "../src/application/sessionCleanup.mjs";
import { ProjectSessionAutomation } from "../src/application/projectSessionAutomation.mjs";
import { reviewCleanupSessions } from "../src/application/sessionCleanupReview.mjs";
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
function planSession(store,project,agent,provider,suffix="") {
  const title="Plan"+suffix;
  const task=store.createWorkerSession({projectId:project.id,title,mainAgentId:agent.agentId});
  const sessionId=task.id,logicalId=task.id;
  store.createSession({id:sessionId,agentId:agent.agentId,title,provider,projectId:project.id,workerSessionId:task.id,sessionKind:'worker'});
  store.createLogicalSessionRoute({logicalSessionId:logicalId,legacySessionId:sessionId,providerId:provider,providerThreadId:'plan'+suffix,
    providerSessionId:'provider:plan'+suffix,boundCwd:'/tmp',sessionName:title});
  return {store,task,sessionId,logicalId,route:store.getLogicalSession(logicalId)};
}

async function fixture(t,provider='codex-app-server'){
  const directory=await mkdtemp(join(tmpdir(),'corptie-checklist-worker-'));
  const store=new CorptieStore({dbPath:join(directory,'db.sqlite'),configPath:join(directory,'config.json'),dataRoot:directory,manageProcessEnvironment:false});
  await store.initialize({resolveDataPath:false,initializeRuntimeIndexes:false});
  store.testDefaultProviderId=provider;
  t.after(async()=>{await tick();await store.close();await rm(directory,{recursive:true,force:true});});
  const namedStore=projectWorkspaceTestStore(store);
  const agent=store.createAgent({name:'Worker'}),project=await new ProjectApplicationService({store:namedStore}).createProject({name:'Plans'});
  const {task,sessionId,logicalId,route}=planSession(store,project,agent,provider);
  const events=[],mailbox=new SessionMailboxService({store:namedStore});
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

const automationSettings = { autoCleanupSessions:true,autoAdvanceSessions:true,revision:0 };

function automationTurn(f, disposition="advance",question="question") {
  const {store,sessionId:id,route}=f;
  const binding=route.activeBinding.bindingId;
  store.closeSession(id);
  store.appendSessionEvent({eventId:"user-message:"+question,type:"SessionUserMessageCreated",sessionId:id,logicalSessionId:id,
    producer:"user",source:{type:"desktop"},payload:{message:{id:question,text:"Finish this"}}});
  store.db.run(`INSERT INTO session_turns(session_id,binding_id,routing_version,turn_id,execution_status,final_item_id,ended_at,updated_at)
    VALUES(?,?,1,'turn','completed','reply','2026-03-12','2026-03-12')`,[id,binding]);
  for(const [key,type,role,date] of [[question,"userMessage",null,"2026-03-11"],["reply","agentMessage","final_answer","2026-03-12"],
    ["progress","agentMessage","commentary","2026-03-13"]]) {
    store.db.run(`INSERT INTO session_items(session_id,id,binding_id,turn_id,turn_status,type,title,text,presentation_role,created_at)
      VALUES(?,?,?,'turn','completed',?,'',?,?,?)`,[id,key,binding,type,key,role,date]);
  }
  const repository=new TaskSummaryRepository(store);
  const basis=repository.basis(id);
  assert.ok(basis);
  repository.publish(id,"ready",{schemaVersion:1,basis,disposition,generation:1,focus:"Button",progress:"Merged",messageSummary:"Completed the fix",intervention:disposition==="advance"?"required":"attention",
    nextAction:disposition==="advance"?"untrusted model wording":"",targetMessageId:"reply",sourceRefs:[question,"reply"]});
}

test("project automation is opt-in, atomic, versioned, and separate from ordinary project fields",async t=>{
  const f=await fixture(t);
  const service=new ProjectApplicationService({store:f.namedStore});
  const id=f.project.id;
  assert.deepEqual(f.project.sessionAutomation,{autoCleanupSessions:false,autoAdvanceSessions:false,revision:0});
  assert.throws(()=>f.store.updateProject(id,{sessionAutomation:automationSettings}));
  const current=await service.updateProject(id,{description:"new"},automationSettings);
  assert.deepEqual(current.sessionAutomation,{...automationSettings,revision:1});
  await assert.rejects(service.updateProject(id,{description:"stale"},automationSettings),{code:"SESSION_AUTOMATION_CONFLICT"});
  assert.equal((await service.getProject(id)).description,"new");
  assert.deepEqual((await service.updateProject(id,{description:"other"})).sessionAutomation,current.sessionAutomation);
});

test("project advance stays in the original mailbox, is single-use and rechecks opt-in before dispatch",async t=>{
  const f=await fixture(t);
  const {namedStore,sessionId:id,store,project}=f;
  const service=new ProjectApplicationService({store:namedStore});
  automationTurn(f);
  const page=()=>namedStore.readProjectAutomationPage({advance:true,cleanup:true});
  assert.equal((await page()).items.length,0);
  const enabled=await service.updateProject(project.id,{},automationSettings);
  assert.equal((await page()).items[0].id,id);
  assert.deepEqual((await namedStore.summaryContextMessages(id)).map(r=>r.id),["reply","question"]);
  assert.ok(automationEvidence(store,id,"advance"));
  const queued=await f.continuation.advanceProjectTaskSession(id);
  assert.equal(queued.state,"queued");
  const operation=store.getAgentTask(queued.operationId);
  assert.equal(operation.sessionId,id);
  assert.equal(operation.localVisibility,"status_only");
  assert.ok(!operation.text.includes("untrusted model wording"));
  await f.mailbox.validateOperation(operation);
  assert.equal((await f.continuation.advanceProjectTaskSession(id)).state,"skipped");
  await service.updateProject(project.id,{},{...enabled.sessionAutomation,autoAdvanceSessions:false});
  await assert.rejects(f.mailbox.validateOperation(operation),{code:"PROJECT_ADVANCE_RETIRED"});
  assert.equal(store.listAgentTasksForSession(id).length,1);
});

test("project advance honors budget, user and mailbox pauses, then uses the existing checklist step",async t=>{
  const f=await fixture(t),plan=await f.create();
  const {namedStore,store,project,sessionId:id}=f;
  await namedStore.projectTaskUpdateProject(project.id,{},automationSettings);
  const runtime={...await f.repository.runtime(plan.planId),state:"idle",enabled:true,responsibleSessionId:id};
  await f.repository.saveRuntime(plan.planId,{...runtime,pauseReason:"user",state:"paused_user"});
  automationTurn(f);
  const advance=()=>f.continuation.advanceProjectTaskSession(id);
  assert.equal((await advance()).state,"skipped");
  await f.repository.saveRuntime(plan.planId,runtime);
  store.db.run(`INSERT INTO verification_budgets(instruction_id,worker_session_id,session_id,limit_count,enabled,pause_reason,created_at)
    VALUES(?,?,?,1,1,'budget','now')`,[id,id,id]);
  assert.equal((await advance()).state,"skipped");
  store.db.run("DELETE FROM verification_budgets WHERE instruction_id=?",[id]);
  await f.mailbox.setPaused(id,true);
  assert.equal((await advance()).state,"skipped");
  await f.mailbox.setPaused(id,false);
  const result=await advance();
  assert.equal(result.state,"queued");
  const op=store.getAgentTask(result.operationId);
  assert.equal(op.source.checklistContinuation.planId,plan.planId);
  assert.deepEqual(op.source.checklistContinuation.stepIds,[plan.steps[0].stepId]);
  await f.mailbox.validateOperation(op);
});

function cleanupWorkspace({store,project,sessionId:id},operationType) {
  store.createWorkspace({workspaceId:"workspace:test",kind:"linkedLocal",ownership:"userManaged",rootPath:store.dataRoot});
  store.db.run("INSERT INTO git_repositories VALUES('repo','workspace:test','/private/test/.git','now','now')");
  for(const name of ["release","feature"])store.db.run(`INSERT INTO git_worktrees
    (worktree_id,repository_id,path,canonical_path,is_main,availability,observed_at,inventory_version,dedicated,branch_name)
    VALUES(?,'repo',?,?,0,'available','now','test',?,?)`,[name,"/"+name,"/"+name,+ (name==="feature"),name]);
  store.db.run(`INSERT INTO project_git_bindings(project_id,repository_id,worktree_id,maintenance_ref,state)
    VALUES(?,'repo','release','refs/heads/release','ready')`,[project.id]);
  store.db.run("UPDATE logical_sessions SET active_workspace_id='feature',repository_id='repo' WHERE logical_session_id=?",[id]);
  store.db.run("UPDATE provider_thread_bindings SET worktree_id='feature' WHERE logical_session_id=?",[id]);
  const details={plan:{operationType,targetWorktreeId:"release",targetBranchName:"release",
    items:[{worktreeId:"feature",branchName:"feature",sourceHeadBefore:"abc",mergeStatus:"completed"}]}};
  store.db.run(`INSERT INTO worktree_integration_jobs(id,repository_id,status,phase,plan_fingerprint,details_json,created_at,updated_at)
    VALUES('merge','repo','completed','completed','test',?,'now','now')`,[JSON.stringify(details)]);
}

test("cleanup and advance locate the bound session by ID before scanning any message history",async t=>{
  const {store,sessionId}=await fixture(t);
  for (const [purpose,operation] of [["complete"],["advance"],["advance","dispatch"]]) {
    let plan;
    currentAutomationScope({selectOne(sql,args) {
      plan=store.selectAll("EXPLAIN QUERY PLAN "+sql,args).map(row=>row.detail);
      return null;
    }},sessionId,purpose,operation);
    const logical=plan.findIndex(line=>/^SEARCH t .*\(logical_session_id=\?/.test(line));
    // Both the primary key and the live (project_id, id) index bind the session by ID.
    const session=plan.findIndex(line=>/^SEARCH s .*\((?:project_id=\? AND )?id=\?(?: AND |\))/.test(line));
    const history=plan.findIndex(line=>/^SEARCH i .*\(session_id=\?/.test(line));
    assert.ok(logical>=0 && session>logical && history>session,plan.join("\n"));
    assert.ok(!plan.some(line=>/^SCAN i\b/.test(line)));
    assert.ok(!plan.some(line=>line.includes("idx_sessions_archived_order")));
  }
});

test("stale summaries skip history and pending interactions in earlier turns still block cleanup",async t=>{
  const f=await fixture(t);
  const {store,namedStore,project,sessionId:id}=f;
  cleanupWorkspace(f,"merge");
  automationTurn(f,"complete");
  const summary=JSON.parse(store.getWorkerSession(id).user_summary_json);
  summary.content.basis.hash="stale";
  const reads=t.mock.method(store,"selectOne");
  assert.equal(automationEvidence(store,id,"complete",summary),null);
  assert.ok(!reads.mock.calls.some(call=>call.arguments[0].includes("FROM session_items")));
  reads.mock.restore();
  const scope=()=>currentAutomationScope(store,id,"complete");
  assert.ok(scope());
  for (const type of ["userInput","approval","choice"]) {
    store.db.run("INSERT INTO session_items(session_id,id,turn_id,turn_status,type,title,text,status,created_at) "+
      "VALUES(?,?,'old','completed',?,'','','pending','2026-03-01')",[id,type,type]);
    assert.equal(scope(),null);
    const [queued]=await namedStore.readSessionCleanupCandidates(project.id,null,"","completed");
    assert.equal(queued.reason,"CLEANUP_PENDING_REVIEW");
    assert.equal(queued.stamp,undefined);
    assert.equal(queued.reviewContent,undefined);
    assert.deepEqual(await namedStore.readCleanupReviewInputs(project.id,[id]),[]);
    const [checked]=await namedStore.readSessionCleanupCandidates(project.id,[{workerSessionId:id}],"","completed");
    assert.equal(checked.reason,"CLEANUP_SCOPE_CHANGED");
    assert.equal(checked.stamp,undefined);
    store.db.run("UPDATE session_items SET status='dispatching' WHERE session_id=? AND id=?",[id,type]);
    assert.equal(scope(),null);
    store.db.run("UPDATE session_items SET status='completed' WHERE session_id=? AND id=?",[id,type]);
    assert.ok(scope());
  }
});

test("cleanup skips only empty healthy turns on the same binding and keeps failed user sends protected",async t=>{
  const f=await fixture(t);
  const {store,namedStore,project,agent,sessionId:id,route}=f;
  cleanupWorkspace(f,"merge");
  automationTurn(f,"complete");
  const binding=route.activeBinding.bindingId;
  const scope=()=>currentAutomationScope(store,id,"complete");
  const original=scope();
  assert.equal(original.replyId,"reply");
  for (const turn of ["empty","empty2"]) store.db.run(`INSERT INTO session_turns
    (session_id,binding_id,routing_version,turn_id,execution_status,ended_at,updated_at)
    VALUES(?,?,1,?,'completed','2026-03-14','2026-03-14')`,[id,binding,turn]);
  assert.deepEqual(scope(),original);
  const [input]=await namedStore.readCleanupReviewInputs(project.id,[id]);
  assert.equal(input.context.latestReply,"reply");
  const [manual]=await namedStore.readSessionCleanupCandidates(project.id,[{workerSessionId:id}],"","completed","manual");
  assert.equal(manual.reason,null);
  assert.equal(manual.lastActivityAt,Date.parse("2026-03-12"));
  store.db.run(`INSERT INTO agent_operations(operation_id,agent_id,session_id,kind,priority,text,source_json,status,created_at,updated_at)
    VALUES('send',?,?,'user',50,'','{"type":"desktop"}','failed','2026-03-13','2026-03-13')`,[agent.agentId,id]);
  assert.equal(scope(),null);
  store.db.run("UPDATE agent_operations SET status='completed' WHERE operation_id='send'");
  for (const [status,health,thread] of [["failed","healthy",binding],["cancelled","healthy",binding],
    ["completed","gap",binding],["completed","healthy","other"]]) {
    store.db.run("UPDATE session_turns SET execution_status=?,sync_health=?,binding_id=? WHERE turn_id='empty2'",[status,health,thread]);
    assert.equal(scope(),null);
  }
  store.db.run("UPDATE session_turns SET binding_id=? WHERE turn_id='empty2'",[binding]);
  assert.deepEqual(scope(),original);
  store.db.run(`INSERT INTO session_items(session_id,id,binding_id,turn_id,turn_status,type,title,text,presentation_role,created_at)
    VALUES(?,'unfinished',?,'empty','completed','agentMessage','','in progress','commentary','2026-03-14')`,[id,binding]);
  assert.equal(scope(),null);
});

test("a proposed follow-up can be reviewed against the final reply without racing auto-advance",async t=>{
  const f=await fixture(t);
  const {store,namedStore,project,sessionId:id}=f;
  cleanupWorkspace(f,"merge");
  await namedStore.projectTaskUpdateProject(project.id,{},{...automationSettings,autoAdvanceSessions:false});
  automationTurn(f,"advance");
  const page=async(advance,cleanup)=>(await namedStore.readProjectAutomationPage({advance,cleanup})).items;
  const manual=async()=>(await namedStore.readSessionCleanupCandidates(project.id,[{workerSessionId:id}],"","completed","manual"))[0];
  const review=()=>namedStore.readCleanupReviewInputs(project.id,[id]);
  assert.equal((await page(false,true))[0].action,"cleanup");
  assert.equal((await page(true,true))[0].action,"cleanup");
  assert.deepEqual(await page(true,false),[]);
  const pending=await manual();
  assert.equal(pending.reason,null);
  assert.equal(pending.recommendCleanup,false);
  assert.equal(pending.automatic,false);
  const [input]=await review();
  assert.equal(input.context.firstRequest,"question");
  assert.equal(input.context.latestReply,"reply");
  assert.equal(input.context.nextAction,undefined);
  await namedStore.saveCleanupReviews(project.id,[{...input,recommendCleanup:false,reason:"Still discussing"}]);
  assert.equal((await manual()).automatic,false);
  assert.equal((await manual()).recommendCleanup,false);
  const {content}=JSON.parse(store.getWorkerSession(id).user_summary_json);
  new TaskSummaryRepository(store).publish(id,"ready",{...content,generation:2});
  const [revised]=await review();
  await namedStore.saveCleanupReviews(project.id,[{...revised,recommendCleanup:true,reason:"Delivered"}]);
  assert.equal((await manual()).automatic,true);
  assert.equal((await page(false,true))[0].needsReview,0);
  await namedStore.projectTaskUpdateProject(project.id,{},{...automationSettings,revision:1});
  assert.equal((await page(true,true))[0].action,"advance");
  assert.deepEqual(await page(false,true),[]);
  assert.equal((await manual()).reason,"CLEANUP_NOT_COMPLETE");
  assert.equal(automationEvidence(store,id,"complete"),null);
  assert.ok(automationEvidence(store,id,"advance"));
  store.db.run(`INSERT INTO session_turns(session_id,binding_id,routing_version,turn_id,execution_status,ended_at,updated_at)
    VALUES(?,?,1,'empty','completed','2026-03-14','2026-03-14')`,[id,f.route.activeBinding.bindingId]);
  assert.equal(automationEvidence(store,id,"advance"),null);
});

test("waiting, paused, incomplete and unsupported summaries cannot authorize cleanup",async t=>{
  const f=await fixture(t);
  const {store,namedStore,project,sessionId:id}=f;
  cleanupWorkspace(f,"merge");
  automationTurn(f,"advance");
  const repository=new TaskSummaryRepository(store);
  const {content}=JSON.parse(store.getWorkerSession(id).user_summary_json);
  for (const disposition of ["waiting_user","waiting_dependency","paused","insufficient_evidence"]) {
    repository.publish(id,"ready",{...content,disposition});
    assert.deepEqual((await namedStore.readProjectAutomationPage({advance:true,cleanup:true})).items,[]);
    assert.deepEqual(await namedStore.readCleanupReviewInputs(project.id,[id]),[]);
    const [row]=await namedStore.readSessionCleanupCandidates(project.id,null,"","completed","manual");
    assert.equal(row.reason,"CLEANUP_NOT_COMPLETE");
  }
  repository.publish(id,"ready",content);
  const plan=await f.create();
  await f.repository.saveRuntime(plan.planId,{enabled:true,state:"idle",generation:1,responsibleSessionId:id});
  assert.deepEqual(await namedStore.readCleanupReviewInputs(project.id,[id]),[]);
  assert.equal(automationEvidence(store,id,"complete"),null);
});

test("completed preview and review input stay scoped with 100 tasks and 100000 unrelated messages",async t=>{
  const f=await fixture(t);
  const {store,namedStore,agent,project}=f;
  cleanupWorkspace(f,"merge");
  await namedStore.retireWorktreeIntegrationJob("merge");
  automationTurn(f,"complete");
  const other=await new ProjectApplicationService({store:namedStore}).createProject({name:"Other"});
  const history=planSession(store,other,agent,store.testDefaultProviderId,"History");
  store.closeSession(history.sessionId);
  store.db.run(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<100000)
    INSERT INTO session_items(session_id,id,turn_id,turn_status,type,title,text,created_at)
    SELECT ?,'item-'||i,'past','completed','agentMessage','','past','2026-01-01' FROM n`,[history.sessionId]);
  const ids=[f.sessionId];
  for(const count of [16,100]) {
    store.runInTransaction(()=>{
      while (ids.length<count) {
        const key="feature"+ids.length;
        const extra=planSession(store,project,agent,store.testDefaultProviderId,key);
        store.db.run(`INSERT INTO git_worktrees
          (worktree_id,repository_id,path,canonical_path,is_main,availability,observed_at,inventory_version,dedicated,branch_name)
          VALUES(?,'repo',?,?,0,'available','now','test',1,?)`,[key,"/"+key,"/"+key,key]);
        store.db.run("UPDATE logical_sessions SET active_workspace_id=?,repository_id='repo' WHERE logical_session_id=?",[key,extra.sessionId]);
        store.db.run("UPDATE provider_thread_bindings SET worktree_id=? WHERE logical_session_id=?",[key,extra.sessionId]);
        automationTurn(extra,"complete","question-"+key);
        ids.push(extra.sessionId);
      }
    });
    const start=performance.now();
    const rows=await namedStore.readSessionCleanupCandidates(project.id,null,"","completed");
    const previewMs=performance.now()-start;
    assert.equal(rows.length,count);
    assert.ok(rows.every(row=>row.reason==="CLEANUP_PENDING_REVIEW" && !row.reviewContent && !row.stamp));
    const reviewStart=performance.now();
    const inputs=[];
    for (let offset=0;offset<count;offset+=64)
      inputs.push(...await namedStore.readCleanupReviewInputs(project.id,ids.slice(offset,offset+64)));
    const reviewMs=performance.now()-reviewStart;
    assert.deepEqual(new Set(inputs.map(row=>row.workerSessionId)),new Set(ids));
    assert.ok(inputs.every(row=>row.context.messageSummary==="Completed the fix"));
    await namedStore.saveCleanupReviews(project.id,inputs.map(input=>({...input,recommendCleanup:true,reason:"Delivered"})));
    const taggedStart=performance.now();
    const tagged=await namedStore.readSessionCleanupCandidates(project.id,null,"","completed");
    const taggedMs=performance.now()-taggedStart;
    assert.equal(tagged.length,count);
    assert.ok(tagged.every(row=>!row.reason && row.stamp));
    t.diagnostic(`completed cleanup ${count} tasks: preview ${previewMs.toFixed(1)} ms, review inputs ${reviewMs.toFixed(1)} ms, tagged ${taggedMs.toFixed(1)} ms`);
    const limit=count===16?500:1000;
    assert.ok(previewMs<limit && reviewMs<limit && taggedMs<limit,`expected each read under ${limit} ms`);
    if (count===16) store.db.run("UPDATE logical_sessions SET user_summary_json=json_remove(user_summary_json,'$.cleanup') WHERE project_id=?",[project.id]);
  }
});

test("retiring a successful integration job preserves eligibility but incomplete hidden plans still block cleanup",async t=>{
  const f=await fixture(t),plan=await f.create();
  const {store,namedStore,project,sessionId:id}=f;
  await namedStore.projectTaskUpdateProject(project.id,{},automationSettings);
  cleanupWorkspace(f,"merge");
  await namedStore.retireWorktreeIntegrationJob("merge");
  assert.equal(store.selectOne("SELECT 1 FROM worktree_integration_jobs WHERE id='merge'"),null);
  await f.repository.saveRuntime(plan.planId,{enabled:true,state:"completed",generation:1,responsibleSessionId:id});
  store.db.run("UPDATE execution_checklist_plans SET body_json=json_set(body_json,'$.closed',1)");
  automationTurn(f,"complete");
  const read=async()=>(await namedStore.readSessionCleanupCandidates(project.id,[{workerSessionId:id}],"","completed"))[0];
  assert.equal(automationEvidence(store,id,"complete"),null);
  assert.deepEqual(await namedStore.readCleanupReviewInputs(project.id,[id]),[]);
  store.db.run("UPDATE execution_checklist_plans SET body_json=json_set(body_json,'$.steps[0].status','completed'),updated_at='2026-03-14T00:00:00Z'");
  assert.ok(automationEvidence(store,id,"complete"));
  const [input]=await namedStore.readCleanupReviewInputs(project.id,[id]);
  assert.ok(input);
  assert.equal((await read()).reason,"CLEANUP_PENDING_REVIEW");
  await namedStore.saveCleanupReviews(project.id,[{...input,recommendCleanup:true,reason:"Merged"}]);
  const scan=await namedStore.readProjectAutomationPage({advance:false,cleanup:true});
  assert.equal(scan.items[0].needsReview,0);
  const item=await read();
  assert.equal(item.lastActivityAt,Date.parse("2026-03-14T00:00:00Z"));
  assert.equal(item.projectGitBinding.branchName,"release");
  assert.equal(item.automatic,true);
  store.db.run("UPDATE logical_sessions SET pinned=1 WHERE logical_session_id=?",[id]);
  assert.equal((await read()).reason,"SESSION_PINNED");
  const target={projectId:project.id,workerSessionId:id,sessionIds:[id],repositoryId:"repo",worktreeId:"feature",
    branchName:"feature",headOid:"abc",artifactIds:[],projectGitBinding:item.projectGitBinding};
  const actor={type:"project_cleanup",id:"project-cleanup:"+project.id,projectId:project.id,
    workerSessionId:id,proof:completedCleanupStamp(item,target)};
  await assert.rejects(namedStore.claimSessionCleanupItem(actor,"request-stale",item,target),{code:"CLEANUP_SCOPE_CHANGED"});
  store.db.run("UPDATE logical_sessions SET pinned=0 WHERE logical_session_id=?",[id]);
  await assert.rejects(namedStore.claimSessionCleanupItem(actor,"wrong-branch",item,{...target,branchName:"other"}),{code:"CLEANUP_SCOPE_CHANGED"});
  await assert.rejects(namedStore.claimSessionCleanupItem(actor,"wrong-binding",item,
    {...target,projectGitBinding:{...target.projectGitBinding,revision:42}}),{code:"CLEANUP_SCOPE_CHANGED"});
  const operation=await namedStore.claimSessionCleanupItem(actor,"request-safe",item,target);
  assert.equal(operation.input.mode,"safe");
  assert.equal(operation.input.deleteWorktree,true);
  assert.equal(operation.input.quickCleanup,true);
  assert.equal(operation.input.cleanupIntent,"completed");
  await namedStore.claimWorkerSessionDeletionPass(operation.operationId);
  await namedStore.updateWorkerSessionDeletionOperation(operation.operationId,{state:"running",stage:"session_cleanup"});
  const {bindingId,providerId,providerSessionId}=f.route.activeBinding;
  await namedStore.removeSessionApplicationBinding({sessionId:id,logicalSessionId:id,bindingId,providerId,providerSessionId},
    {cleanupOperationId:operation.operationId});
  const deleted=(await namedStore.readPendingProductEventOutbox(100)).find(event=>event.type==="SessionDeleted");
  assert.equal(deleted.payload.reason,"completed_cleanup");
  assert.equal(deleted.payload.sessionId,id);
});

test("only an explicit user selection can claim a safe task while the model recommends keeping it",async t=>{
  const f=await fixture(t);
  const {namedStore:store,sessionId:id,project}=f;
  await store.projectTaskUpdateProject(project.id,{},automationSettings);
  cleanupWorkspace(f,"merge");
  automationTurn(f,"complete");
  const key={workerSessionId:id,logicalSessionId:id};
  const read=async purpose=>(await store.readSessionCleanupCandidates(project.id,[key],"","completed",purpose))[0];
  assert.equal((await read("recommended")).reason,"CLEANUP_PENDING_REVIEW");
  const [page]=await store.readSessionCleanupCandidates(project.id,null,"","completed","manual");
  assert.equal(page.recommendCleanup,false);
  assert.equal(page.stamp,undefined);
  const pending=await read("manual");
  assert.equal(pending.automatic,false);
  assert.ok(pending.stamp);
  const target={projectId:project.id,workerSessionId:id,sessionIds:[id],repositoryId:"repo",worktreeId:"feature",
    branchName:"feature",headOid:"abc",artifactIds:[],projectGitBinding:pending.projectGitBinding};
  const stamp=completedCleanupStamp(pending,target);
  const actor={type:"user",id:"user:local-macos"};
  await store.enqueueSessionCleanup(actor,"manual-selection",project.id,[{...key,stamp}],"completed");
  const [input]=await store.readCleanupReviewInputs(project.id,[id]);
  await store.saveCleanupReviews(project.id,[{...input,recommendCleanup:false,reason:"Keep this reference"}]);
  assert.equal((await read("recommended")).reason,"CLEANUP_RETAIN");
  const kept=await read("manual");
  assert.equal(kept.reason,null);
  assert.equal(kept.automatic,false);
  assert.equal(kept.recommendCleanup,false);
  assert.equal(kept.reviewReason,"Keep this reference");
  assert.equal(completedCleanupStamp(kept,target),stamp);
  const auto={type:"project_cleanup",id:"project-cleanup:"+project.id,projectId:project.id,workerSessionId:id,proof:stamp};
  await assert.rejects(store.claimSessionCleanupItem(auto,"auto-selection",kept,target),{code:"CLEANUP_SCOPE_CHANGED"});
  f.store.db.run("UPDATE logical_sessions SET pinned=1 WHERE logical_session_id=?",[id]);
  assert.equal((await read("manual")).reason,"SESSION_PINNED");
  await assert.rejects(store.claimSessionCleanupItem(actor,"manual-selection",kept,target),{code:"CLEANUP_SCOPE_CHANGED"});
  f.store.db.run("UPDATE logical_sessions SET pinned=0 WHERE logical_session_id=?",[id]);
  const operation=await store.claimSessionCleanupItem(actor,"manual-selection",kept,target);
  assert.equal(operation.input.mode,"safe");
  assert.equal(operation.input.cleanupIntent,"completed");
  assert.equal(operation.input.actor.id,actor.id);
});

for (const trigger of ["host startup","sheet open"]) test(`${trigger} preselects a merged task and rechecks Git only on submit`,async t=>{
  const f=await fixture(t);
  const {namedStore:store,sessionId:id,project}=f;
  cleanupWorkspace(f,"merge");
  await store.retireWorktreeIntegrationJob("merge");
  automationTurn(f,"complete");
  const actor={type:"user",id:"user:local-macos"}, scope={projectId:project.id,intent:"completed"};
  const target={workerSessionId:id,logicalSessionId:id};
  const tree={worktreeId:"feature",path:"/feature",branchName:"feature",headOid:"abc",dirty:false,mergedIntoMain:true,pendingIntegration:false,
    projectGitBinding:await store.getProjectGitBinding(project.id)};
  let calls=0, claimed, inspections=0;
  const cleanup=new SessionCleanup({store,canEraseSelection:async()=>true,
    async inspect() {
      inspections++;
      return {status:"safe",blockers:[],risks:[],associatedSessionCount:1,artifacts:[],
        inspection:{status:"available",repositoryId:"repo",worktree:tree}};
    },
    async startCleanSession(user,requestId,item,plan,authorize) {
      await authorize();
      claimed=await store.claimSessionCleanupItem(user,requestId,item,{...plan.inspection.worktree,repositoryId:"repo",
        workerSessionId:id,projectId:project.id,sessionIds:[id],artifactIds:[]});
    }});
  const backgroundAgent={capabilityProviderId:()=>"provider",async run(request) {
    calls++;
    assert.equal(JSON.parse(request.prompt)[0].messageSummary,"Completed the fix");
    assert.equal(JSON.parse(request.prompt)[0].latestReply,"reply");
    return {validatedOutput:request.validateOutput(JSON.stringify({items:[{id:0,recommendCleanup:true,reason:"Delivered"}]}))};
  }};
  let now=Date.parse("2026-03-13");
  cleanup.automation=new ProjectSessionAutomation({cleanup,now:()=>now,
    review:(projects,signal,onBatch)=>reviewCleanupSessions({store,backgroundAgent,providerId:"provider",cwd:f.store.dataRoot,projects,signal,onBatch})});
  t.after(()=>cleanup.automation.stop());
  const page=await cleanup.handle("preview",scope,actor);
  assert.equal(page.items[0].reason,"CLEANUP_PENDING_REVIEW");
  assert.equal(page.items[0].reviewing,undefined);
  assert.equal(calls,0);
  const open=async()=>(await cleanup.handle("preview",{...scope,includeManual:true,check:"start"},actor)).items[0];
  assert.equal((await cleanup.handle("preview",{...scope,includeManual:true},actor)).items[0].recommendCleanup,false);
  assert.equal(calls,0);
  if (trigger==="host startup") await cleanup.automation.tick();
  else {
    cleanup.automation.nextCleanup=now+10*60_000;
    const initial=await open();
    assert.equal(initial.checking,"inspecting");
    assert.equal(initial.stamp,null);
  }
  await Promise.all([...cleanup.automation.pending]);
  assert.equal(calls,1);
  assert.equal(inspections,1);
  const manual=trigger==="host startup" ? await open() :
    (await cleanup.handle("preview",{...scope,includeManual:true,check:"progress",
      targets:[{...target,checking:"inspecting"}]},actor)).items[0];
  assert.equal(manual.state,"eligible");
  assert.equal(manual.recommendCleanup,true);
  assert.equal(manual.stamp,cleanup.automation.windows.get(id).selection);
  assert.ok(manual.stamp);
  now+=10_000;
  await cleanup.automation.tick();
  assert.equal((await open()).stamp,manual.stamp);
  assert.equal((await open()).reviewReason,"Delivered");
  assert.equal(calls,1);
  assert.equal(inspections,1);
  assert.equal(claimed,undefined);
  await cleanup.handle("submit",{...scope,requestId:"post-restart",targets:[{...target,stamp:manual.stamp}]},actor);
  while (cleanup.pending.size) await tick();
  assert.equal(claimed?.input.cleanupIntent,"completed");
  assert.equal(claimed?.input.actor.id,actor.id);
  assert.equal(inspections,2);
});

test("only settled internal wakeups can be ignored, and they never authorize automatic advance",async t=>{
  const f=await fixture(t);
  const {store,agent,sessionId:id,project,namedStore}=f;
  cleanupWorkspace(f,"merge");
  automationTurn(f,"complete");
  const inputs=()=>namedStore.readCleanupReviewInputs(project.id,[id]);
  store.db.run(`INSERT INTO agent_operations(operation_id,agent_id,session_id,kind,priority,text,source_json,status,created_at,updated_at)
    VALUES('wake',?,?,'user',50,'','{"type":"mailbox_event"}','failed','2026-03-13','2026-03-13')`,[agent.agentId,id]);
  store.db.run(`INSERT INTO session_mailbox_messages(message_id,recipient_session_id,source_type,source_id,operation_id,created_at,updated_at)
    VALUES('mailbox:wake',?,'system','notice','wake','2026-03-13','2026-03-13')`,[id]);
  assert.equal((await inputs()).length,1);
  store.db.run("UPDATE agent_operations SET source_json='{\"type\":\"desktop\"}' WHERE operation_id='wake'");
  assert.deepEqual(await inputs(),[]);
  store.db.run("UPDATE agent_operations SET source_json='{\"type\":\"mailbox_event\"}',status='completed' WHERE operation_id='wake'");
  store.db.run("UPDATE session_mailbox_messages SET source_type='automation' WHERE message_id='mailbox:wake'");
  assert.equal((await inputs()).length,1);
  store.db.run("UPDATE session_mailbox_messages SET manual_requested=1 WHERE message_id='mailbox:wake'");
  assert.deepEqual(await inputs(),[]);
  store.db.run("UPDATE session_mailbox_messages SET manual_requested=0 WHERE message_id='mailbox:wake'");
  store.db.run("UPDATE agent_operations SET status='queued' WHERE operation_id='wake'");
  assert.deepEqual(await inputs(),[]);
  store.db.run("UPDATE agent_operations SET status='completed' WHERE operation_id='wake'");
  await namedStore.projectTaskUpdateProject(project.id,{},automationSettings);
  const {content}=JSON.parse(store.getWorkerSession(id).user_summary_json);
  new TaskSummaryRepository(store).publish(id,"ready",{...content,disposition:"advance",intervention:"required",nextAction:"Continue"});
  assert.equal(automationEvidence(store,id,"advance"),null);
});

test("old recommendations and old retention decisions are reviewed once without changing the summary",async t=>{
  const f=await fixture(t);
  const {store,namedStore,project,sessionId:id}=f;
  await namedStore.projectTaskUpdateProject(project.id,{},automationSettings);
  cleanupWorkspace(f,"merge");
  automationTurn(f,"complete");
  const summary=()=>JSON.parse(store.getWorkerSession(id).user_summary_json);
  const before=summary().content;
  const scan=async()=>(await namedStore.readProjectAutomationPage({advance:false,cleanup:true})).items[0];
  const manual=async()=>(await namedStore.readSessionCleanupCandidates(project.id,[{workerSessionId:id}],"","completed","manual"))[0];
  for (const previous of [true,false]) {
    store.db.run("UPDATE logical_sessions SET user_summary_json=json_set(user_summary_json,'$.cleanup',json(?)) WHERE logical_session_id=?",
      [JSON.stringify({recommendCleanup:previous,reason:"Previous"}),id]);
    assert.equal((await scan()).needsReview,1);
    const pending=await manual();
    assert.equal(pending.recommendCleanup,false);
    assert.equal(pending.automatic,false);
    assert.equal(pending.reviewReason,undefined);
    const [input]=await namedStore.readCleanupReviewInputs(project.id,[id]);
    assert.ok(input);
    await namedStore.saveCleanupReviews(project.id,[{...input,recommendCleanup:!previous,reason:"Current"}]);
    await namedStore.saveCleanupReviews(project.id,[{...input,recommendCleanup:previous,reason:"Late"}]);
    assert.equal((await scan()).needsReview,0);
    assert.deepEqual(await namedStore.readCleanupReviewInputs(project.id,[id]),[]);
    assert.equal((await manual()).automatic,!previous);
    assert.equal(summary().cleanup.reason,"Current");
    assert.deepEqual(summary().content,before);
  }
});

test("cleanup review without checklist or automatic opt-in follows the exact summary generation and never grants automatic deletion",async t=>{
  const f=await fixture(t);
  const {store,namedStore,project,sessionId:id}=f;
  cleanupWorkspace(f,"merge");
  automationTurn(f,"complete");
  const page=async()=> (await namedStore.readProjectAutomationPage({advance:false,cleanup:true})).items;
  const read=async(intent="completed")=>(await namedStore.readSessionCleanupCandidates(project.id,[{workerSessionId:id}],"",intent))[0];
  assert.equal((await page())[0].needsReview,1);
  const [input]=await namedStore.readCleanupReviewInputs(project.id,[id]);
  assert.equal(input.context.firstRequest,"question");
  assert.equal(input.context.messageSummary,"Completed the fix");
  const approve={...input,recommendCleanup:true,reason:"Small fix delivered"};
  await namedStore.saveCleanupReviews(project.id,[{...approve,generation:0}]);
  await namedStore.saveCleanupReviews(project.id,[{...approve,basisHash:"stale"}]);
  assert.equal((await read()).reason,"CLEANUP_PENDING_REVIEW");
  await namedStore.saveCleanupReviews(project.id,[{...input,recommendCleanup:false,reason:"Keep discussion"}]);
  const retained=await page();
  assert.equal(retained[0].id,id,"prepare non-recommended rows for explicit manual selection");
  assert.equal(retained[0].needsReview,0);
  assert.deepEqual(await namedStore.readCleanupReviewInputs(project.id,[id]),[]);
  await namedStore.saveCleanupReviews(project.id,[approve]);
  assert.equal((await read()).reason,"CLEANUP_RETAIN");
  assert.equal((await read("batch")).reason,null);
  const repo=new TaskSummaryRepository(store);
  const {content}=JSON.parse(store.getWorkerSession(id).user_summary_json);
  repo.publish(id,"ready",{...content,generation:2});
  await namedStore.saveCleanupReviews(project.id,[approve]);
  assert.equal((await read()).reason,"CLEANUP_PENDING_REVIEW");
  await namedStore.saveCleanupReviews(project.id,[{...approve,generation:2}]);
  const prepared=await page();
  assert.equal(prepared.length,1,"a recommendation is prepared for manual use even with automatic deletion off");
  assert.equal(prepared[0].id,id);
  assert.equal(prepared[0].needsReview,0);
  const item=await read();
  assert.equal(item.automatic,false);
  assert.equal(item.lastActivityAt,Date.parse("2026-03-12"));
  assert.equal(item.reviewReason,approve.reason);
  assert.notEqual(item.stamp,(await read("batch")).stamp);
  const target={projectId:project.id,workerSessionId:id,sessionIds:[id],repositoryId:"repo",worktreeId:"feature",
    branchName:"feature",headOid:"abc",artifactIds:[],projectGitBinding:item.projectGitBinding};
  const stamp=completedCleanupStamp(item,target);
  const automatic={type:"project_cleanup",id:"project-cleanup:"+project.id,projectId:project.id,workerSessionId:id,proof:stamp};
  await assert.rejects(namedStore.claimSessionCleanupItem(automatic,"disabled",item,target),{code:"CLEANUP_SCOPE_CHANGED"});
  const actor={type:"user",id:"user:local-macos"};
  await namedStore.enqueueSessionCleanup(actor,"manual-1",project.id,[{...item,stamp}],"completed");
  await assert.rejects(namedStore.claimSessionCleanupItem(actor,"manual-1",item,{...target,headOid:"different"}),{code:"CLEANUP_SCOPE_CHANGED"});
  repo.publish(id,"stale");
  await assert.rejects(namedStore.claimSessionCleanupItem(actor,"manual-1",item,target),{code:"CLEANUP_SCOPE_CHANGED"});
  assert.equal(store.getWorkerSession(id).deletion_status,null);
});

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

test('continuation follows list order and cannot inherit an old assignment revision',async t=>{
  const f=await fixture(t),plan=(await f.create([{text:'Implement'},{text:'Verify'}]));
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
  const f=await fixture(t),plan=(await f.create([{text:'Backend'},{text:'Client'},{text:'Validate'}]));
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

function openChecklistChild(f) {
  const child=f.store.createWorkerSession({projectId:f.project.id,title:'Worker',mainAgentId:f.agent.agentId,parentWorkerSessionId:f.task.id});
  f.store.createSession({id:child.id,agentId:f.agent.agentId,title:child.title,provider:'codex-app-server',
    projectId:f.project.id,workerSessionId:child.id,sessionKind:'worker',status:'idle'});
  f.store.createLogicalSessionRoute({logicalSessionId:child.id,legacySessionId:child.id,providerId:'codex-app-server',
    providerThreadId:'child',providerSessionId:'provider:child',boundCwd:'/tmp',sessionName:child.title});
  return child;
}

test('child events wake its assignments and exact operation waits without touching unrelated plans',async t=>{
  const f=await fixture(t),child=openChecklistChild(f);
  const assigned=await f.create();
  await f.change(assigned,{action:'assign',itemId:assigned.steps[0].stepId,workerSessionId:child.id});
  const waiting=await f.create([{text:'Wait'}],{turnId:'wait',instructionId:'instruction:wait'});
  await f.create([{text:'Unrelated'}],{turnId:'other',instructionId:'instruction:other'});
  const operationId='child:work';
  f.store.enqueueAgentTask({operationId,sessionId:child.id,agentId:f.agent.agentId,kind:'user',priority:5,
    text:'Implement',source:{type:'desktop'}});
  await f.repository.wait(waiting.planId,{stepId:waiting.steps[0].stepId,kind:'operation',resourceId:operationId});
  const task=f.store.updateAgentTask(operationId,{status:'completed',targetTurnId:'turn:child'});
  const settled=await f.continuation.prepareEvent('AgentWorkCompleted',{task});
  assert.deepEqual(new Set(settled.wake),new Set([assigned.planId,waiting.planId]));
  const changed=await f.continuation.prepareEvent('WorkerSessionChanged',{entity:child});
  assert.deepEqual(changed.wake,[assigned.planId]);
  const unrelated=await f.continuation.prepareEvent('ChildTaskDeliveryChanged',{
    operation:{parentWorkerSessionId:f.task.id,workerSessionId:'session:unrelated'}});
  assert.deepEqual(unrelated.wake,[]);
});

test('retained delivery corrects the first parent and child delta and wakes only its current batch and plan once',async t=>{
  const f=await fixture(t);
  decisionService(f);
  const child=openChecklistChild(f);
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
  const plan=await f.create([{text:'Layout'},{text:'Logo'},{text:'Review'}]);
  await f.change(plan,{action:'assign',itemIds:plan.steps.slice(0,2).map(s=>s.stepId),dispatchId:'current'});
  f.store.enqueueAgentTask({operationId:'work:previous',sessionId:child.id,agentId:f.agent.agentId,kind:'user',
    priority:5,text:'Earlier request',source:{type:'mailbox_event',coordinationDispatchId:'previous'}});
  const previous=f.store.updateAgentTask('work:previous',{status:'completed',targetTurnId:'turn:previous'});
  assert.deepEqual((await f.continuation.prepareEvent('AgentWorkCompleted',{task:previous})).wake,[prior.planId]);
  const claim=await claimRetainedDelivery(f,child);
  const changed=await f.continuation.prepareEvent('WorkerSessionChanged',{
    action:'child-delivery-state',entity:child,delivery:claim});
  assert.deepEqual(changed.wake,[plan.planId]);
  const late=await f.continuation.prepareEvent('ChildTaskDeliveryChanged',{
    operation:{...claim,createdAt:'2024-12-31'}});
  assert.deepEqual(late.wake,[]);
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
  const plan=await f.create([{text:'Implement'},{text:'Verify'}]);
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

test('a delivery receipt survives reclamation and only advances assigned work',async t=>{
  const f=await fixture(t),plan=await f.create([{text:'Implement'},{text:'Verify'},{text:'Deliver'}]);
  const child=f.store.createWorkerSession({projectId:f.project.id,title:'Delivered_child',mainAgentId:f.agent.agentId,parentWorkerSessionId:f.task.id});
  await f.change(plan,{action:'assign',itemId:plan.steps[0].stepId,workerSessionId:child.id});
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
  await assert.rejects(f.change(plan,{action:"status",itemId:plan.steps[1].stepId,status:"inProgress"}),
    {code:"CHECKLIST_PREREQUISITES_PENDING"});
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

test("a fixed design checklist can finish visual review and archive without a verification run", async t => {
  const f = await fixture(t);
  const context = sessionToolTestContext(f.store,{sessionId:f.logicalId,providerBindingId:f.route.activeBinding.bindingId});
  const tool = args => callExecutionChecklistTool(f.checklists, {context,arguments:args});
  const {checklist:plan} = await f.checklists.mutate(f.task.id,{action:"create",fixed:true,operationId:"design",expectedRevision:0,
    steps:[{text:"设计"},{text:"目检浅色与深色"},{text:"归档"}]},
    {model:true,logicalSessionId:f.logicalId,turnId:"design",bindingId:f.route.activeBinding.bindingId});
  const complete = (item, revision, reason = "") => tool({action:"status",planId:plan.planId,
    operationId:"done:"+item.stepId,expectedRevision:revision,itemId:item.stepId,status:"completed",reason});
  const first = await complete(plan.steps[0],plan.revision);
  const review = await complete(plan.steps[1],first.receipt.revision,"浅色与深色布局均已目检");
  assert.equal(review.checklist.steps[1].reason,"浅色与深色布局均已目检");
  assert.equal(review.checklist.steps[1].completionEvidence,undefined);
  const archived = await complete(plan.steps[2],review.receipt.revision);
  await f.flush();
  assert.equal(archived.checklist.lifecycle,"completed");
  assert.equal((await f.repository.runtime(plan.planId)).state,"completed");
  assert.equal(f.store.selectOne("SELECT count(*) AS n FROM verification_budget_charges").n,0);
  assert.equal(f.store.listAgentTasksForSession(f.sessionId).length,0);
});

test("answer, verification and automation wake-up keep the same plan even when another plan is current", async t => {
  const f = await fixture(t);
  const plan = await f.create([{text:"Implement"},{text:"Verify"}]);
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
  const run = executionId => callVerificationBudgetTool(budget,{context,arguments:{
    action:"run",executionId,developmentComplete:true,commands:[{file:"check",args:[]}]}});
  const changed = (await tool({action:"status",planId:checklist.planId,itemId:checklist.steps[0].stepId,
    status:"completed",operationId:"answer:done",expectedRevision:checklist.revision})).checklist;
  const other = await f.create([{text:"Other verification"}],{turnId:"answer",sourceOperationId:"answer"});
  await f.checklists.control(f.task.id,{action:"pause",planId:other.planId,expectedRevision:other.revision},{authenticated:true});
  const paused = (await tool({action:"get",planId:other.planId})).checklist;
  assert.equal(paused.continuation.state,"paused_user");
  const result = await run("verify:answer");
  assert.equal(result.results[0].ok,true);
  assert.equal((await run("verify:answer")).launch,false);
  assert.equal((await f.repository.runtime(plan.planId)).verification,undefined);
  assert.equal((await f.repository.runtime(other.planId)).verification,undefined);
  f.store.updateAgentTask("answer",{status:"completed"});
  start("wakeup",{type:"scheduled_session_task",triggerKind:"process"});
  const finish = {action:"status",status:"completed",reason:"check passed",operationId:"wake:finish"};
  const command = {...finish,planId:plan.planId,itemId:plan.steps[1].stepId,expectedRevision:changed.revision};
  const completed = await tool(command);
  assert.equal(completed.checklist.completedCount,2);
  assert.equal(completed.checklist.steps[1].reason,"check passed");
  assert.equal(completed.checklist.steps[1].completionEvidence,undefined);
  assert.deepEqual((await tool(command)).receipt,completed.receipt);
  assert.equal((await tool({action:"get"})).checklist.planId,other.planId);
  assert.equal((await f.checklists.read(f.task.id,{planId:other.planId})).completedCount,0);
  assert.equal(launches,1);
  await f.continuation.reconcile(plan.planId);
  assert.equal((await f.repository.runtime(plan.planId)).state,"completed");
  assert.equal(f.store.listAgentTasksForSession(f.sessionId).length,2);
});

test("verification admission is independent of checklist creation and completion", async t => {
  const f = await fixture(t);
  const context = sessionToolTestContext(f.store,{sessionId:f.logicalId,providerBindingId:f.route.activeBinding.bindingId});
  const budget = new VerificationBudgetService({store:f.namedStore,workingDirectory:()=>"/tmp",
    run:async()=>({stdout:"ok",stderr:""})});
  const request = {executionId:"verify:idle",developmentComplete:true,commands:[{file:"check",args:[]}]};
  await assert.rejects(budget.execute(context,{...request,planId:"old"}),{code:"VERIFICATION_INVALID_ARGUMENT"});
  await budget.execute(context,request);
  const plan = await f.create([{text:"Check"}]);
  await f.change(plan,{action:"status",itemId:plan.steps[0].stepId,status:"completed"});
  await budget.execute(context,{...request,executionId:"verify:done"});
  assert.equal((await budget.inspect(context)).currentState.used,2);
  assert.equal((await f.checklists.read(f.task.id)).completedCount,1);
});

test("budget resume uses the follow-up operation’s explicit plan without changing its independent plan", async t => {
  const f = await fixture(t);
  const plan = await f.create([{text:"Verify"}]);
  f.store.enqueueAgentTask({operationId:"follow-up",agentId:f.agent.agentId,sessionId:f.sessionId,kind:"user",priority:10,
    text:"Verify the first plan",source:{type:"remote-client",executionPlanId:plan.planId}});
  f.store.claimAgentTask("follow-up");
  const other = await f.create([{text:"Other"}],{sourceOperationId:"follow-up",turnId:"follow-up"});
  const context = sessionToolTestContext(f.store,{sessionId:f.logicalId,providerBindingId:f.route.activeBinding.bindingId});
  const budget = new VerificationBudgetService({store:f.namedStore,workingDirectory:()=>"/tmp",
    run:async()=>{throw Object.assign(new Error("failed"),{code:1});}});
  await budget.setDefault(1);
  const request = {executionId:"verify:failed",developmentComplete:true,commands:[{file:"check",args:[]}]};
  assert.equal((await budget.execute(context,request)).budget.pauseReason,"budget");
  assert.equal((await f.checklists.read(f.task.id,{planId:plan.planId})).completedCount,0);
  await f.continuation.reconcile(plan.planId);
  f.store.updateAgentTask("follow-up",{status:"completed"});
  await budget.control(f.logicalId,{action:"extend",instructionId:f.logicalId,amount:1,resume:true},{requestId:"resume:first"});
  const resumed = f.store.getAgentTask((await f.repository.runtime(plan.planId)).operationId);
  assert.equal(resumed.source.executionPlanId,plan.planId);
  assert.equal((await f.repository.runtime(other.planId)).operationId,null);
  await f.mailbox.validateOperation(resumed);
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
