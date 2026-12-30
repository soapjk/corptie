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
  const tree={worktreeId:"tree",headOid:"123",branchName:"task/1",path:"/work/one",dirty:false,mergedIntoMain:true,pendingIntegration:false,behindMain:3,
    projectGitBinding:{...projectGitBinding}};
  const settings={autoCleanupSessions:automatic,revision:4};
  const starts=[];
  const store={
    readProjectAutomationPage:async({cleanup})=>({items:cleanup?[{id,projectId,action:"cleanup"}]:[],next:null}),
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
  const service=new ProjectSessionAutomation({cleanup,now:()=>now});
  cleanup.automation=service;
  return {item,tree,settings,starts,service,cleanup,store,
    step:async minutes=>{now+=minutes*60_000;await service.tick();},
    page:async(actor=mac)=> (await cleanup.handle("preview",{projectId,intent:"completed",includeManual:true},actor)).items[0],
    notices:async(actor=mac)=> (await cleanup.handle("notices",{projectId},actor)).notices};
}

test("host cleans up after 30 minutes of inactivity without clients and publishes a read-only notice",async t=>{
  const f=fixture();
  t.after(()=>f.service.stop());
  await f.step(0);
  assert.equal((await f.page()).reason,"CLEANUP_GRACE");
  await f.step(10);
  f.item.stamp="b".repeat(64);
  f.item.lastActivityAt=20*60_000;
  for (const n of [10,10,10]) await f.step(n);
  assert.equal(f.starts.length,0);
  await f.step(10);
  assert.equal(f.starts.length,1);
  assert.equal(f.starts[0].actor.type,"project_cleanup");
  assert.equal(f.starts[0].actor.workerSessionId,id);
  assert.equal(f.starts[0].value.intent,"completed");
  assert.equal(f.starts[0].actor.proof,f.item.stamp);
  const notices=await f.notices(mac);
  assert.equal(notices[0].kind,"cleanup");
  assert.deepEqual(await f.notices(phone),notices);
  assert.deepEqual((await f.cleanup.handle("notices",{projectId:"other"},phone)).notices,[]);
  await assert.rejects(f.cleanup.handle("notices",{projectId,targets:[]},mac),{code:"CLEANUP_INVALID_SCOPE"});
  await assert.rejects(f.notices({type:"parent_session",id}),{code:"TASK_DELETE_FORBIDDEN"});
  await assert.rejects(f.cleanup.handle("protection",{projectId,intent:"batch",targets:[]},phone),
    {code:"UPDATE_REQUIRED",target:"client"});
  await f.step(5);
  assert.deepEqual(await f.notices(),[]);
  assert.equal(f.starts.length,1);
});

test("only a clean checkout merged into its own project branch can enter the shared selection",async t=>{
  const f=fixture();
  t.after(()=>f.service.stop());
  f.item.lastActivityAt=-60*60_000;
  for (const pendingIntegration of [true,undefined]) {
    f.tree.pendingIntegration=pendingIntegration;
    await f.step(10);
    assert.equal((await f.page()).reason,"WORKSPACE_CHANGED");
    assert.equal((await f.page(phone)).stamp,null);
  }
  f.tree.pendingIntegration=false;
  f.tree.projectGitBinding.revision++;
  await f.step(10);
  assert.equal((await f.page()).reason,"WORKSPACE_CHANGED");
  assert.equal(f.starts.length,0);
  f.tree.projectGitBinding.revision--;
  await f.step(10);
  assert.equal(f.starts.length,1,"being behind the maintenance branch is not a reason to retain");
});

test("a disabled switch, changed settings revision or stopped host prevents an automatic claim",async()=>{
  for (const change of ["off","revision","stop"]) {
    const f=fixture();
    f.item.lastActivityAt=-60*60_000;
    const original=f.cleanup.deletion.startCleanSession;
    let stopped;
    f.cleanup.deletion.startCleanSession=(...args)=>{
      if (change==="off") f.settings.autoCleanupSessions=false;
      else if (change==="revision") f.settings.revision++;
      else stopped=f.service.stop();
      return original(...args);
    };
    await f.step(0);
    await (stopped ?? f.service.stop());
    assert.equal(f.starts.length,0);
  }
});

