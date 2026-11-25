import test from "node:test";
import assert from "node:assert/strict";
import { probeCodexTurnExecution } from "../src/adapters/codexTurnExecutionProbe.mjs";
import { TurnExecutionProbeScheduler } from "../src/application/turnExecutionProbeScheduler.mjs";
import { createTurnExecutionProbe } from "../src/application/turnExecutionProbeComposition.mjs";
import { createCodexAppServerProvider } from "../src/agent-provider/providers/codexAppServerProvider.mjs";

test("Codex probe uses bounded non-resuming reads and does not infer running from thread alone", async () => {
  for (const [threadStatus, turnStatus, expected] of [
    ["active", "inProgress", "running"], ["active", null, "unknown"],
    ["idle", null, "absent"], ["notLoaded", null, "unknown"],
    ["idle", "completed", "terminal"], ["idle", "interrupted", "terminal"]
  ]) {
    const calls = [];
    const result = await probeCodexTurnExecution(async (method, args) => {
      calls.push([method, args]);
      return method === "thread/read" ? { thread: { id: "native", status: { type: threadStatus } } }
        : { data: turnStatus ? [{ id: "turn", status: turnStatus }] : [], nextCursor: "more" };
    }, "native", "turn");
    assert.equal(result.state, expected);
    assert.deepEqual(calls[0], ["thread/read", { threadId: "native", includeTurns: false }]);
    assert.equal(calls[1][1].limit, 5);
    assert.equal(calls[1][1].itemsView, "notLoaded");
  }
});

test("unsupported paging and wrong identity remain conservative", async () => {
  const result = await probeCodexTurnExecution(async method => {
    if (method === "thread/read") return { thread: { id: "native", status: { type: "active" } } };
    throw Error("unsupported");
  }, "native", "turn");
  assert.equal(result.state, "unknown");
  assert.equal((await probeCodexTurnExecution(async () => ({thread:{id:"other"}}), "native", "turn")).reasonCode,
    "PROBE_IDENTITY_MISMATCH");
});

const entry = { sessionId:"session", logicalSessionId:"logical", bindingId:"binding", providerId:"fake",
  providerSessionId:"native", routingVersion:1, turnId:"turn" };
const observation = type => ({event:{...entry, type},binding:{...entry}});
function fixture(options = {}) {
  const timers = new Set(); const results = [];
  const scheduler = new TurnExecutionProbeScheduler({
    supports: () => true, isCurrent: () => true,
    probe: async () => ({state:"running",providerSessionId:"native",turnId:"turn"}),
    onResult: (e,r) => results.push(r),
    schedule: (fn,delay) => { const timer={fn,delay}; timers.add(timer); return timer; },
    cancel: timer => timers.delete(timer), ...options
  });
  scheduler.observe(observation("turn.started"));
  return { scheduler, results, timers, target: scheduler.entries.values().next().value };
}

test("quiet scheduling resets on activity and absent needs two independent observations", async () => {
  const f=fixture({probe:async()=>({...entry,state:"absent"})});
  assert.equal([...f.timers][0].delay,60000);
  await f.scheduler.run(f.target);
  assert.equal(f.results[0].confirmed,false);
  await f.scheduler.run(f.target);
  assert.equal(f.results[1].confirmed,true);
  f.scheduler.observe(observation("tool.progress"));
  await f.scheduler.run(f.target);
  assert.equal(f.results[2].confirmed,false);
  f.scheduler.close();
  assert.equal(f.timers.size,0);
});

test("late probe after real activity or terminal event is discarded", async () => {
  for (const type of ["tool.completed","turn.cancelled"]) {
    let finish; const f=fixture({probe:()=>new Promise(resolve=>{finish=resolve;})});
    const pending=f.scheduler.run(f.target);
    await new Promise(resolve => setImmediate(resolve));
    f.scheduler.observe(observation(type));
    finish({...entry,state:"absent"}); await pending;
    assert.equal(f.results.length,0);
    f.scheduler.close();
  }
});

test("timeout retains concurrency permit until underlying request settles", async () => {
  let finish; let calls=0;
  const f=fixture({maxConcurrent:1,probe:()=>{calls++;return new Promise(resolve=>{finish=resolve;});}});
  const pending=f.scheduler.run(f.target);
  await new Promise(resolve => setImmediate(resolve));
  [...f.timers].find(t=>t.delay===20000).fn();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.results[0].reasonCode,"PROBE_TIMEOUT");
  await f.scheduler.run(f.target); assert.equal(calls,1);
  finish({...entry,state:"terminal",terminalStatus:"completed"}); await pending;
  assert.equal(f.results.length,1); assert.equal(f.scheduler.inflight,0);
  f.scheduler.close();
});

test("unsupported Provider and obsolete binding do not make requests", async () => {
  const unsupported=fixture({supports:()=>false});
  assert.equal(unsupported.scheduler.entries.size,0);
  let called=false;
  const obsolete=fixture({isCurrent:()=>false,probe:async()=>{called=true;}});
  await obsolete.scheduler.run(obsolete.target);
  assert.equal(called,false);
});

