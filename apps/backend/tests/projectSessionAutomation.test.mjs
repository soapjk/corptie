import test from "node:test";
import assert from "node:assert/strict";
import { ProjectSessionAutomation } from "../src/application/projectSessionAutomation.mjs";
import { SessionCleanup } from "../src/application/sessionCleanup.mjs";

const mac={type:"user",id:"user:local-macos"}, phone={type:"user",id:"user:paired-device:phone"};
const id="session:one", projectId="project:one";

function fixture(automatic=true) {
  let now=0;
  const item={projectId,sessionId:id,workerSessionId:id,logicalSessionId:id,workspace:"tree",head:"123",
    branch:"task/1",revision:4,repositoryId:"repository",stamp:"a".repeat(64),automatic,intent:"completed"};
  const tree={worktreeId:"tree",headOid:"123",branchName:"task/1",path:"/work/one",dirty:false,mergedIntoMain:true};
  const settings={autoCleanupSessions:automatic,revision:4};
  const starts=[];
  const store={
    readProjectAutomationPage:async({cleanup})=>({items:cleanup?[{id,projectId,disposition:"complete"}]:[],next:null}),
    readSessionCleanupCandidates:async(_project,_targets,_cursor,intent)=>{
      assert.equal(intent,"completed");
      return [{...item}];
    },getProject:async()=>({sessionAutomation:settings})
  };
  const cleanup=new SessionCleanup({store,canEraseSelection:async()=>true,
    inspect:async()=>({status:"safe",blockers:[],risks:[],associatedSessionCount:1,artifacts:[],
      inspection:{status:"available",repositoryId:item.repositoryId,worktree:tree}}),
    startCleanSession:async(actor,requestId,value,plan,authenticate)=>{
      await authenticate();
      starts.push({actor,requestId,value});
      return {state:"succeeded"};
    }});
  const service=new ProjectSessionAutomation({cleanup,devices:()=>[mac.id,phone.id],now:()=>now});
  cleanup.automation=service;
  return {item,tree,settings,starts,service,cleanup,store,
    step:async minutes=>{now+=minutes*60_000;await service.tick();},
    check:(actor,targets=[])=>cleanup.handle("protection",{projectId,intent:"batch",targets},actor),
    clear:(actor,stamp)=>cleanup.handle("protection",{projectId,intent:"batch",targets:[{workerSessionId:id,logicalSessionId:id,stamp}]},actor)};
}

test("grace resets on a changed proof or Git checkout and requires fresh clearance from every device",async()=>{
  const f=fixture();
  await f.step(0);
  await f.step(10);
  f.item.stamp="b".repeat(64);
  await f.step(10);
  await f.step(10);
  assert.deepEqual((await f.check(mac)).items,[]);
  f.tree.dirty=true;
  await f.step(10);
  f.tree.dirty=false;
  await f.step(10);
  await f.step(10);
  await f.step(10);
  assert.equal((await f.check(mac)).items.length,0);
  await f.step(10);
  const [{stamp}]=(await f.check(mac)).items;
  await f.clear(mac,stamp);
  await f.clear(phone,"wrong-window");
  assert.equal(f.starts.length,0);
  await f.step(2);
  await f.clear(phone,stamp);
  assert.equal(f.starts.length,0);
  await Promise.all([f.clear(mac,stamp),f.clear(mac,stamp)]);
  await Promise.all([...f.service.pending]);
  assert.equal(f.starts.length,1);
  assert.equal(f.starts[0].actor.type,"project_cleanup");
  assert.equal((await f.check(mac)).notices[0].kind,"cleanup");
});

test("a draft, missing device, missed scan or changed checkout cannot promote a stale clearance",async()=>{
  const f=fixture();
  for (const minutes of [0,10,10,10]) await f.step(minutes);
  const [{stamp}]=(await f.check(mac)).items;
  await f.clear(mac,stamp);
  await f.check(mac);
  await f.clear(phone,stamp);
  assert.equal(f.starts.length,0);
  await f.step(20);
  await f.clear(mac,stamp);
  await f.clear(phone,stamp);
  assert.equal((await f.check(mac)).items.length,0);
  for (const minutes of [10,10,10]) await f.step(minutes);
  const [newItem]=(await f.check(mac)).items;
  f.tree.headOid="456";
  await f.clear(mac,newItem.stamp);
  await f.clear(phone,newItem.stamp);
  await Promise.all([...f.service.pending]);
  assert.equal(f.starts.length,0);
  await assert.rejects(f.check({type:"parent_session",id}),{code:"TASK_DELETE_FORBIDDEN"});
  await f.service.stop();
});

test("one two-minute host scan cannot overlap itself or trigger cleanup for a stalled task",async()=>{
  let count=0;
  const cleanup={store:{readProjectAutomationPage:()=>({items:[{id,projectId,disposition:"advance"}],next:null})}};
  const service=new ProjectSessionAutomation({cleanup,continuations:{
    advanceProjectTaskSession:async()=>{count++;return {state:"queued"};}
  }});
  await Promise.all([service.tick(),service.tick()]);
  assert.equal(count,1);
  assert.equal(service.windows.size,0);
  assert.equal(service.notices[0].kind,"advance");
  await service.stop();
});