test("a scan processes every approved session and skips failures and manual-only selections independently",async t=>{
  const f=fixture();
  t.after(()=>f.service.stop());
  const ids=["one","manual","two","failed","three","four"].map(key=>"session:"+key);
  f.store.readProjectAutomationPage=async()=>({items:ids.map(id=>({id,projectId,action:"cleanup"}))});
  f.store.readSessionCleanupCandidates=async(_project,targets,_cursor,_intent,purpose)=>{
    assert.equal(purpose,"manual");
    return targets.map(({workerSessionId:key})=>({...f.item,workerSessionId:key,logicalSessionId:key,sessionId:key,
      lastActivityAt:-60*60_000,automatic:key!==ids[1],recommendCleanup:key!==ids[1]}));
  };
  let inspections=0;
  const original=f.cleanup.deletion.inspect;
  f.cleanup.deletion.inspect=async(...args)=>{ inspections++; return original(...args); };
  const start=f.cleanup.deletion.startCleanSession;
  f.cleanup.deletion.startCleanSession=async(...args)=>args[0].workerSessionId===ids[3]
    ? {state:"failed",errorCode:"TASK_DELETE_FAILED"} : start(...args);
  await f.step(0);
  assert.deepEqual(f.starts.map(r=>r.actor.workerSessionId),[ids[0],ids[2],ids[4],ids[5]]);
  assert.equal(inspections,ids.length);
  assert.ok(f.service.windows.get(ids[1]).proof);
  assert.equal((await f.notices()).find(n=>n.kind==="cleanupFailed").reason,"TASK_DELETE_FAILED");
});

test("one two-minute host scan cannot overlap itself or trigger cleanup for a stalled task",async()=>{
  let count=0;
  const cleanup={store:{readProjectAutomationPage:()=>({items:[{id,projectId,action:"advance"}],next:null})}};
  const service=new ProjectSessionAutomation({cleanup,continuations:{
    advanceProjectTaskSession:async()=>{count++;return {state:"queued"};}
  }});
  await Promise.all([service.tick(),service.tick()]);
  assert.equal(count,1);
  assert.equal(service.windows.size,0);
  assert.equal(service.notices[0].kind,"advance");
  await service.stop();
});

test("manual selections use the host's result, recheck Git and authorization at submit, and never enable auto",async t=>{
  const f=fixture(false);
  t.after(()=>f.service.stop());
  Object.assign(f.item,{recommendCleanup:false,lastActivityAt:-60*60_000});
  const scope={projectId,intent:"completed"};
  const target={workerSessionId:id,logicalSessionId:id};
  let inspections=0;
  const inspect=f.cleanup.deletion.inspect;
  f.cleanup.deletion.inspect=async(...args)=>{ inspections++; return inspect(...args); };
  assert.equal((await f.page()).reason,"CLEANUP_PENDING_INSPECTION");
  const verify={...scope,includeManual:true,targets:[target],verify:true};
  assert.equal((await f.cleanup.handle("preview",verify,mac)).items[0].stamp,null);
  assert.equal(inspections,0);
  await f.step(0);
  const item=await f.page();
  assert.equal(item.state,"eligible");
  assert.equal(item.recommendCleanup,false);
  assert.ok(item.stamp);
  assert.equal((await f.page(phone)).stamp,item.stamp);
  assert.equal((await f.cleanup.handle("preview",verify,phone)).items[0].stamp,item.stamp);
  assert.equal(inspections,1);
  const row={...f.item};
  f.store.enqueueSessionCleanup=async (actor,request,project,targets,intent)=>{
    assert.equal(intent,"completed");
    row.stamp=targets[0].stamp;
    delete row.reason;
    return [row];
  };
  f.store.retainSessionCleanupItem=async(_actor,_request,_id,code)=>{row.reason=code;};
  const submit=async(requestId,stamp=item.stamp,authenticate)=>{
    await f.cleanup.handle("submit",{...scope,requestId,targets:[{...target,stamp}]},phone,authenticate);
    while (f.cleanup.pending.size) await new Promise(resolve=>setImmediate(resolve));
  };
  let allowed=true;
  await submit("revoked-identity",item.stamp,()=>{
    if (!allowed) throw Object.assign(new Error("revoked"),{code:"DEVICE_AUTH_CHANGED"});
    allowed=false;
  });
  assert.equal(row.reason,"DEVICE_AUTH_CHANGED");
  f.tree.pendingIntegration=true;
  await submit("changed-worktree");
  assert.equal(row.reason,"WORKSPACE_CHANGED");
  f.tree.pendingIntegration=false;
  await f.step(10);
  f.tree.headOid="456";
  await submit("changed-head");
  assert.equal(row.reason,undefined);
  assert.equal(f.starts.length,1);
  f.item.stamp="b".repeat(64);
  await f.step(10);
  await submit("stale-selection");
  assert.equal(row.reason,"CLEANUP_SCOPE_CHANGED");
  assert.equal(f.starts.length,1);
  await submit("manual-request",(await f.page()).stamp);
  assert.equal(f.starts.length,2);
  assert.equal(f.starts[0].actor.id,phone.id);
});