test("composition reconciles through ingestion and suppresses automatic continuation", async () => {
  let result={...entry,state:"absent",reasonCode:"NATIVE_SESSION_IDLE"};
  const events=[]; const terminal=[];
  const service=createTurnExecutionProbe({
    store:{readProviderTurnContext:async()=>({isCurrent:true,logicalRoute:{logicalSessionId:"logical"},session:{external:{activeTurnId:"turn"}}})},
    registry:{get:()=>({descriptor:{capabilities:["turn.execution.probe"]}}),invoke:async()=>result},
    bindings:{resolve:()=>entry}, ingestion:{ingestObservation:async(_,event)=>{events.push(event);return {status:"applied",event,projection:{}};}},
    onTerminal:r=>terminal.push(r),now:()=>"2026-10-09T00:00:00Z"
  });
  service.observe(observation("turn.started"));
  const target=service.entries.values().next().value;
  await service.run(target);assert.equal(events.length,0);
  await service.run(target);assert.equal(events[0].type,"turn.failed");
  assert.equal(events[0].payload.error.code,"PROVIDER_EXECUTION_OUTCOME_UNKNOWN");
  assert.equal(events[0].payload.suppressAutomaticContinuation,true);
  assert.equal(terminal.length,1);
  service.close();
});


test("Codex advertises status query only when an adapter operation exists", () => {
  assert.equal(createCodexAppServerProvider({}).descriptor.metadata.turnLiveness.supportsStatusProbe,false);
  const provider=createCodexAppServerProvider({probeTurnExecution:async()=>({state:"unknown"})});
  assert.equal(provider.descriptor.metadata.turnLiveness.supportsStatusProbe,true);
  assert.ok(provider.descriptor.capabilities.includes("turn.execution.probe"));
});

test("accepted turns are probed without presentation state and unknown results never fail them", async () => {
  let result = { ...entry, state: "unknown", reasonCode: "PROBE_FAILED" };
  let status = "running";
  const running = [], uncertain = [], events = [];
  const service = createTurnExecutionProbe({
    store: { readProviderTurnContext: async () => ({ isCurrent: status === "running", logicalRoute: { logicalSessionId: "logical" }, session: {} }) },
    registry: { get: () => ({ descriptor: { capabilities: ["turn.execution.probe"] } }), invoke: async () => result },
    bindings: { resolve: () => entry },
    ingestion: { ingestObservation: async (_, event) => { events.push(event); return { status: "applied", event, projection: {} }; } },
    onTerminal: () => {}, onRunning: item => running.push(item), onUncertain: item => uncertain.push(item),
    now: () => "2026-10-17T00:00:00Z"
  });
  try {
    service.observe(observation("turn.started"));
    const target = service.entries.values().next().value;
    const timer = target.timer;
    service.observe(observation("turn.started"));
    assert.equal(service.entries.size, 1, "late native starts cannot duplicate probes");
    assert.equal(target.timer, timer, "late starts cannot postpone the first probe");
    await service.run(target);
    await service.run(target);
    assert.equal(uncertain.length, 1, "same unknown status is not repeatedly surfaced");
    assert.equal(uncertain[0].probeReasonCode, "PROBE_FAILED");
    assert.equal(events.length, 0);
    result = { ...entry, state: "running", reasonCode: "NATIVE_TURN_ACTIVE" };
    await service.run(target);
    assert.equal(running.length, 1);
    assert.equal(events.length, 0);
    result = { ...entry, state: "terminal", terminalStatus: "completed", reasonCode: "NATIVE_TURN_TERMINAL" };
    await service.run(target);
    assert.equal(events[0].type, "turn.completed");
    status = "completed";
    await service.run(target);
    assert.equal(events.length, 1, "settled turns are not probed again");
  } finally { service.close(); }
});

test("asynchronous route validation reserves one permit and cannot probe after intervening activity", async () => {
  let validate;
  let requests = 0;
  const f = fixture({ isCurrent: () => new Promise(resolve => { validate = resolve; }),
    probe: async () => { requests++; return { ...entry, state: "running" }; } });
  const pending = f.scheduler.run(f.target);
  assert.equal(f.scheduler.inflight, 1);
  await f.scheduler.run(f.target);
  assert.equal(f.scheduler.inflight, 1);
  f.scheduler.observe(observation("tool.progress"));
  const activityTimer = f.target.timer;
  validate(true);
  await pending;
  assert.equal(requests, 0);
  assert.equal(f.scheduler.inflight, 0);
  assert.equal(f.target.timer, activityTimer, "stale validation cannot postpone an activity timer");
  f.scheduler.close();
});

test("terminal probe recovers the exact missing final item and retries unavailable history", async () => {
  const missing = [{ id: "answer", createdAt: "2026-11-25T00:00:00Z" }];
  let available = false;
  const request = async (method, args) => {
    if (method === "thread/read") return { thread: { id: "native", status: { type: "idle" } } };
    const other = { type: "agentMessage", phase: "final_answer", id: "answer", text: "other turn" };
    return { data: [{ id: "other", items: [other] }, { id: "turn", status: "completed",
      items: args.itemsView === "full" && available ? [{ ...other, text: "original reply" }] : [] }] };
  };
  await assert.rejects(probeCodexTurnExecution(request, "native", "turn", missing), { code: "FINAL_ANSWER_RECOVERY_PENDING" });
  available = true;
  const result = await probeCodexTurnExecution(request, "native", "turn", missing);
  assert.deepEqual(result.recoveredItems.map(({ id, turnId, text, createdAt }) =>
    [id, turnId, text, createdAt]), [["answer", "turn", "original reply", missing[0].createdAt]]);
});
