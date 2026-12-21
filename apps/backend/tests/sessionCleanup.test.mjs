import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { SessionCleanup, safePlanReason } from "../src/application/sessionCleanup.mjs";
import { createSessionErasure } from "../src/application/sessionErasureService.mjs";

const actor = {type:"user",id:"user:local-macos"};
const projectId = "project";
const requestId = "test-batch";
const row = (i) => ({projectId,taskId:"task:"+i,logicalSessionId:"logical:"+i,sessionId:"session:"+i,stamp:"b".repeat(64)});
const target = ({taskId,logicalSessionId,stamp}) => ({taskId,logicalSessionId,stamp});
const safe = {status:"safe",artifacts:[],associatedSessionCount:1,risks:[],blockers:[],inspection:{status:"none"}};

test("quick cleanup refuses extra options, duplicated targets and indirect callers", async () => {
  const api = new SessionCleanup({store:{}});
  const input = {projectId,requestId,targets:[target(row(1))]};
  for (const change of [{force:true},{stopRunning:true},{deleteAssociatedTasks:true},{artifactDisposition:"delete"},
      {targets:[]},{targets:[...input.targets,...input.targets]},{targets:[{...input.targets[0],path:"/tmp"}]}]) {
    await assert.rejects(api.handle("submit",{...input,...change},actor),{code:"CLEANUP_INVALID_SCOPE"});
  }
  await assert.rejects(api.handle("submit",input,{type:"parent_session",id:"logical:parent"}),{code:"TASK_DELETE_FORBIDDEN"});
  assert.equal(safePlanReason({...safe,artifacts:[{}]}),"ARTIFACT_ATTACHED");
  assert.equal(safePlanReason({...safe,childTaskIds:["child"]}),"RELATED_SESSIONS");
  assert.equal(safePlanReason({...safe,associatedSessionCount:2}),"RELATED_SESSIONS");
  assert.equal(safePlanReason({...safe,inspection:{status:"unavailable"}}),"WORKTREE_UNAVAILABLE");
  assert.equal(safePlanReason({...safe,parentTaskId:"parent",inspection:{status:"available",worktree:{mergedIntoMain:true}}}),
    "NOT_DELIVERED_TO_PARENT");
});

test("mixed batch is fixed, bounded and independent; a changing task is retained", async () => {
  const rows = Array.from({length:20}, (_,i) => row(i));
  const store = {
    enqueueSessionCleanup: () => rows, readSessionCleanupBatch: () => rows,
    readSessionCleanupCandidates: (_, [item]) => [item === rows[19] ? {...item,stamp:"changed"} : item],
    retainSessionCleanupItem: (_,__,id,reason) => { rows.find(row => row.taskId === id).reason=reason; }
  };
  let concurrent=0,peak=0;
  const api = new SessionCleanup({store, inspect:async id => {
    peak=Math.max(peak,++concurrent);
    await delay(1);
    concurrent--;
    return ["task:17","task:18"].includes(id) ? {...safe,risks:[{code:"NOT_MERGED_INTO_MAIN"}]} : safe;
  }, startCleanSession:async (_actor,_request,item) => {
    item.operationId=item.taskId;
    item.operationState="succeeded";
  }});
  const input = {projectId,requestId,targets:rows.map(target)};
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
  assert.deepEqual(retained,[[paired,requestId,"task:1","DEVICE_AUTH_CHANGED"]]);
});

test("a busy foreground pauses history outside the writer and resumes from its cursor",async()=>{
  const idle=Promise.withResolvers(), waiting=Promise.withResolvers();
  const calls=[];
  const erasure=createSessionErasure({store:{
    readSessionErasure:sessionId=>({sessionId,historyPage:1}),
    waitForSessionCleanupWindow:()=>{waiting.resolve();return idle.promise;},
    drainSessionErasurePage:id=>{calls.push(id);return {sessionId:id,threads:[]};},
    advanceSessionErasure:()=>{}
  }});
  const job=erasure.erase("test");
  await waiting.promise;
  assert.deepEqual(calls,[]);
  idle.resolve();
  await job;
  assert.deepEqual(calls,["test"]);
});

test("erasure serializes pages across sessions and reduces the next page after a slow write",async()=>{
  const calls=[];
  let active=0;
  const erasure = createSessionErasure({store:{
    readSessionErasure:sessionId=>({sessionId,historyPage:0}),
    async drainSessionErasurePage(id,limit) {
      assert.equal(active++,0);
      calls.push([id,limit]);
      if(calls.length===1) await delay(28);
      active--;
      return {sessionId:id,threads:[],historyPage:calls.length<=2 ? 1 : null};
    },
    advanceSessionErasure:()=>{}
  }});
  await Promise.all([erasure.erase("a"),erasure.erase("b")]);
  assert.deepEqual(calls.map(c=>c[0]),["a","b","a","b"]);
  assert.deepEqual(calls.slice(0,2),[["a",32],["b",16]]);
});
