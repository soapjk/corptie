import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { SessionCleanup, safePlanReason } from "../src/application/sessionCleanup.mjs";
import { createSessionErasure } from "../src/application/sessionErasureService.mjs";

const actor = {type:"user",id:"user:local-macos"};
const projectId = "project";
const requestId = "test-batch";
const row = (i) => ({projectId,workerSessionId:"logical:"+i,logicalSessionId:"logical:"+i,sessionId:"session:"+i,stamp:"b".repeat(64)});
const target = ({workerSessionId,logicalSessionId,stamp}) => ({workerSessionId,logicalSessionId,stamp});
const safe = {status:"safe",artifacts:[],associatedSessionCount:1,risks:[],blockers:[],inspection:{status:"none"}};

test("quick cleanup refuses extra options, duplicated targets and indirect callers", async () => {
  const api = new SessionCleanup({store:{}});
  const input = {intent:"batch",projectId,requestId,targets:[target(row(1))]};
  for (const change of [{intent:undefined},{intent:"single",targets:[target(row(1)),target(row(2))]},{force:true},{stopRunning:true},{deleteAssociatedWorkerSessions:true},{artifactDisposition:"delete"},
      {targets:[{...input.targets[0],logicalSessionId:"session:other"}]},{targets:[]},{targets:[...input.targets,...input.targets]},{targets:[{...input.targets[0],path:"/tmp"}]}]) {
    await assert.rejects(api.handle("submit",{...input,...change},actor),{code:"CLEANUP_INVALID_SCOPE"});
  }
  await assert.rejects(api.handle("preview",{intent:"single",projectId,verify:true},actor),{code:"CLEANUP_INVALID_SCOPE"});
  await assert.rejects(api.handle("preview",{intent:"single",projectId,targets:[{workerSessionId:"logical:1",logicalSessionId:"logical:1"}]},actor),
    {code:"CLEANUP_INVALID_SCOPE"});
  await assert.rejects(api.handle("submit",input,{type:"parent_session",id:"logical:parent"}),{code:"TASK_DELETE_FORBIDDEN"});
  await assert.rejects(api.handle("preview",{projectId,intent:"batch",verify:true,targets:[{workerSessionId:"logical:1",logicalSessionId:"logical:1"}]},actor),
    {code:"UPDATE_REQUIRED",target:"client",feature:"sessions.cleanup"});
  for (const status of ["none","removed","retired"]) {
    const plan={...safe,inspection:{status}};
    assert.equal(safePlanReason(plan,{intent:"batch"}),null);
    assert.equal(safePlanReason(plan,{intent:"completed"}),"WORKTREE_UNAVAILABLE");
  }
  assert.equal(safePlanReason({...safe,artifacts:[{}]}),"ARTIFACT_ATTACHED");
  assert.equal(safePlanReason({...safe,childWorkerSessionIds:["child"]}),"RELATED_SESSIONS");
  assert.equal(safePlanReason({...safe,associatedSessionCount:2}),"RELATED_SESSIONS");
  assert.equal(safePlanReason({...safe,inspection:{status:"unavailable"}}),"WORKTREE_UNAVAILABLE");
  assert.equal(safePlanReason({...safe,parentWorkerSessionId:"parent",inspection:{status:"available",worktree:{mergedIntoMain:true}}}),
    "NOT_DELIVERED_TO_PARENT");
});

test("completed preview preserves store timeouts and stops on revoked access",async()=>{
  const item={...row(1),intent:"completed"};
  const {workerSessionId,logicalSessionId}=item;
  const scope={intent:"completed",projectId};
  const timeout=Object.assign(new Error("read expired"),{code:"STORE_READ_TIMEOUT",statusCode:503});
  const api=new SessionCleanup({store:{readSessionCleanupCandidates:()=>{throw timeout;}}});
  await assert.rejects(api.handle("preview",scope,actor),{code:"STORE_READ_TIMEOUT",statusCode:503});
  api.store.readSessionCleanupCandidates=()=>[item];
  const verify={...scope,verify:true,targets:[{workerSessionId,logicalSessionId}]};
  api.deletion.inspect=async()=>assert.fail("preview must not inspect Git");
  const {items}=await api.handle("preview",verify,actor);
  assert.equal(items[0].state,"retained");
  assert.equal(items[0].reason,"CLEANUP_PENDING_INSPECTION");
  assert.equal(items[0].stamp,null);
  let calls=0;
  await assert.rejects(api.handle("preview",verify,actor,()=>{
    if (++calls===2) throw Object.assign(new Error("revoked"),{code:"TASK_DELETE_FORBIDDEN",statusCode:403});
  }),{code:"TASK_DELETE_FORBIDDEN",statusCode:403});
});

