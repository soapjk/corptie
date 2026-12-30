import assert from "node:assert/strict";
import test from "node:test";
import { mapThreadItem } from "../src/adapters/codexThreadProjection.mjs";
import { normalizeStoredItem } from "../src/store/storedTimelinePresentation.mjs";
import { publicClientMessage } from "../src/application/publicClientMessage.mjs";
import { publicToolExecution } from "../src/utils/toolExecutionProjection.mjs";
import { AsyncProviderEventIngestionService } from "../src/application/asyncProviderEventIngestionService.mjs";
import { createCodexNotificationReceiver } from "../src/adapters/codexNotificationReceiver.mjs";
import { createClaudeNotificationReceiver } from "../src/adapters/claudeNotificationReceiver.mjs";
import { mapOpenClackyProviderChange, providerEnvelope } from "../src/application/providerEventEnvelope.mjs";

const time = "2026-12-13T07:57:00Z";
function fixture(providerId, save = async () => ({status:"recorded"})) {
  const binding = {sessionId:"session", logicalSessionId:"logical", providerId, providerSessionId:"native", bindingId:"binding", routingVersion:1};
  const session = {id:"session", status:"running", external:{activeTurnId:"turn"}};
  let current = binding;
  const calls = [], activities = [], writes = [];
  const store = {
    readProviderIngressContext() { calls.push("read"); return {binding, session, logicalRoute:{legacySessionId:session.id}}; },
    ingestProviderEvent(event) {
      calls.push(event.type);
      return {status:"applied", event, binding, session, projection:{session}, outbox:[]};
    },
    saveProviderToolResults(entry, items) { calls.push("batch"); writes.push(items); return save(entry, items); }
  };
  const service = new AsyncProviderEventIngestionService({store, activeReference:() => current,
    observeActivity: ({event}) => activities.push(event.type)});
  const common = {store, providerEventIngestion:service, now:() => time, sessionStateDiagnostics:{record(){}},
    handleCommittedProviderTerminalLifecycle() {}};
  const event = (type, extra = {}) => providerEnvelope(binding, {turnId:"turn", type, receivedAt:time, ...extra});
  return {common, binding, event, session, calls, activities, writes, service, setRoute:route => { current=route; }};
}

test("Codex skips even the ingress context read and preserves a changed tool snapshot", async () => {
  const {common, calls, activities, writes, service} = fixture("codex-app-server");
  const receiver = createCodexNotificationReceiver({...common,
    agentProviderRegistry:{supports:() => true}, codexRuntime:{liveItemForThread:() => null}});
  const send = (method, item) => receiver.handleCodexAppServerNotificationSafely({
    method, params: {threadId:"native", turnId:"turn", item}
  });
  await send("turn/started");
  calls.length = 0;
  const item = {type:"commandExecution", id:"command", command:"test", text:"start"};
  await send("item/started", item);
  await send("item/started", {...item, text:"progress"});
  assert.deepEqual(calls, []);
  assert.equal(service.tools.snapshot("session")[0].text, "progress");
  assert.deepEqual(service.tools.snapshot("unrelated"), []);
  await send("item/completed", {...item, text:"done", aggregatedOutput:"result", durationMs:321, exitCode:0});
  await send("item/started", item);
  await receiver.close();
  assert.deepEqual(calls, ["batch"]);
  assert.deepEqual(activities, ["tool.started","tool.started","tool.completed"]);
  assert.equal(writes[0][0].status, "completed");
  const tool = publicToolExecution(JSON.parse(writes[0][0].rawMetadataJSON).toolExecution);
  assert.equal(tool.result, "result");
  assert.equal(tool.durationMs, 321);
  assert.equal(tool.exitCode, 0);
  assert.deepEqual(service.tools.snapshot("session"), []);
});