test("startup reviews once without advancing and subsequent preview pages never perform live inspections",async t=>{
  const f=fixture(false);
  f.item.lastActivityAt=-60*60_000;
  f.item.recommendCleanup=false;
  const review=Promise.withResolvers(), calls=[], scans=[];
  t.after(()=>{ review.resolve(); return f.service.stop(); });
  let inspections=0;
  const inspect=f.cleanup.deletion.inspect;
  f.cleanup.deletion.inspect=async(...args)=>{ inspections++; return inspect(...args); };
  f.service.review=async projects=>{
    calls.push([...projects]);
    await review.promise;
    f.item.recommendCleanup=true;
  };
  f.store.readProjectAutomationPage=async({advance,cleanup})=>{
    scans.push({advance,cleanup});
    return {items:cleanup ? [{id,projectId,needsReview:!f.item.recommendCleanup,action:"cleanup"}] : []};
  };
  assert.equal((await f.page()).reason,"CLEANUP_PENDING_INSPECTION");
  assert.deepEqual(calls,[]);
  f.service.start();
  f.service.start();
  await Promise.all([...f.service.pending]);
  assert.deepEqual(scans,[{advance:false,cleanup:true}]);
  const waiting=await f.page(phone);
  assert.ok(waiting.stamp);
  assert.equal(waiting.state,"eligible");
  assert.equal(waiting.recommendCleanup,false);
  assert.deepEqual(calls,[[[projectId,[id]]]]);
  assert.equal(inspections,1);
  review.resolve();
  await Promise.all([...f.service.pending]);
  const prepared=await f.page(phone);
  assert.equal(prepared.state,"eligible");
  assert.equal(prepared.recommendCleanup,true);
  assert.equal(prepared.stamp,waiting.stamp);
  assert.equal(prepared.stamp,f.item.stamp);
  for (const actor of [mac,phone,mac]) assert.equal((await f.page(actor)).stamp,prepared.stamp);
  await f.step(2);
  assert.equal(inspections,1);
  await f.step(8);
  assert.equal(inspections,2);
  assert.equal(calls.length,1);
  assert.equal((await f.page()).stamp,prepared.stamp);
  assert.equal(f.starts.length,0);
});

test("changed conversation, expired Git results and provider failures prevent stale selection",async t=>{
  const f=fixture(false);
  t.after(()=>f.service.stop());
  f.item.lastActivityAt=-60*60_000;
  await f.service.tick();
  const w=f.service.windows.get(id);
  assert.equal((await f.page()).stamp,w.proof);
  f.item.stamp="b".repeat(64);
  assert.equal((await f.page()).stamp,null);
  f.item.stamp=w.proof;
  w.checkedAt-=13*60_000;
  assert.equal((await f.page()).reason,"CLEANUP_PENDING_INSPECTION");
  f.cleanup.deletion.canEraseSelection=async()=>false;
  await f.step(10);
  assert.equal((await f.page()).reason,"PROVIDER_UNAVAILABLE");
  assert.equal(f.starts.length,0);
});

test("manual preview rejects malformed and expanded scopes",async t=>{
  const f=fixture(false);
  t.after(()=>f.service.stop());
  const page={projectId,intent:"completed",includeManual:true}, target={workerSessionId:id,logicalSessionId:id};
  for (const invalid of [{...page,intent:"batch"},{...page,targets:[target]},{...page,verify:true},
      {...page,verify:true,targets:[{...target,stamp:"made-up"}]}])
    await assert.rejects(f.cleanup.handle("preview",invalid,mac),{code:"CLEANUP_INVALID_SCOPE"});
});

test("a new recommendation immediately triggers host cleanup with no client present",async t=>{
  const f=fixture();
  t.after(()=>f.service.stop());
  Object.assign(f.item,{lastActivityAt:-60*60_000,automatic:false,recommendCleanup:false});
  f.store.readProjectAutomationPage=async()=>({items:[{id,projectId,needsReview:1,action:"cleanup"}]});
  f.service.review=async()=>{ Object.assign(f.item,{automatic:true,recommendCleanup:true}); };
  await f.service.tick();
  await Promise.all([...f.service.pending]);
  assert.equal(f.starts.length,1);
  assert.equal(f.starts[0].actor.type,"project_cleanup");
});