test("single deletion never expands to a different checkout, projection or child", () => {
  const single = {...row(1),intent:"single",shadows:[row(2)],shared:true};
  const plan = {...safe,sharedWorktree:true,sessionIds:[row(2).sessionId,row(1).sessionId],associatedSessionCount:2};
  assert.equal(safePlanReason(plan,single),null);
  assert.equal(safePlanReason(plan,{...single,intent:"batch"}),"RELATED_SESSIONS");
  assert.equal(safePlanReason({...plan,sessionIds:[row(1).sessionId,row(3).sessionId]},single),"CLEANUP_SCOPE_CHANGED");
  assert.equal(safePlanReason({...plan,worktree:{path:"/shared"}},single),"CLEANUP_SCOPE_CHANGED");
  assert.equal(safePlanReason({...plan,childWorkerSessionIds:["session:child"]},single),"RELATED_SESSIONS");
  for (const code of ["UNCOMMITTED_CHANGES","NOT_MERGED_INTO_MAIN","UNTRACKED_FILES"])
    assert.equal(safePlanReason({...plan,risks:[{code}]},single),code);
});

test("single selection during undo skips Git but submission always checks for code loss",async()=>{
  const item={...row(1),intent:"single",shadows:[]};
  const scope={intent:"single",projectId};
  let inspections=0;
  const api=new SessionCleanup({store:{
    readSessionCleanupCandidates:()=>[item],enqueueSessionCleanup:()=>[item],readSessionCleanupBatch:()=>[item],
    retainSessionCleanupItem:(_,__,id,reason)=>{assert.equal(id,item.workerSessionId);item.reason=reason;}
  },inspect:async()=>{inspections++;return {...safe,risks:[{code:"UNCOMMITTED_CHANGES"}]};},startCleanSession:assert.fail});
  const {workerSessionId,logicalSessionId}=item;
  const {items}=await api.handle("preview",{...scope,verify:false,targets:[{workerSessionId,logicalSessionId}]},actor);
  assert.equal(inspections,0);
  assert.equal(items[0].state,"eligible");
  await api.handle("submit",{...scope,requestId,targets:[target(items[0])]},actor);
  for(let n=0;n<100 && api.pending.size;n++) await delay(5);
  const result=await api.handle("status",requestId,actor);
  assert.equal(result.items[0].reason,"UNCOMMITTED_CHANGES");
  assert.equal(inspections,1);
});

test("mixed batch is fixed, bounded and independent; a changing task is retained", async () => {
  const rows = Array.from({length:20}, (_,i) => row(i));
  const store = {
    enqueueSessionCleanup: () => rows, readSessionCleanupBatch: () => rows,
    readSessionCleanupCandidates: (_, [item]) => [item === rows[19] ? {...item,stamp:"changed"} : item],
    retainSessionCleanupItem: (_,__,id,reason) => { rows.find(row => row.workerSessionId === id).reason=reason; }
  };
  let concurrent=0,peak=0;
  const api = new SessionCleanup({store, inspect:async id => {
    peak=Math.max(peak,++concurrent);
    await delay(1);
    concurrent--;
    return ["logical:17","logical:18"].includes(id) ? {...safe,risks:[{code:"NOT_MERGED_INTO_MAIN"}]} : safe;
  }, startCleanSession:async (_actor,_request,item) => {
    item.operationId=item.workerSessionId;
    item.operationState="succeeded";
  }});
  const input = {intent:"batch",projectId,requestId,targets:rows.map(target)};
  const receipt = await api.handle("submit",input,actor);
  assert.equal(receipt.finished,false);
  for(let n=0;n<100 && api.pending.size;n++) await delay(5);
  const result = await api.handle("status",requestId,actor);
  assert.equal(result.finished,true);
  assert.equal(result.items.filter(item=>item.state==="deleted").length,17);
  assert.deepEqual(result.items.slice(17).map(item=>item.reason),
    ["NOT_MERGED_INTO_MAIN","NOT_MERGED_INTO_MAIN","CLEANUP_SCOPE_CHANGED"]);
  assert.equal(peak,2);
});

test("restart resumes only local unclaimed requests and rechecks device permission",async()=>{
  const paired = "user:paired-device:a";
  const retained = [];
  const api = new SessionCleanup({store:{
    listPendingSessionCleanups:()=>[{actorId:paired,requestId}],
    readSessionCleanupBatch:()=>[row(1)],
    retainSessionCleanupItem: (...args)=>retained.push(args)
  }});
  await api.resume();
  assert.deepEqual(retained,[[paired,requestId,"logical:1","DEVICE_AUTH_CHANGED"]]);
});

