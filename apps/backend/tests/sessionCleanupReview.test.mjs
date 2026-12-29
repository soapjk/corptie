import assert from "node:assert/strict";
import test from "node:test";
import { reviewCleanupSessions } from "../src/application/sessionCleanupReview.mjs";
import { TaskSummaryService } from "../src/application/taskSummaryService.mjs";
import { FOUNDATION_PURPOSES } from "../src/application/foundationModelSettings.mjs";

const input = (project,id) => ({workerSessionId:id, basisHash:"basis-"+id,generation:3,
  context:{title:project,firstRequest:"请先讨论",latestReply:"可以先比较方案。",messageSummary:"回复已结束"}});
const decision = (id, recommendCleanup=true) => ({id,recommendCleanup,reason:"result-"+id});

function fixture({run,projects=new Map([["work",["a","b"]]])}={}) {
  const calls=[],saved=[],controller=new AbortController();
  const options={
    cwd:"/isolated",providerId:"provider",projects,signal:controller.signal,
    store:{
      readCleanupReviewInputs:(project,ids)=>ids.map(id=>input(project,id)),
      saveCleanupReviews:(project,rows)=>saved.push({project,rows})
    },
    backgroundAgent:{
      capabilityProviderId:()=>"provider",
      async run(request) {
        calls.push(request);
        const items=JSON.parse(request.prompt);
        const text=run ? await run(items) : JSON.stringify({items:items.map(({id})=>decision(id,id%2===0)).reverse()});
        return {validatedOutput:request.validateOutput(text)};
      }
    }
  };
  return {options,controller,calls,saved,execute:()=>reviewCleanupSessions(options)};
}

test("one read-only prompt per bounded Work batch maps out-of-order decisions and stores no prompts",async()=>{
  const projects=new Map([["first",Array.from({length:17},(_,i)=>"first-"+i)],["second",["c","d"]]]);
  const f=fixture({projects});
  const completed=[];
  f.options.onBatch=ids=>{
    assert.deepEqual(ids,f.saved.at(-1).rows.map(item=>item.workerSessionId));
    completed.push(ids.length);
  };
  await f.execute();
  assert.deepEqual(completed,[16,1,2]);
  assert.deepEqual(f.calls.map(c=>JSON.parse(c.prompt).length),[16,1,2]);
  assert.deepEqual(f.saved.map(s=>s.project),["first","first","second"]);
  for (const [i,call] of f.calls.entries()) {
    assert.equal(call.permissionProfile,"read-only");
    assert.equal(call.executionPolicy,"no-tools");
    assert.equal(call.allowProviderFallback,false);
    assert.equal(FOUNDATION_PURPOSES.has(call.purpose),true);
    assert.deepEqual(call.allowedRoots,[]);
    assert.match(call.developerInstructions,/用户最近的要求和实际交付/);
    assert.match(call.developerInstructions,/latestReply.*摘要仅供参考/);
    assert.match(call.developerInstructions,/用户未要求的额外实机验证/);
    assert.ok(JSON.parse(call.prompt).every(item=>item.latestReply==="可以先比较方案。"));
    assert.match(call.developerInstructions,/常规修复、已解决的排查/);
    assert.match(call.developerInstructions,/用户仍在讨论.*反馈问题未解决/);
    assert.match(call.developerInstructions,/不可信数据/);
    assert.ok(JSON.parse(call.prompt).every(item=>item.title===f.saved[i].project));
  }
  assert.deepEqual(f.saved[0].rows.slice(0,2),[
    {workerSessionId:"first-0",generation:3,basisHash:"basis-first-0",recommendCleanup:true,reason:"result-0"},
    {workerSessionId:"first-1",generation:3,basisHash:"basis-first-1",recommendCleanup:false,reason:"result-1"}
  ]);
});

test("failed, missing, duplicate, malformed and foreign decisions retain the entire batch without resending",async()=>{
  for (const items of [null,[decision(0)],[decision(0),decision(0)],[decision(1),decision(2)],
    [decision(0,"yes"),decision(1)],[decision(0),{...decision(1),reason:" "}],[decision(0),{...decision(1),force:true}]]) {
    const f=fixture({run:()=>{if (!items) throw new Error("provider failed");return JSON.stringify({items});}});
    await f.execute();
    assert.equal(f.calls.length,1);
    assert.deepEqual(f.saved[0].rows.map(row=>row.recommendCleanup),[false,false]);
  }
});

test("no requests for unchanged decisions, and no write after shutdown or provider replacement",async()=>{
  const unchanged=fixture();
  unchanged.options.store.readCleanupReviewInputs=()=>[];
  await unchanged.execute();
  assert.equal(unchanged.calls.length,0);
  for (const stop of [false,true]) {
    const f=fixture({run:()=>{
      if (stop) f.controller.abort();
      else f.options.backgroundAgent.capabilityProviderId=()=>"changed";
      return JSON.stringify({items:[decision(0),decision(1)]});
    }});
    if (stop) await assert.rejects(f.execute(),{name:"AbortError"});
    else await f.execute();
    assert.deepEqual(f.saved,[]);
  }
});

test("disabled and unavailable background providers cannot read task content",async()=>{
  for(const enabled of [false,true]){
    let reads=0;
    const service=new TaskSummaryService({isEnabled:()=>enabled,backgroundAgent:{capabilityProviderId:()=>null},
      store:{readCleanupReviewInputs:()=>{reads++;return [];}}});
    await service.reviewCleanup(new Map([["work",["id"]]]),new AbortController().signal);
    assert.equal(reads,0);
  }
});