test("only the synthetic ACP compaction placeholder is corrected on replay", () => {
  const tool = "Compact conversation";
  const payload = { id: "c", type: "mcpToolCall", status: "completed", tool };
  const metadata = { provider: "codex-app-server", source: "provider_item", payload, toolExecution: {
    schemaVersion: 1, toolId: "c", name: tool, status: "completed", input: "{}", result: "{}",
    startedAt: "2026-12-30T07:31:14.963Z", endedAt: "2026-12-30T07:31:47.775Z"
  } };
  const row = { id: "c", type: "mcpToolCall", title: tool, text: "{}", status: "completed" };
  const read = meta => publicClientMessage(normalizeStoredItem({ ...row, rawMetadataJSON: JSON.stringify(meta) }));
  const restored = read(metadata);
  assert.equal(restored.type, "contextCompaction");
  assert.equal(restored.durationMs, 32812);
  assert.equal(restored.toolExecution, undefined);
  assert.equal(restored.text, "");
  for (const meta of [{ ...metadata, provider: "claude-sdk" },
    { ...metadata, payload: { ...payload, arguments: {} } }, { ...metadata, payload: { ...payload, result: {} } },
    { ...metadata, payload: { ...payload, server: "real" } },
    { ...metadata, toolExecution: { ...metadata.toolExecution, result: "ok" } }]) {
    const message = read(meta);
    assert.equal(message.type, "mcpToolCall");
    assert.equal(message.toolExecution.input, "{}");
    assert.equal(message.toolExecution.result, meta.toolExecution.result);
  }
  const missing = mapThreadItem({ id: "turn" }, payload);
  assert.equal(missing.text, "");
  const genuine = mapThreadItem({ id: "turn" }, { ...payload, arguments: {}, result: {} });
  assert.equal(genuine.text, "{}");
  assert.equal(publicClientMessage(normalizeStoredItem(genuine)).toolExecution.result, "{}");
});

test("command receipts preserve a search miss and never substitute the command itself for empty output", async () => {
  const { common, writes } = fixture("codex-app-server");
  let live;
  const receiver = createCodexNotificationReceiver({...common,
    agentProviderRegistry:{supports:() => true}, codexRuntime:{liveItemForThread:() => live}});
  const send = (method, item) => receiver.handleCodexAppServerNotificationSafely({
    method, params: {threadId:"native", turnId:"turn", item}
  });
  await send("turn/started");
  const command = {type:"commandExecution", id:"miss", command:"rg needle src"};
  live = mapThreadItem({id:"turn"},{...command,status:"in_progress"});
  await send("item/started", command);
  const done = {...command,status:"completed",exitCode:1,aggregatedOutput:"",commandOutcome:"no_matches"};
  live = mapThreadItem({id:"turn"},done);
  await send("item/completed",done);
  await receiver.close();
  const stored = publicToolExecution(JSON.parse(writes[0][0].rawMetadataJSON).toolExecution);
  assert.equal(stored.result,null);
  assert.equal(stored.commandOutcome,"no_matches");
  assert.equal(stored.exitCode,1);
  assert.equal(stored.status,"completed");
});

test("history and live tools expose only valid timings and exit codes", () => {
  const item = mapThreadItem({ id: "turn", status: "completed" }, {
    type: "commandExecution", id: "command", status: "failed", command: "git status", aggregatedOutput: "error",
    durationMs: 1234, exitCode: 128
  });
  const value = JSON.parse(item.rawMetadataJSON).toolExecution;
  const tool = publicToolExecution(value);
  assert.equal(tool.durationMs, 1234);
  assert.equal(tool.exitCode, 128);
  const timed = publicToolExecution({ ...value, durationMs: null, startedAt: "2026-01-01T00:00:00.100Z",
    endedAt: "2026-01-01T00:00:00.500Z", secret: "private" });
  assert.equal(timed.durationMs, 400);
  assert.equal(timed.startedAt, undefined);
  assert.equal(timed.secret, undefined);
  for (const metrics of [{ durationMs: -1, exitCode: "0" }, { durationMs: null, exitCode: null, endedAt: "invalid" }]) {
    const invalid = publicToolExecution({ ...value, ...metrics });
    assert.equal(invalid.durationMs, undefined);
    assert.equal(invalid.exitCode, undefined);
  }
});

