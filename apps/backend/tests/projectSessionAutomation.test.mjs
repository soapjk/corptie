import test from "node:test";
import assert from "node:assert/strict";
import { ProjectSessionAutomation } from "../src/application/projectSessionAutomation.mjs";
import { SessionCleanup } from "../src/application/sessionCleanup.mjs";

const mac={type:"user",id:"user:local-macos"}, phone={type:"user",id:"user:paired-device:phone"};
const id="session:one", projectId="project:one";

function fixture() {
  let now=0;
  const item={projectId,sessionId:id,workerSessionId:id,logicalSessionId:id,workspace:"tree",head:"123",
    branch:"task/1",revision:4,repositoryId:"repository",proof:"one",intent:"batch"};
  const tree={worktreeId:"tree",headOid:"123",branchName:"task/1",path:"/work/one",mergedIntoMain:true};
  const settings={autoCleanupSessions:true,revision:4};
  const starts=[];
  const store={
    readProjectAutomationPage:async({cleanup})=>({items:cleanup?[{id,projectId,disposition:"complete"}]:[],next:null}),
    readAutomaticCleanupCandidate:async()=>({...item}),getProject:async()=>({sessionAutomation:settings})
  };
  const cleanup=new SessionCleanup({store,
    inspect:async()=>({status:"safe",blockers:[],risks:[],associatedSessionCount:1,artifacts:[],
      inspection:{status:"available",repositoryId:item.repositoryId,worktree:tree}}),
    startCleanSession:async(actor,requestId,value,plan,authenticate)=>{
      await authenticate();
      starts.push({actor,requestId,value});
      return {state:"succeeded"};
    }});
  const service=new ProjectSessionAutomation({cleanup,devices:()=>[mac.id,phone.id],now:()=>now});
  cleanup.automation=service;
  return {item,tree,settings,starts,service,
    step:async minutes=>{now+=minutes*60_000;await service.tick();},
    check:(actor,targets=[])=>cleanup.handle("protection",{projectId,intent:"batch",targets},actor),
    clear:(actor,stamp)=>cleanup.handle("protection",{projectId,intent:"batch",targets:[{workerSessionId:id,logicalSessionId:id,stamp}]},actor)};
}

test("grace resets on a changed proof or Git checkout and requires fresh clearance from every device",async()=>{
  const f=fixture();
  await f.step(0);
  await f.step(10);
  f.item.proof="new-turn";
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