test("idle waits for quick cleanup do not block conversation clear or creation rollback", {timeout:3000},async()=>{
  const idle=Promise.withResolvers(), waiting=Promise.withResolvers();
  const calls=[];
  const erasure=createSessionErasure({store:{
    readSessionErasure:sessionId=>({sessionId,historyPage:1,cleanupOperationId:sessionId==="test"?"quick:1":null}),
    waitForSessionCleanupWindow:()=>{waiting.resolve();return idle.promise;},
    drainSessionErasurePage:(id,limit,background)=>{
      calls.push([id,limit,background]);
      return {sessionId:id,threads:[],cleanupOperationId:background?"quick:1":null};
    },
    advanceSessionErasure:()=>{}
  }});
  const job=erasure.erase("test");
  await waiting.promise;
  assert.deepEqual(calls,[]);
  await erasure.erase("clear",{source:"conversation-clear"});
  await erasure.drain({sessionId:"rollback",historyPage:0,threads:[]},{});
  assert.deepEqual(calls,[["clear",128,false],["rollback",128,false]]);
  idle.resolve();
  await job;
  assert.deepEqual(calls.at(-1),["test",32,true]);
});

test("a recovered cleanup never looks up a replacement when its exact job is absent or mismatched",async()=>{
  for (const job of [null, {sessionId:"target",cleanupOperationId:"other",threads:[]}]) {
    const erasure=createSessionErasure({store:{readSessionErasure:()=>job}});
    await assert.rejects(erasure.erase("target",{cleanupOperationId:"expected",resumeHistory:true},
      {referenceFor:()=>assert.fail("cannot retarget a previous operation")}),{code:"CLEANUP_SCOPE_CHANGED"});
  }
});

test("erasure serializes pages across sessions and reduces the next page after a slow write",async()=>{
  const calls=[];
  let active=0;
  const erasure = createSessionErasure({store:{
    readSessionErasure:sessionId=>({sessionId,historyPage:0,cleanupOperationId:"quick:"+sessionId}),
    async drainSessionErasurePage(id,limit) {
      assert.equal(active++,0);
      calls.push([id,limit]);
      if(calls.length===1) await delay(28);
      active--;
      return {sessionId:id,threads:[],cleanupOperationId:"quick:"+id,historyPage:calls.length<=2 ? 1 : null};
    },
    advanceSessionErasure:()=>{}
  }});
  await Promise.all([erasure.erase("a"),erasure.erase("b")]);
  assert.deepEqual(calls.map(c=>c[0]),["a","b","a","b"]);
  assert.deepEqual(calls.slice(0,2),[["a",32],["b",16]]);
});

test("erasure refuses a different worker before touching provider or coordination state", async () => {
  const store={readSessionErasure:()=>null,getSession:()=>({workerSessionId:"session:other",logicalSessionId:"session:other"})};
  const erasure=createSessionErasure({store});
  await assert.rejects(erasure.erase("public",{workerSessionId:"session:owner"},{
    referenceFor:()=>({sessionId:"public",logicalSessionId:"session:other"}),coordinationRequests:{cancelForMain:assert.fail}
  }),{code:"CLEANUP_SCOPE_CHANGED"});
});

test("a rolled-back checkpoint retries only the write, never the Provider or resource deletion", async()=>{
  const job={sessionId:"one",historyPage:0,threads:[{providerId:"test",providerSessionId:"native"}]};
  let pages=0,provider=0,threads=0,reclaim=0,finishes=0;
  const rollback=()=>{throw Object.assign(new Error("rolled back"),{code:"STORE_WRITE_NOT_COMMITTED"});};
  const store={
    drainSessionErasurePage(){
      assert.deepEqual({provider,reclaim},{provider:1,reclaim:1});
      if(!pages++)rollback();
      return {...job,historyPage:null};
    },
    advanceSessionErasure(id,target){
      assert.equal(id,job.sessionId);
      if(target!=="complete"){if(!threads++)rollback();return;}
      if(!finishes++)rollback();
      if(finishes===2)return {pendingReceipts:true};
    }
  };
  const service=createSessionErasure({store,registry:{invoke(){provider++;}},
    resources:{reclaimSession(){reclaim++;}}});
  assert.equal((await service.drain(job)).deleted,true);
  assert.deepEqual({pages,provider,threads,reclaim,finishes},{pages:2,provider:1,threads:2,reclaim:1,finishes:3});
});

test("uncertain or permanently failing checkpoints stop before reporting deletion success", async()=>{
  for (const [code,expected] of [["STORE_WRITE_TIMEOUT",1],["STORE_WRITE_NOT_COMMITTED",4]]) {
    let calls=0;
    const service=createSessionErasure({store:{advanceSessionErasure(){
      calls++;throw Object.assign(new Error(code),{code});
    }}});
    await assert.rejects(service.drain({sessionId:"one",threads:[]}),{code});
    assert.equal(calls,expected);
  }
});

test("a changed erasure owner stops history removal before the next page", async () => {
  const job={sessionId:"public",logicalSessionId:"session:owner",workerSessionId:"session:owner",historyPage:1};
  const store={drainSessionErasurePage:()=>({...job,logicalSessionId:"session:other",historyPage:null,threads:[]})};
  await assert.rejects(createSessionErasure({store}).drain(job),{code:"CLEANUP_SCOPE_CHANGED"});
});