test("Claude batches adjacent results, drains before settlement and waits for history when closed", async () => {
  const gate = Promise.withResolvers();
  const {common, calls, writes, service} = fixture("claude-sdk", () => gate.promise);
  const receiver = createClaudeNotificationReceiver(common);
  const send = (type, id) => receiver.handleClaudeProviderEventSafely({
    type, turnId:"turn", providerSessionId:"native",
    item: id && {id, turnId:"turn", type:"mcpToolCall", status:"running", text:type}
  });
  await send("turn.started");
  calls.length = 0;
  await send("tool.started", "a");
  await send("tool.progress", "a");
  assert.equal(service.tools.snapshot("session")[0].text, "tool.progress");
  assert.deepEqual(calls, []);
  const tasks = [send("tool.completed","a"), send("tool.failed","b"),
    receiver.handleClaudeTurnSettledSafely({providerSessionId:"native", turnId:"turn", status:"completed"})];
  let closed = false;
  const close = receiver.close().then(() => {closed = true;});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closed, false);
  assert.deepEqual(writes.map(items => items.map(item => item.status)), [["completed","failed"]]);
  assert.equal(calls.includes("turn.completed"), false);
  gate.resolve({status:"recorded",saved:2});
  await Promise.all([...tasks, close]);
  assert.equal(calls.at(-1), "turn.completed");
  assert.deepEqual(service.tools.snapshot("session"), []);
});

test("OpenClacky stable tool call IDs use the same lifecycle and redact structured values", async () => {
  const {binding, event, calls, service, writes} = fixture("openclacky");
  await service.ingest(event("turn.started"));
  const tool = (type, extra) => mapOpenClackyProviderChange({binding, receivedAt:time,
    change:{event:{type, turn_id:"turn", call_id:"call", name:"example", ...extra}}});
  await service.ingest(tool("tool_started",{input:{apiKey:"secret-value", query:"keep"}}));
  await service.ingest(tool("tool_progress",{content:"progress"}));
  await service.ingest(tool("tool_finished",{result:"answer"}));
  assert.deepEqual(calls, ["turn.started","batch"]);
  assert.equal(writes[0][0].id, "call");
  assert.doesNotMatch(JSON.stringify(writes), /secret-value/);
  assert.match(JSON.stringify(writes), /keep/);
  assert.match(JSON.stringify(writes), /answer/);
});

test("unconfirmed, sequenced, recovering and changed routes retain durable ingestion", async () => {
  const {event, service, calls, binding, setRoute} = fixture("codex-app-server");
  const tool = extra => ({...event("tool.started"), itemId:"i", payload:{item:{id:"i", type:"fileChange"}}, ...extra});
  assert.equal((await service.ingest(tool())).status, "applied", "first evidence must still reconcile the delivery");
  await service.ingest(event("turn.started"));
  for (const extra of [{providerSequence:1}, {resumeToken:"next"}, {turnId:"other"},
    {routingVersion:4}, {itemId:"different"}, {payload:{item:{id:"i", type:"choice"}}}]) {
    assert.equal((await service.ingest(tool(extra))).status, "applied");
  }
  await service.ingest(event("provider.error"));
  assert.equal((await service.ingest(tool())).status, "applied", "first activity after a disconnect repairs the notice");
  assert.equal((await service.ingest(tool())).status,"live");
  setRoute({...binding, routingVersion:2});
  assert.deepEqual(service.tools.snapshot(binding.sessionId), []);
  assert.equal((await service.ingest(tool())).status,"applied");
  setRoute(null);
  assert.equal((await service.ingest(tool())).status,"applied");
  assert.equal(calls.includes("batch"), false);
});

test("failed result writes do not swallow a terminal receipt or retry uncertain outcomes", async () => {
  const failure = Object.assign(new Error("write timeout"), {outcome:"unknown"});
  const {event, service, calls} = fixture("claude-sdk", async () => {throw failure;});
  await service.ingest(event("turn.started"));
  const end = event("tool.completed", { itemId:"t", payload:{item:{id:"t", type:"commandExecution"}} });
  await Promise.all([
    assert.rejects(service.ingest(end), failure),
    service.ingest(event("turn.completed"))
  ]);
  assert.deepEqual(calls, ["turn.started","batch","turn.completed"]);
});

const checklistRequest = {
  type:"commandExecution",tool:"mcp.ctc-362a7dd62ffb.corptie_tool_call",
  command:"mcp.ctc-362a7dd62ffb.corptie_tool_call",
  arguments:{server:"ctc-362a7dd62ffb",tool:"corptie_tool_call",arguments:{
    tool:"corptie_execution_checklist_manage",arguments:{action:"status",planId:"p",itemId:"i",status:"completed"}}}
};
const envelope = body => ({result:{content:[{type:"text",text:JSON.stringify(body)}]},error:null});
const success = {checklist:{completedCount:2},totalSteps:4,effect:"applied"};

