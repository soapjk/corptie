import test from "node:test";
import assert from "node:assert/strict";
import { ProjectSessionAutomation } from "../src/application/projectSessionAutomation.mjs";
import { SessionCleanup } from "../src/application/sessionCleanup.mjs";

const mac={type:"user",id:"user:local-macos"}, phone={type:"user",id:"user:paired-device:phone"};
const id="session:one", projectId="project:one";

function fixture(automatic=true) {
  let now=0;
  const projectGitBinding={projectId,repositoryId:"repository",worktreeId:"maintenance",branchName:"main",revision:2,status:"ready"};
  const item={projectId,sessionId:id,workerSessionId:id,logicalSessionId:id,workspace:"tree",lastActivityAt:0,recommendCleanup:true,
    projectGitBinding,revision:4,repositoryId:"repository",stamp:"a".repeat(64),automatic,intent:"completed"};
  const tree={worktreeId:"tree",headOid:"123",branchName:"task/1",path:"/work/one",dirty:false,mergedIntoMain:true,
    projectGitBinding:{...projectGitBinding}};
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

test("grace follows the last activity while Git changes invalidate the approval of every device",async()=>{
  const f=fixture();
  await f.step(0);
  await f.step(10);
  f.item.stamp="b".repeat(64);
  f.item.lastActivityAt=20*60_000;
  await f.step(10);
  await f.step(10);
  assert.deepEqual((await f.check(mac)).items,[]);
  f.tree.dirty=true;
  await f.step(10);
  assert.equal(f.service.windows.size,0);
  f.tree.dirty=false;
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
  const [newItem]=(await f.check(mac)).items;
  assert.notEqual(newItem.stamp,stamp);
  assert.equal(f.starts.length,0);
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
  const [item]=(await f.cleanup.handle("preview",{...scope,includeManual:true},mac)).items;
  assert.equal(item.state,"eligible");
  assert.equal(item.recommendCleanup,true);
  assert.ok(item.stamp);
  const row={...f.item};
  f.store.enqueueSessionCleanup=async (actor,request,project,targets,intent)=>{
    assert.equal(intent,"completed");
    row.stamp=targets[0].stamp;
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
  assert.equal((await preview()).reason,"CLEANUP_DEVICE_PROTECTION");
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

test("startup reviews once without advancing tasks and both clients read the prepared result while auto is off",async t=>{
  const f=fixture(false);
  f.item.lastActivityAt=-60*60_000;
  f.item.reason="CLEANUP_PENDING_REVIEW";
  f.item.recommendCleanup=false;
  const review=Promise.withResolvers(), calls=[], scans=[];
  t.after(()=>{ review.resolve(); return f.service.stop(); });
  let inspections=0;
  const inspect=f.cleanup.deletion.inspect;
  f.cleanup.deletion.inspect=async(...args)=>{ inspections++; return inspect(...args); };
  f.service.review=async projects=>{
    calls.push([...projects]);
    await review.promise;
    delete f.item.reason;
    f.item.recommendCleanup=true;
  };
  f.store.readProjectAutomationPage=async({advance,cleanup})=>{
    scans.push({advance,cleanup});
    return {items:cleanup ? [{id,projectId,needsReview:!f.item.recommendCleanup,disposition:"complete"}] : []};
  };
  const scope={projectId,intent:"completed"};
  const page=async actor=> (await f.cleanup.handle("preview",{...scope,includeManual:true},actor)).items[0];
  const target={workerSessionId:id,logicalSessionId:id};
  const verify=async()=> (await f.cleanup.handle("preview",{...scope,verify:true,targets:[target]},mac)).items[0];
  assert.equal((await page(mac)).stamp,null);
  assert.equal((await verify()).reason,"CLEANUP_PENDING_REVIEW");
  assert.deepEqual(calls,[]);
  f.service.start();
  f.service.start();
  await Promise.all([...f.service.pending]);
  assert.deepEqual(scans,[{advance:false,cleanup:true}]);
  assert.equal((await page(phone)).reviewing,undefined);
  assert.equal((await verify()).reviewing,undefined);
  assert.deepEqual(calls,[[[projectId,[id]]]]);
  assert.equal(inspections,0);
  review.resolve();
  await Promise.all([...f.service.pending]);
  assert.equal(inspections,1);
  const verified=await page(phone);
  assert.equal(verified.reason,"CLEANUP_DEVICE_PROTECTION");
  assert.equal(verified.recommendCleanup,true);
  assert.ok(verified.protectionStamp);
  const confirm=(actor,stamp)=>f.cleanup.handle("protection",{...scope,targets:[{...target,stamp}]},actor);
  assert.deepEqual((await confirm(mac,verified.protectionStamp)).items,[]);
  assert.deepEqual((await confirm(phone,"wrong-device-token")).items,[]);
  const [grant]=(await confirm(phone,verified.protectionStamp)).items;
  assert.equal(grant.state,"eligible");
  for (const actor of [mac,phone,mac]) assert.equal((await page(actor)).stamp,grant.stamp);
  assert.notEqual(grant.stamp,f.item.stamp);
  assert.equal(inspections,1);
  assert.equal(f.starts.length,0);
  await f.step(2);
  assert.equal(inspections,1);
  await f.step(8);
  assert.equal(inspections,2);
  assert.equal(calls.length,1);
  assert.equal((await page(mac)).reason,"CLEANUP_DEVICE_PROTECTION");
  f.tree.branchName="task/another";
  const moved=await verify();
  assert.notEqual(moved.protectionStamp,verified.protectionStamp);
  assert.deepEqual((await confirm(mac,verified.protectionStamp)).items,[]);
  f.tree.projectGitBinding.revision++;
  assert.equal((await verify()).reason,"WORKSPACE_CHANGED");
  assert.equal(f.service.windows.size,0);
});

test("stale or expired prepared checkouts cannot supply a selection even with a matching title",async t=>{
  const f=fixture(false);
  t.after(()=>f.service.stop());
  f.item.lastActivityAt=-60*60_000;
  await f.service.tick();
  const w=f.service.windows.get(id);
  await f.clear(mac,w.stamp);
  await f.clear(phone,w.stamp);
  const page=async()=> (await f.cleanup.handle("preview",{projectId,intent:"completed",includeManual:true},mac)).items[0];
  assert.equal((await page()).stamp,w.selection);
  f.item.stamp="b".repeat(64);
  assert.equal((await page()).stamp,null);
  f.item.stamp=w.proof;
  w.checkedAt-=13*60_000;
  const expired=await page();
  assert.equal(expired.stamp,null);
  assert.equal(expired.protectionStamp,undefined);
  assert.equal(f.starts.length,0);
});

test("manual selection before a review needs all grants and never broadens automatic cleanup",async t=>{
  const f=fixture();
  Object.assign(f.item,{lastActivityAt:-60*60_000,automatic:false,needsReview:true,recommendCleanup:false});
  const scope={projectId,intent:"completed"}, target={workerSessionId:id,logicalSessionId:id};
  const page={...scope,includeManual:true};
  const verify=async ()=>(await f.cleanup.handle("preview",{...page,targets:[target],verify:true},mac)).items[0];
  for (const invalid of [{...page,intent:"batch"},{...page,targets:[target]},{...page,verify:true}])
    await assert.rejects(f.cleanup.handle("preview",invalid,mac),{code:"CLEANUP_INVALID_SCOPE"});
  await assert.rejects(f.cleanup.handle("preview",{...page,verify:true,targets:[{...target,stamp:"made-up"}]},mac),
    {code:"CLEANUP_INVALID_SCOPE"});
  let inspections=0;
  const inspect=f.cleanup.deletion.inspect;
  f.cleanup.deletion.inspect=async(...args)=>{ inspections++; return inspect(...args); };
  const review=Promise.withResolvers();
  t.after(()=>{ review.resolve(); return f.service.stop(); });
  f.store.readProjectAutomationPage=async()=>({items:[{id,projectId,needsReview:1,disposition:"complete"}]});
  f.service.review=async()=>{
    await review.promise;
    Object.assign(f.item,{needsReview:false,recommendCleanup:true,automatic:true});
  };
  const open=async()=> (await f.cleanup.handle("preview",page,mac)).items[0];
  const initial=await open();
  assert.equal(initial.reviewing,undefined);
  assert.equal(initial.stamp,null);
  assert.equal(inspections,0);
  await f.service.tick();
  const checked=await verify();
  assert.equal(checked.reason,"CLEANUP_DEVICE_PROTECTION");
  const protection={...scope,targets:[{...target,stamp:checked.protectionStamp}]};
  assert.deepEqual((await f.cleanup.handle("protection",protection,mac)).items,[]);
  await f.clear(phone,checked.protectionStamp);
  const [grant]=(await f.cleanup.handle("protection",protection,mac)).items;
  assert.equal(grant.state,"eligible");
  assert.equal(checked.recommendCleanup,false);
  assert.equal(inspections,1);
  assert.equal(f.service.windows.get(id).automatic,false);
  assert.equal(f.starts.length,0);
  await f.check(phone);
  assert.equal((await verify()).reason,"CLEANUP_DEVICE_PROTECTION");
  await f.clear(phone,checked.protectionStamp);
  review.resolve();
  await Promise.all([...f.service.pending]);
  assert.equal(f.service.windows.get(id).automatic,true);
  const tagged=await open();
  assert.equal(tagged.recommendCleanup,true);
  assert.equal(tagged.stamp,grant.stamp);
  assert.equal(tagged.reviewing,undefined);
  f.tree.dirty=true;
  const dirty=await verify();
  assert.equal(dirty.state,"retained");
  assert.equal(dirty.stamp,null);
  assert.equal(f.starts.length,0);
});

test("manual draft acknowledgement never schedules deletion and auto review does not wait for the next scan",async()=>{
  const f=fixture();
  f.item.lastActivityAt=-60*60_000;
  f.store.readProjectAutomationPage=async()=>({items:[{id,projectId,needsReview:1,disposition:"complete"}]});
  f.service.review=async()=>{};
  await f.service.tick();
  await Promise.all([...f.service.pending]);
  const [{stamp}]=(await f.check(mac)).items;
  const input={projectId,intent:"completed",targets:[{workerSessionId:id,logicalSessionId:id,stamp}]};
  await f.cleanup.handle("protection",input,phone);
  const result=await f.cleanup.handle("protection",input,mac);
  assert.equal(result.items[0].state,"eligible");
  const [manual]=(await f.cleanup.handle("preview",{projectId,intent:"completed",includeManual:true},phone)).items;
  assert.equal(manual.recommendCleanup,true);
  assert.equal(manual.stamp,result.items[0].stamp);
  assert.equal(f.service.removing,0);
  assert.equal(f.starts.length,0);
  await f.clear(mac,stamp);
  await Promise.all([...f.service.pending]);
  assert.equal(f.starts.length,1);
  assert.equal(f.starts[0].actor.proof,manual.stamp);
  await f.service.stop();
});

test("a scheduled scan reads recommended sessions in bounded batches and skips the model for tagged rows",async t=>{
  const f=fixture(false);
  t.after(()=>f.service.stop());
  const sizes=[];
  const candidates=Array.from({length:130},(_,i)=>({id:"session:"+i,projectId,disposition:"complete",needsReview:0}));
  f.store.readProjectAutomationPage=async({cursor})=>{
    const start=Number(cursor);
    return {items:candidates.slice(start,start+64),next:start+64<candidates.length ? String(start+64) : null};
  };
  f.store.readSessionCleanupCandidates=async(project,targets,cursor,intent)=>{
    assert.equal(project,projectId);
    assert.equal(intent,"completed");
    sizes.push(targets.length);
    return targets.map(({workerSessionId})=>({...f.item,workerSessionId,sessionId:workerSessionId,logicalSessionId:workerSessionId}));
  };
  let reviews=0;
  f.service.review=async()=>{ reviews++; };
  await f.service.tick();
  assert.deepEqual(sizes,[64,64,2]);
  assert.equal(f.service.windows.size,130);
  assert.equal(reviews,0);
  assert.equal(f.starts.length,0);
});

test("a missing model result stays unselected and opening the sheet never starts an evaluation",async()=>{
  const f=fixture(false);
  let count=0;
  f.item.reason="CLEANUP_PENDING_REVIEW";
  f.service.review=async()=>{count++;};
  f.store.readProjectAutomationPage=async()=>({items:[{id,projectId,needsReview:1,disposition:"complete"}]});
  const scope={projectId,intent:"completed"};
  await f.cleanup.handle("preview",scope,mac);
  assert.equal(count,0);
  await f.service.tick();
  await Promise.all([...f.service.pending]);
  const r=await f.cleanup.handle("preview",{...scope,targets:[{workerSessionId:id,logicalSessionId:id}],verify:true},mac);
  assert.equal(r.items[0].reason,"CLEANUP_PENDING_REVIEW");
  assert.equal(r.items[0].reviewing,undefined);
  assert.equal(r.items[0].stamp,null);
  assert.equal(count,1);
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