test("manual completed cleanup shares grace, live Git checks and every device grant without enabling automatic deletion",async()=>{
  const f=fixture(false);
  const scope={projectId,intent:"completed"};
  const preview=async()=> (await f.cleanup.handle("preview",{...scope,verify:true},mac)).items[0];
  for (const n of [0,10,10]) await f.step(n);
  assert.equal((await preview()).reason,"CLEANUP_GRACE");
  await f.step(10);
  const other={projectId:"project:other",additionalProjectIds:[projectId],intent:"batch"};
  const [token]=(await f.cleanup.handle("protection",{...other,targets:[]},phone)).items;
  await f.clear(mac,token.stamp);
  assert.equal((await preview()).reason,"CLEANUP_DEVICE_PROTECTION");
  const target={logicalSessionId:id,workerSessionId:id,stamp:token.stamp};
  await f.cleanup.handle("protection",{...other,targets:[target]},phone);
  assert.equal(f.starts.length,0);
  const item=await preview();
  assert.equal(item.state,"eligible");
  const row={...f.item};
  f.store.enqueueSessionCleanup=async (actor,request,project,targets,intent)=>{
    assert.equal(intent,"completed");
    delete row.reason;
    return [row];
  };
  f.store.retainSessionCleanupItem=async(_actor,_request,_id,code)=>{row.reason=code;};
  const submit=async requestId=>{
    await f.cleanup.handle("submit",{...scope,requestId,targets:[{...target,stamp:item.stamp}]},mac);
    while (f.cleanup.pending.size) await new Promise(resolve=>setImmediate(resolve));
  };
  f.tree.dirty=true;
  await submit("changed-worktree");
  assert.equal(row.reason,"WORKSPACE_CHANGED");
  assert.equal(f.starts.length,0);
  f.tree.dirty=false;
  assert.equal((await preview()).reason,"CLEANUP_GRACE");
  for (const n of [10,10,10,10]) await f.step(n);
  const [fresh]=(await f.check(mac)).items;
  assert.notEqual(fresh.stamp,token.stamp);
  await f.clear(mac,fresh.stamp);
  await f.clear(phone,token.stamp);
  await submit("waiting-for-phone");
  assert.equal(row.reason,"CLEANUP_DEVICE_PROTECTION");
  assert.equal(f.starts.length,0);
  await f.clear(phone,fresh.stamp);
  await submit("manual-request");
  assert.equal(f.starts.length,1);
  assert.equal(f.starts[0].actor.id,mac.id);
  assert.equal(f.starts[0].value.intent,"completed");
  await f.service.stop();
});

test("draft pages cover all grouped projects without revoking earlier pages",async()=>{
  const f=fixture(false);
  for (const n of [0,10,10,10]) await f.step(n);
  const first=f.service.windows.get(id);
  for (let i=1; i<=500; i++) {
    const key="session:"+i;
    f.service.windows.set(key,{...first,id:key,projectId:"project:two",sessionId:key,stamp:"token-"+i,clearances:new Map()});
  }
  const scope={projectId,additionalProjectIds:["project:two"],intent:"batch",targets:[]};
  const page=await f.cleanup.handle("protection",scope,mac);
  assert.equal(page.items.length,500);
  assert.equal(page.items[0].automatic,false);
  assert.ok(page.next);
  await f.clear(mac,first.stamp);
  const last=await f.cleanup.handle("protection",{...scope,cursor:page.next},mac);
  assert.deepEqual(last.items.map(i=>i.workerSessionId),["session:500"]);
  assert.equal(last.next,null);
  assert.ok(first.clearances.has(mac.id));
  await f.service.stop();
});

test("batch inference stays off the two-minute advance path and groups sessions by project",async()=>{
  const gate=Promise.withResolvers();
  const calls=[];
  let advanced=0;
  const store={readProjectAutomationPage:async({cleanup})=>({items:cleanup ? [
    {projectId,id,disposition:"complete",needsReview:1},
    {projectId:"project:two",id:"session:other",disposition:"complete",needsReview:1},
    {projectId,id:"session:two",disposition:"complete",needsReview:1}
  ] : [{projectId,id:"session:advance",disposition:"advance"}]})};
  let now=0;
  const service=new ProjectSessionAutomation({cleanup:{store},now:()=>now,
    review:async groups=>{
      calls.push([...groups]);
      await gate.promise;
    },continuations:{advanceProjectTaskSession:async()=>{advanced++;return {state:"queued"};}}});
  await service.tick();
  now+=2*60_000;
  await service.tick();
  now+=8*60_000;
  await service.tick();
  assert.deepEqual(calls,[[[projectId,[id,"session:two"]],["project:two",["session:other"]]]]);
  assert.equal(advanced,1);
  assert.equal(service.windows.size,0);
  gate.resolve();
  await service.stop();
});
