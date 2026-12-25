import {test} from "node:test";
import assert from "node:assert/strict";
import {publicClientMessage} from "../src/application/publicClientMessage.mjs";
import {normalizeInteractionValues,parseInteractionBlock,formatInteractionSummary} from "../src/domain/messageInteraction.mjs";
import {directUserTaskCreationRejection} from "../src/application/directUserTaskCreationAuthorization.mjs";
import {callInteractionTool,INTERACTION_PRESENTATION_INSTRUCTIONS} from "../src/application/interactionDynamicTools.mjs";

const spec = {version:1,type:"progress",title:"训练",unit:"组",target:3,
  items:[{name:"单杠",reps:8},{name:"俯卧撑"},{name:"哑铃",weightKg:10}],
  extras:[{type:"number",name:"时长",min:0,max:120,step:5,unit:"分钟"},
    {type:"rating",name:"体感",labels:["轻松","适中"]}]};
const block = data => "```corptie-ui\n"+JSON.stringify(data)+"\n```";
const source = {type:"agentMessage",id:"m",bindingId:"b",turnId:"t",presentationRole:"final_answer",
  interactionFinal:"s",status:"completed",turnStatus:"completed",text:"标题\n"+block(spec)};

test("only trusted final answers activate a trailing card, without changing raw Markdown",()=>{
  const row = publicClientMessage(source);
  assert.equal(row.text,"标题");
  assert.equal(row.presentationText,"标题");
  assert.match(source.text,/corptie-ui/);
  assert.equal(row.interaction.spec.items[1].id,"i1");
  for (const override of [{interactionFinal:null},{turnStatus:"failed"},{type:"userMessage"},{type:"toolCall"},
      {presentationRole:"commentary"},{withdrawnMessage:{}},{status:"streaming"}]) {
    assert.equal(publicClientMessage({...source,...override}).interaction,undefined);
  }
  assert.equal(parseInteractionBlock("````md\n"+block(spec)+"\n````"),undefined);
  assert.equal(parseInteractionBlock("> "+block(spec).replaceAll("\n","\n> ")),undefined);
  const key = data => publicClientMessage({...source,text:block(data)}).interaction.definitionKey;
  assert.equal(key({...spec,presentation:"grid"}),key(spec));
  assert.notEqual(key({...spec,target:4}),key(spec));
  assert.notEqual(key({...spec,items:[...spec.items].reverse()}),key(spec));
  assert.equal(publicClientMessage({...source,text:block(spec)}).text,"");
});

test("reject malformed, duplicate, oversized, scripted and ambiguous cards",()=>{
  for (const value of [block(spec)+"\n尾注",block(spec)+"\n"+block(spec),block(spec).slice(0,-3),
    block(spec).replace('"target":3','"target":2,"target":3'),block({...spec,presentation:"locked"}),
    block({...spec,items:Array(33).fill(spec.items[0])}),block({...spec,title:"a".repeat(34000)}),
    block({...spec,script:"test"}),block({...spec,items:[{name:"X",seconds:5,reps:2}]})]) {
    assert.throws(()=>parseInteractionBlock(value),{code:"INVALID_DEFINITION"});
    assert.equal(publicClientMessage({...source,text:value}).interaction,undefined);
  }
});

test("only actual values enter the summary, preserving explicit zero and unset",()=>{
  const data = parseInteractionBlock(block(spec)).spec;
  const values = normalizeInteractionValues(data,{items:{i0:2,i1:3,i2:1},extras:{e0:50,e1:1}},true);
  const summary = formatInteractionSummary(data,values);
  assert.match(summary,/已完成 6\/9 组/);
  assert.match(summary,/50 分钟/);
  assert.match(summary,/体感.*适中/);
  assert.doesNotMatch(summary,/10 kg|8 次/);
  const sparse = formatInteractionSummary(data,normalizeInteractionValues(data,{items:{i0:0}},true));
  assert.match(sparse,/单杠.*0\/3/);
  assert.match(sparse,/俯卧撑.*未记录/);
  for (const input of [{items:{}},{items:{i0:4}},{items:{i0:1.5}},{items:{i3:1}},
    {items:{i0:2},extras:{e0:4}},{items:{i0:2},extras:{e1:2}},{items:{i0:1},note:"a".repeat(301)}])
    assert.throws(()=>normalizeInteractionValues(data,input,true),{code:"INVALID_VALUES"});
});

test("discovery keeps the picker out of the default prompt and recorded values cannot grant privileges",()=>{
  assert.doesNotMatch(INTERACTION_PRESENTATION_INSTRUCTIONS,/grid|slider|stepper/);
  assert.ok(callInteractionTool({arguments:{type:"progress",topic:"presentation"}}).values.includes("grid"));
  assert.ok(directUserTaskCreationRejection({type:"SessionUserMessageCreated",producer:"user",surface:true,
    source:{type:"remote-client",interactionOrigin:"m"}}));
});

test("bound chats and worker Sessions can discover just the requested card description", async () => {
  const {createHostToolCatalog} = await import("../src/application/hostToolCatalogComposition.mjs");
  const catalog = createHostToolCatalog({
    getProjectCodeApplicationService: () => assert.fail("card descriptions cannot access project code")
  });
  const tool = "corptie_interaction_describe";
  const domain = {domains:["interaction"]};
  assert.deepEqual(catalog.definitions({},domain), []);
  await assert.rejects(catalog.execute({tool,arguments:{type:"progress",topic:"schema"}}),
    {code:"SESSION_TOOL_FORBIDDEN"});
  for (const sessionKind of ["worker","projectChat","assistantChat"]) {
    const metadata = {sessionId:"s",sessionKind,...(sessionKind === "worker" && {workerSessionId:"w"})};
    assert.deepEqual(catalog.definitions({metadata},domain).map(d=>d.name),[tool]);
    const schema = await catalog.execute({tool,metadata,arguments:{type:"progress",topic:"schema"}});
    assert.equal(schema.type,"progress");
    assert.equal(schema.values,undefined);
    const display = await catalog.execute({tool,metadata,arguments:{type:"progress",topic:"presentation"}});
    assert.ok(display.values.includes("segmented"));
    assert.equal(display.items,undefined);
    await assert.rejects(catalog.execute({tool,metadata,arguments:{type:"progress",topic:"schema",messageId:"other"}}),
      {code:"TOOL_ARGUMENT_SCHEMA_INVALID"});
  }
});