test("a scheduled scan reads recommended sessions in bounded batches and skips the model for tagged rows",async t=>{
  const f=fixture(false);
  t.after(()=>f.service.stop());
  const sizes=[];
  const candidates=Array.from({length:130},(_,i)=>({id:"session:"+i,projectId,action:"cleanup",needsReview:0}));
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

test("a passive preview or verification of a previous selection never schedules a review",async()=>{
  const f=fixture(false);
  let count=0;
  f.item.reason="CLEANUP_PENDING_REVIEW";
  f.service.review=async()=>{count++;};
  f.store.readProjectAutomationPage=async()=>({items:[{id,projectId,needsReview:1,action:"cleanup"}]});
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

const opened={projectId,intent:"completed",includeManual:true,check:"start"};
const progress=(checking,ids=[id])=>({...opened,check:"progress",
  targets:ids.map(key=>({workerSessionId:key,logicalSessionId:key,checking}))});

test("opening fills only missing reviews, joins scheduled work and returns only changed rows",async t=>{
  const f=fixture(false);
  const agent=Promise.withResolvers(), started=Promise.withResolvers();
  t.after(()=>{agent.resolve();return f.service.stop();});
  const existing="session:cached", second="session:second";
  const ids=[existing,id,second],reviewed=new Set([existing]),reads=[];
  let inspections=0, batches=0, report;
  const inspect=f.cleanup.deletion.inspect;
  f.cleanup.deletion.inspect=async(...args)=>{ inspections++;return inspect(...args); };
  f.store.readProjectAutomationPage=async()=>({items:ids.map(id=>({id,projectId,action:"cleanup"}))});
  f.store.readSessionCleanupCandidates=async(_project,targets,_cursor,_intent,purpose)=>{
    reads.push(purpose);
    return (targets?.map(t=>t.workerSessionId)??ids).map(key=>({...f.item,sessionId:key,workerSessionId:key,
      logicalSessionId:key,lastActivityAt:-60*60_000,needsReview:!reviewed.has(key),recommendCleanup:reviewed.has(key)}));
  };
  await f.service.tick();
  f.service.review=async(projects,signal,onBatch)=>{
    batches++;
    report=onBatch;
    started.resolve([...projects]);
    await agent.promise;
  };
  const page=await f.cleanup.handle("preview",opened,mac);
  assert.deepEqual(await started.promise,[[projectId,[id,second]]]);
  assert.deepEqual(page.items.map(item=>item.checking),[undefined,"reviewing","reviewing"]);
  assert.ok(page.items.every(item=>item.state==="eligible" && item.stamp));
  assert.equal(page.items[0].recommendCleanup,true);
  assert.equal(page.items[1].recommendCleanup,false);
  await f.cleanup.handle("preview",opened,phone);
  const before=reads.length;
  assert.deepEqual((await f.cleanup.handle("preview",progress("reviewing",[id,second]),phone)).items,[]);
  assert.equal(reads.length,before);
  reviewed.add(id);
  report([id]);
  const changed=await f.cleanup.handle("preview",progress("reviewing",[id,second]),mac);
  assert.equal(reads.at(-1),"progress");
  assert.deepEqual(changed.items.map(item=>item.workerSessionId),[id]);
  assert.equal(changed.items[0].recommendCleanup,true);
  assert.equal(changed.items[0].stamp,page.items[1].stamp);
  reviewed.add(second);
  agent.resolve();
  await Promise.all([...f.service.pending]);
  const final=await f.cleanup.handle("preview",opened,phone);
  assert.ok(final.items.every(item=>item.recommendCleanup && !item.checking));
  assert.equal(batches,1);
  assert.equal(inspections,3);
  assert.equal(f.starts.length,0);
});

test("a cold sheet can select after inspection, before inference, and never triggers automatic deletion",async t=>{
  const f=fixture();
  Object.assign(f.item,{lastActivityAt:-60*60_000,needsReview:true,recommendCleanup:false,automatic:false});
  const gate=Promise.withResolvers(), model=Promise.withResolvers();
  t.after(()=>{gate.resolve();model.resolve();return f.service.stop();});
  const inspect=f.cleanup.deletion.inspect;
  let calls=0,inspections=0;
  f.cleanup.deletion.inspect=async(...args)=>{inspections++;await gate.promise;return inspect(...args);};
  f.service.review=async()=>{
    calls++;
    await model.promise;
    Object.assign(f.item,{needsReview:false,recommendCleanup:true,automatic:true});
  };
  for (const actor of [mac,phone]) {
    const [item]=(await f.cleanup.handle("preview",opened,actor)).items;
    assert.equal(item.checking,"inspecting");
    assert.equal(item.stamp,null);
  }
  assert.deepEqual((await f.cleanup.handle("preview",progress("inspecting"),mac)).items,[]);
  gate.resolve();
  await new Promise(resolve=>setImmediate(resolve));
  const [ready]=(await f.cleanup.handle("preview",progress("inspecting"),phone)).items;
  assert.equal(ready.checking,"reviewing");
  assert.equal(ready.state,"eligible");
  assert.ok(ready.stamp);
  model.resolve();
  await Promise.all([...f.service.pending]);
  const [approved]=(await f.cleanup.handle("preview",progress("reviewing"),phone)).items;
  assert.equal(approved.checking,undefined);
  assert.equal(approved.recommendCleanup,true);
  assert.equal(approved.stamp,ready.stamp);
  assert.equal(inspections,1);
  assert.equal(calls,1);
  assert.equal(f.starts.length,0);
  f.service.windows.get(id).checkedAt-=13*60_000;
  assert.equal((await f.cleanup.handle("preview",opened,mac)).items[0].checking,"inspecting");
  await Promise.all([...f.service.pending]);
  assert.equal(inspections,2);
  assert.equal(calls,1);
  assert.equal(f.starts.length,0);
});

test("the sheet follows an in-flight timer review; unavailable reviews stop without re-enqueue",async t=>{
  const f=fixture(false);
  const gate=Promise.withResolvers();
  t.after(()=>{gate.resolve();return f.service.stop();});
  Object.assign(f.item,{lastActivityAt:-60*60_000,needsReview:true,recommendCleanup:false});
  f.store.readProjectAutomationPage=async()=>({items:[{id,projectId,action:"cleanup",needsReview:true}]});
  let calls=0;
  f.service.review=async()=>{calls++;await gate.promise;};
  await f.service.tick();
  assert.equal((await f.cleanup.handle("preview",opened,phone)).items[0].checking,"reviewing");
  gate.resolve();
  await Promise.all([...f.service.pending]);
  const [item]=(await f.cleanup.handle("preview",progress("reviewing"),mac)).items;
  assert.equal(item.checking,"unavailable");
  assert.equal(item.recommendCleanup,false);
  assert.equal(item.state,"eligible");
  assert.equal(calls,1);
});

test("checks require an authorized completed list and progress cannot expand the target or start work",async t=>{
  const f=fixture(false);
  t.after(()=>f.service.stop());
  let calls=0;
  f.service.review=async()=>{calls++;};
  f.item.needsReview=true;
  for (const input of [{...opened,intent:"batch"},{...opened,includeManual:false},{...opened,verify:true},
    {...opened,check:"progress"},progress("invalid"),{...progress("reviewing"),check:"start"},
    {...progress("inspecting"),verify:true},{...progress("reviewing"),cursor:"after"}])
    await assert.rejects(f.cleanup.handle("preview",input,mac),{code:"CLEANUP_INVALID_SCOPE"});
  let auth=0;
  await assert.rejects(f.cleanup.handle("preview",opened,phone,()=>{
    if (++auth===2) throw Object.assign(new Error("revoked"),{code:"DEVICE_AUTH_CHANGED"});
  }),{code:"DEVICE_AUTH_CHANGED"});
  await f.cleanup.handle("preview",progress("reviewing"),mac);
  assert.equal(calls,0);
  assert.equal(f.service.inspecting.size,0);
  assert.equal(f.starts.length,0);
});

test("batch inference stays off the two-minute advance path and groups sessions by project",async()=>{
  const gate=Promise.withResolvers();
  const calls=[];
  let advanced=0;
  const store={readSessionCleanupCandidates:async()=>[],readProjectAutomationPage:async({cleanup})=>({items:cleanup ? [
    {projectId,id,action:"cleanup",needsReview:1},
    {projectId:"project:two",id:"session:other",action:"cleanup",needsReview:1},
    {projectId,id:"session:two",action:"cleanup",needsReview:1}
  ] : [{projectId,id:"session:advance",action:"advance"}]})};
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