test("structured gateway metadata alone classifies a wrapped command, including historical business errors",async ()=>{
  const {normalizeStoredItem} = await import("../src/store/storedTimelinePresentation.mjs");
  const project = native => mapThreadItem({id:"turn",status:"completed"},{id:"tool",status:"completed",...native});
  const get = item => publicToolExecution(JSON.parse(item.rawMetadataJSON).toolExecution);
  const result = envelope({code:"CHECKLIST_ITEM_NOT_FOUND",error:"missing"});
  const item = project({...checklistRequest,result});
  assert.equal(get(item).name,"corptie_execution_checklist_manage");
  assert.equal(get(item).status,"failed");
  assert.equal(get(item).checklist.errorCode,"CHECKLIST_ITEM_NOT_FOUND");
  const metadata = JSON.parse(item.rawMetadataJSON);
  delete metadata.toolExecution.checklist;
  delete metadata.toolExecution.gateway;
  const old = normalizeStoredItem({...item,rawMetadataJSON:JSON.stringify(metadata)},"codex-app-server");
  assert.equal(old.toolExecution.checklist.errorCode,"CHECKLIST_ITEM_NOT_FOUND");
  const bash = project({type:"commandExecution",command:checklistRequest.command,aggregatedOutput:JSON.stringify(result)});
  assert.equal(get(bash).checklist,undefined);
  const foreign = project({...checklistRequest,tool:"mcp.other.corptie_tool_call",result});
  assert.equal(get(foreign).checklist,undefined);
  const mcp = project({type:"mcpToolCall",server:"ctc-362a7dd62ffb",tool:"corptie_tool_call",
    arguments:checklistRequest.arguments.arguments,result:{structuredContent:success}});
  assert.deepEqual(get(mcp).checklist,{action:"status",completedCount:2,totalSteps:4});
  assert.equal(publicToolExecution({...get(mcp),checklist:{...get(mcp).checklist,secret:"private",previousErrorCode:"BAD"}})
    .checklist.previousErrorCode,undefined);
});

test("only the matching checklist receipt can settle a lost response in one Turn", async ()=>{
  const {common,writes}=fixture("codex-app-server");
  const receiver=createCodexNotificationReceiver({...common,agentProviderRegistry:{supports:()=>true},
    codexRuntime:{liveItemForThread:()=>null}});
  const send=(method,item)=>receiver.handleCodexAppServerNotificationSafely({method,params:{threadId:"native",turnId:"turn",item}});
  await send("turn/started");
  const complete=(id,status,body)=>send("item/completed",{...checklistRequest,id,status,result:envelope(body)});
  await complete("a","failed",{code:"CHECKLIST_RESPONSE_LOST"});
  await complete("b","completed",success);
  await complete("a","completed",success);
  await complete("a","completed",{...success,replayed:true});
  await receiver.close();
  const results=writes.flat().map(item=>publicToolExecution(JSON.parse(item.rawMetadataJSON).toolExecution));
  assert.deepEqual(results.map(item=>item.toolId),["a","b","a"]);
  assert.equal(results[0].status,"failed");
  assert.equal(results[1].checklist.previousErrorCode,undefined);
  assert.equal(results[2].status,"completed");
  assert.equal(results[2].checklist.previousErrorCode,"CHECKLIST_RESPONSE_LOST");
  assert.match(results[2].result,/CHECKLIST_RESPONSE_LOST/);
});

test("Codex ACP catalog and business operations use structured host names without inspecting nested arguments",()=>{
  const server="ctc-362a7dd62ffb";
  for(const [operation,args,name] of [
    ["corptie_tool_domain_load",{domain_id:"context-read"},"corptie_tool_domain_load"],
    ["corptie_tool_catalog_search",{intent:"project"},"corptie_tool_catalog_search"],
    ["corptie_tool_call",{tool:"corptie_project_list",arguments:{tool:"corptie_execution_checklist_manage"}},"corptie_project_list"]
  ]){
    const item=mapThreadItem({id:"turn",status:"completed"},{type:"commandExecution",id:"wrapped",status:"completed",
      tool:"mcp."+server+"."+operation,command:"mcp."+server+"."+operation,
      arguments:{server,tool:operation,arguments:args},result:envelope({ok:true})});
    const projected=publicToolExecution(JSON.parse(item.rawMetadataJSON).toolExecution);
    assert.equal(projected.name,name);
    assert.equal(projected.gateway,true);
    assert.equal(projected.checklist,undefined);
  }
});
