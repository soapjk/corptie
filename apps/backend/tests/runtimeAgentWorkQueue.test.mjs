import { recoverStartupExecutionOffMainThread } from "../src/store/startupExecutionRecoveryRunner.mjs";
import {testWorkerAt} from "./helpers/testWorkerAt.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AsyncCorptieStore } from "../src/store/asyncCorptieStore.mjs";
import { createRuntimeAgentWorkQueue } from "../src/runtime/runtimeAgentWorkQueue.mjs";
import { createSessionChannelDeliveryOperation } from "../src/application/sessionChannelDeliveryOperation.mjs";
test("a message previously held for a Git conflict dispatches once with its original identity", async () => {
  const f = fixture();
  f.add("message", {source:{type:"desktop",dispatchBlock:{code:"WORKTREE_CONFLICT_OR_RECOVERY",kind:"waiting"}}});
  await f.queue.drainAgentWork("session");
  await f.queue.drainAgentWork("session");
  assert.equal(f.sends.length, 1);
  assert.equal(f.tasks.get("message").source.dispatchBlock, undefined);
});

test("paired client messages use the single idle claim and reach the sender once", async () => {
  const f = fixture();
  f.add("message", { source: { type: "remote-client", deviceId: "device", messageGrantRevision: 1 } });
  let claims = 0;
  const claim = f.deps.store.claimIdleUserDispatch;
  f.deps.store.claimIdleUserDispatch = (...args) => { claims++; return claim(...args); };
  await f.queue.drainAgentWork("session");
  await f.queue.drainAgentWork("session");
  assert.equal(claims, 1);
  assert.equal(f.sends.length, 1);
});

test("active admission dispatches only the newly reserved operation and avoids queue discovery", async () => {
  const f = fixture();
  const sent = Promise.withResolvers();
  const release = Promise.withResolvers();
  const reference = { metadata: { session: f.state.session("session") } };
  const input = { messageId: "one", sessionId: "session", agentId: "agent", source: { type: "remote-client" }, text: "instruction" };
  const admitted = f.add("one", { source: input.source, status: "running" }, false);
  f.deps.store.command = async (method, [, options]) => {
    assert.equal(method, "admitUserMessage");
    assert.equal(options.claimIdle, true);
    return { inserted: true, task: admitted, delivery: { deliveryId: "delivery:one" } };
  };
  f.deps.store.admitUserMessage = async () => ({ inserted: false, task: admitted });
  const queue = createRuntimeAgentWorkQueue({ ...f.deps, sendUnifiedSessionMessage: async (...args) => {
    sent.resolve(args); await release.promise;
    return { result: { turnId: "t" } };
  } });
  try {
    assert.equal((await queue.admitActiveUserMessage(input, reference)).inserted, true);
    assert.equal((await sent.promise)[2].type, "remote-client");
    assert.equal((await queue.admitActiveUserMessage(input, reference)).inserted, false);
    await queue.drainAgentWork("session");
    assert.equal(f.reads.length, 0);
  } finally { release.resolve(); }
});

test("an active admission behind queued work keeps its place", async () => {
  const f = fixture();
  f.add("first", { source: { type: "desktop" } });
  f.deps.store.admitUserMessage = async (input, options) => {
    assert.deepEqual(options, { requireBoundRole: true });
    return { task: f.add(input.messageId, { source: input.source }) };
  };
  const input = { messageId: "second", source: { type: "remote-client" } };
  await f.queue.admitActiveUserMessage(input, { metadata: { session: f.state.session("session") } });
  await f.queue.drainAgentWork("session");
  assert.equal(f.sends[0][1], "first");
});

function fixture(overrides = {}) {
  // This is a host orchestration contract fixture. Transactional authorization
  // and compare-and-set races are exercised separately with the real Worker.
  const tasks = new Map(), events = [], sends = [], syncs = [], settled = [], scheduled = [], reads = [];
  const state = { session: id => ({ id, status: 'idle' }), boundAgent: { agentId: 'agent' },
    terminal: () => null, decision: () => ({ allowed: true }) };
  const copy = value => value == null ? value : structuredClone(value);
  const writeWorkerSession = (id, patch) => { const value={...tasks.get(id),...patch};tasks.set(id,value);return copy(value); };
  const emit = (type, task, extra={}) => events.push([type,{sessionId:task.sessionId,task:copy(task),...extra}]);
  const holdForReceipt = task => writeWorkerSession(task.operationId,{executionEvidence:{...task.executionEvidence,restartRecovery:{state:'awaiting_provider_receipt'}}});
  const store = {
    async readRuntimeQueueSnapshot(sessionId, ids) {
      reads.push({sessionId,limit:ids.length});
      const running=[...tasks.values()].find(row=>row.sessionId===sessionId&&row.status==='running');
      return copy({session:state.session(sessionId),boundAgent:state.boundAgent,running,terminal:running?state.terminal(running):null,
        runIdentity:JSON.stringify(state.session(sessionId)),queued:ids.map(id=>tasks.get(id)).filter(row=>row?.sessionId===sessionId&&row.status==='queued')});
    },
    async decideRuntimeQueueOperation(task) { return {task:copy(tasks.get(task.operationId)),decision:await state.decision(task)}; },
    async recordRuntimeQueueBlock(task, reason) {
      if(!task)return null;
      const live=tasks.get(task.operationId);
      if(!live||['failed','completed','cancelled'].includes(live.status)||reason.allowed)return copy(live);
      if(JSON.stringify(live.source.dispatchBlock)===JSON.stringify(reason))return copy(live);
      const value=writeWorkerSession(task.operationId,{status:reason.kind==='rejected'?'failed':live.status,lastError:reason.message,
        source:{...live.source,dispatchBlock:copy(reason)}});
      emit(value.status==='failed'?'AgentWorkFailed':'AgentWorkDispatchBlocked',value,{reason});return value;
    },
    async claimIdleUserDispatch(task, observedRun) {
      const decision = await state.decision(task);
      if (!decision.allowed) { await store.recordRuntimeQueueBlock(task, decision); return null; }
      if (observedRun !== JSON.stringify(state.session(task.sessionId))) return null;
      const claimed = await store.claimRuntimeQueueOperation(task);
      if (!claimed) return null;
      return (await store.prepareRuntimeQueueDispatch(claimed, {hostDecision: {allowed:true}}))?.task;
    },
    async claimRuntimeQueueOperation(task) {
      return tasks.get(task.operationId)?.status==='queued'?writeWorkerSession(task.operationId,{status:'running'}):null;
    },
    async prepareRuntimeQueueDispatch(task, input) {
      const live=tasks.get(task.operationId);
      if(live?.status!=='running'||live.targetTurnId)return null;
      if(!input.hostDecision.allowed||(state.session(task.sessionId)?.status==='running'&&!input.reconciledIdle)){
        const waiting=writeWorkerSession(task.operationId,{status:'queued'});
        return {prepared:false,task:await store.recordRuntimeQueueBlock(waiting,!input.hostDecision.allowed?input.hostDecision:{allowed:false,code:'SESSION_STATE_CHANGED',kind:'waiting'})};
      }
      const {dispatchBlock,...source}=live.source;
      const prepared=writeWorkerSession(task.operationId,{source:{...source,runtimeDispatchAttempted:true}});
      if(dispatchBlock)emit('AgentWorkDispatchReady',prepared);
      emit('AgentWorkPreparing',prepared);return {prepared:true,task:prepared};
    },
    async settleRuntimeQueueDispatch(task,outcome) {
      const live=tasks.get(task.operationId);
      if(live?.status!=='running')return null;
      if(outcome.state==='unknown')return holdForReceipt(live);
      if(outcome.state==='started'){
        const value=writeWorkerSession(task.operationId,{targetTurnId:outcome.turnId});emit('AgentWorkStarted',value);settled.push(['started',value]);return value;
      }
      const {runtimeDispatchAttempted,...source}=live.source;
      const value=writeWorkerSession(task.operationId,{status:outcome.state==='not_dispatched'?'queued':'running',source});
      return store.recordRuntimeQueueBlock(value,{allowed:false,code:outcome.code,kind:outcome.state==='not_dispatched'?(outcome.kind??'waiting'):'rejected',message:outcome.message});
    },
    async recoverRuntimeQueueOperation(task) {
      const live=tasks.get(task.operationId);
      if(live?.status!=='running')return null;
      const terminal=state.terminal(live);
      if(terminal){const value=writeWorkerSession(task.operationId,{status:terminal.status,lastError:terminal.failure?.message??null});emit('AgentWorkCompleted',value);settled.push(['settled',value]);return value;}
      if(live.targetTurnId||live.source.runtimeDispatchAttempted||live.executionEvidence?.restartRecovery?.state==='awaiting_provider_receipt')return holdForReceipt(live);
      const value=writeWorkerSession(task.operationId,{status:'queued'});settled.push(['requeued',value]);return value;
    },
    async rerouteRuntimeQueueOperation(task,route){return writeWorkerSession(task.operationId,{sessionId:route.providerSessionId,source:{...task.source,recipientSessionId:route.sessionId}});}
  };
  const deps = { store,
    collaborationCore: {getDeliveryEnvelope:async()=>null},sessionChannelService:{getDeliveryEnvelope:async()=>null},collaborationDispatcher:{},
    inspectCollaborationSession:async()=>'idle',
    resolveCollaborationDeliveryRoute:async()=>{throw new Error('unexpected route resolution');},
    scheduleAgentWorkDrain:(...args)=>scheduled.push(args),
    dispatchSessionChannelDelivery:async()=>{throw new Error('unexpected channel dispatch');},
    sendUnifiedSessionMessage:async(...args)=>{sends.push(args);return {result:{turnId:'turn',turn:{id:'legacy-field-must-not-win'},delivery:'accepted'}};},
    syncSessionChannelDeliveriesIntoAgentWorkQueue:async()=>syncs.push('channel'),
    syncCollaborationDeliveriesIntoAgentWorkQueue:async()=>syncs.push('collaboration'),...overrides };
  const queue=createRuntimeAgentWorkQueue(deps);
  function add(id,patch={},admitted=true){const task={operationId:id,sessionId:'session',agentId:'agent',kind:'user',text:id,source:{},status:'queued',priority:0,createdAt:new Date().toISOString(),...patch};tasks.set(id,task);if(admitted)queue.registerRuntimeQueuedWork(task.sessionId,id);return task;}
  return {queue,add,tasks,events,sends,syncs,settled,scheduled,reads,deps,state,writeWorkerSession};
}

test("an unknown database commit is never marked failed or redispatched after an idle probe", async () => {
  let attempts = 0;
  const uncertain = Object.assign(new Error("acknowledgment lost"), { code: "STORE_WRITE_COMMITTED_RESULT_UNAVAILABLE", committed: true });
  const f = fixture({ sendUnifiedSessionMessage: async () => { attempts++; throw uncertain; } });
  f.add("uncertain");
  await assert.rejects(f.queue.drainAgentWork("session"), { code: "STORE_WRITE_COMMITTED_RESULT_UNAVAILABLE", committed: true });
  assert.equal(f.tasks.get("uncertain").status, "running");
  assert.equal(f.events.some(([type]) => type === "AgentWorkFailed"), false);
  f.add("following");
  await f.queue.drainAgentWork("session");
  await f.queue.drainAgentWork("session");
  assert.equal(attempts, 1);
  assert.equal(f.tasks.get("following").status, "queued");
  // A durable completion, not an empty Provider probe, releases the hold.
  f.writeWorkerSession("uncertain", { status: "completed", targetTurnId: "proven-turn" });
  await assert.rejects(f.queue.drainAgentWork("session"), { code: "STORE_WRITE_COMMITTED_RESULT_UNAVAILABLE", committed: true });
  assert.equal(attempts, 2);
});

test("a durable unknown-send marker survives runtime reconstruction until a matching terminal fact", async () => {
  let probes = 0;
  const f = fixture({ inspectCollaborationSession: async () => { probes++; return "missing"; } });
  f.add("retained", { status: "running", targetTurnId: "turn:retained",
    executionEvidence: { restartRecovery: { state: "outcome_unknown" } } }, false);
  f.add("following");
  await f.queue.drainAgentWork("session");
  assert.equal(probes, 0);
  assert.equal(f.sends.length, 0);
  assert.equal(f.tasks.get("retained").status, "running");
  f.state.terminal = task => task.operationId === "retained" ? { status: "completed" } : null;
  await f.queue.drainAgentWork("session");
  assert.equal(f.tasks.get("retained").status, "completed");
  assert.equal(f.sends.length, 0, "terminal reconciliation never replays the retained send");
});

test("an idle probe cannot cancel work already settled by its own turn", async () => {
  const f = fixture();
  f.add("old", {status:"running",targetTurnId:"turn:old"});
  const queue = createRuntimeAgentWorkQueue({...f.deps,inspectCollaborationSession:async () => {
    f.writeWorkerSession("old",{status:"completed"});
    return "idle";
  }});
  await queue.drainAgentWork("session");
  assert.equal(f.tasks.get("old").status,"completed");
  assert.equal(f.events.length,0);
  assert.equal(f.sends.length,0);
});

test("orphan recovery settles the matching terminal turn before consuming the next message", async () => {
  const f = fixture();
  f.add("old", {status:"running",targetTurnId:"turn:old"});
  f.state.terminal = task => {
    assert.equal(task.targetTurnId,"turn:old"); return {status:"failed",failure:{message:"actual turn failure"}};
  };
  await f.queue.drainAgentWork("session");
  assert.equal(f.tasks.get("old").status,"failed");
  assert.equal(f.tasks.get("old").lastError,"actual turn failure");
  assert.equal(f.settled.length,1);
  assert.equal(f.sends.length,0);
});

test("durable rows do not reconstruct runtime membership and queue reads remain bounded", async () => {
  const f = fixture();
  f.add("old", {}, false);
  await f.queue.tickAgentWorkQueue();
  assert.deepEqual(f.syncs, ["channel"]);
  assert.equal(f.reads.length, 0);
  assert.equal(f.sends.length, 0);
  f.tasks.delete("old");
  f.add("first");
  f.add("second");
  f.queue.registerRuntimeQueuedWork("session", "first");
  assert.equal((await f.queue.runtimeQueuePosition("session", "first")), 1);
  assert.equal((await f.queue.runtimeQueuePosition("session", "second")), 2);
  assert.equal((await f.queue.runtimeQueuePosition("session", "missing")), 0);
  assert.deepEqual(f.reads[0], { sessionId: "session", limit: 2 });
  await f.queue.drainAgentWork("session");
  assert.equal(f.sends.length, 1);
  assert.equal(f.tasks.get("first").targetTurnId, "turn");
  assert.equal((await f.queue.runtimeQueuePosition("session", "first")), 0);
  assert.equal((await f.queue.runtimeQueuePosition("session", "second")), 1);
});

test("membership moves to the new Session and stale members are removed", async () => {
  const f = fixture();
  f.add("work");
  f.tasks.set("work", { ...f.tasks.get("work"), sessionId: "replacement" });
  f.queue.moveRuntimeQueuedWork("session", "replacement", "work");
  assert.equal((await f.queue.runtimeQueuePosition("session", "work")), 0);
  assert.equal((await f.queue.runtimeQueuePosition("replacement", "work")), 1);
  f.tasks.delete("work");
  await f.queue.tickAgentWorkQueue();
  const reads = f.reads.length;
  await f.queue.tickAgentWorkQueue();
  assert.equal(f.reads.length, reads, "empty Session membership is released");
  assert.equal(f.sends.length, 0);
});

test("same Session cannot drain concurrently while another Session may progress", async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const calls = [];
  const f = fixture({
    sendUnifiedSessionMessage: async sessionId => {
      calls.push(sessionId);
      if (sessionId === "session") await gate;
      return { result: { turnId: sessionId } };
    }
  });
  f.add("first");
  f.add("second", { sessionId: "other" });
  const pending = f.queue.drainAgentWork("session");
  await f.queue.drainAgentWork("session");
  await f.queue.drainAgentWork("other");
  assert.deepEqual(calls, ["session", "other"]);
  release();
  await pending;
  assert.equal(f.tasks.get("first").targetTurnId, "session");
  assert.equal(f.tasks.get("second").targetTurnId, "other");
});

test("a busy shadow keeps its unsent review queued until the session becomes idle", async () => {
  let calls = 0;
  const f = fixture({ sendUnifiedSessionMessage: async () => {
    if (++calls <= 5) throw Object.assign(new Error("busy"), { code: "SESSION_BUSY", dispatchState: "not_sent" });
    return { result: { turnId: "review-turn" } };
  } });
  f.add("review", {source:{type:"mailbox_event", coordinationPurpose:"shadow_report"}});
  for (let i = 0; i < 5; i++) {
    await f.queue.drainAgentWork("session");
    assert.equal(f.tasks.get("review").status, "queued");
  }
  await f.queue.drainAgentWork("session");
  assert.equal(f.tasks.get("review").targetTurnId, "review-turn");
  assert.equal(f.events.filter(([type]) => type === "AgentWorkFailed").length, 0);
});

test("a user message waits through repeated busy probes and resumes in order with its original mode", async () => {
  const sent = [], waits = [
    {code:"SESSION_NOT_READY", reason:"SESSION_BUSY"}, {code:"SESSION_BUSY"},
    {code:"SESSION_NOT_READY", reason:"BINDING_RECOVERING"}, {code:"WORKSPACE_TRANSITION_IN_PROGRESS"},
    {code:"STORE_QUEUE_FULL", outcome:"not_submitted"}
  ];
  const f = fixture({sendUnifiedSessionMessage: async (_id, text, source, options) => {
    assert.equal(text, "Review你的方案");
    assert.equal(source.deliveryId, "delivery:first");
    assert.equal(options.selectedMode, false);
    if (waits.length) throw Object.assign(new Error("waiting"), {dispatchState:"not_sent"}, waits.shift());
    sent.push(options.agentTask.operationId);
    return {result:{turnId:"turn:first"}};
  }});
  f.add("first", {text:"Review你的方案", source:{type:"remote-client", deliveryId:"delivery:first"}, createdAt:"2026-12-12T12:00:00Z"});
  f.queue.registerRuntimeQueuedWork("session", "first", false);
  f.add("later", {source:{type:"desktop"}, createdAt:"2026-12-12T12:00:01Z"});
  const count = waits.length;
  for (let i = 0; i < count; i++) {
    await f.queue.drainAgentWork("session");
    const task = f.tasks.get("first");
    assert.equal(task.status, "queued");
    assert.equal(task.source.dispatchBlock.kind, "waiting");
    assert.equal(task.source.runtimeDispatchAttempted, undefined);
    assert.equal(f.tasks.get("later").status, "queued");
  }
  await Promise.all([f.queue.drainAgentWork("session"), f.queue.drainAgentWork("session")]);
  assert.deepEqual(sent, ["first"]);
  assert.equal(f.tasks.get("first").targetTurnId, "turn:first");
  assert.equal(f.tasks.get("first").source.dispatchBlock, undefined);
  assert.equal(f.events.some(([name]) => name === "AgentWorkFailed"), false);
});

test("publication wakes an unsent message once after a pending write, without a claim while busy", async () => {
  let ready = false;
  const f = fixture({hasDispatchContext: () => ready});
  const snapshot = f.deps.store.readRuntimeQueueSnapshot;
  f.deps.store.readRuntimeQueueSnapshot = async (...args) => ({
    ...await snapshot(...args), logical:{activeBinding:{bindingId:"binding",state:"active"},routingVersion:1}
  });
  f.add("waiting", {source:{type:"desktop"}});
  await f.queue.drainAgentWork("session");
  assert.equal(f.events.length, 0);
  assert.equal(f.sends.length, 0);
  ready = true;
  f.queue.contextPublished("different");
  f.queue.contextPublished("session");
  f.queue.contextPublished("session");
  assert.deepEqual(f.scheduled, [["session"]]);
  await f.queue.drainAgentWork(f.scheduled[0][0]);
  assert.equal(f.sends.length, 1);
});

test("a busy code cannot replay an uncertain or acknowledged provider submission", async () => {
  for (const evidence of [{dispatchState:"unknown"}, {dispatchAttempted:true}, {outcome:"unknown"}, {committed:true}]) {
    let calls = 0;
    const f = fixture({sendUnifiedSessionMessage:async () => {
      calls++;
      throw Object.assign(new Error("busy"), {code:"SESSION_BUSY"}, evidence);
    }});
    f.add("work", {source:{type:"desktop"}});
    await assert.rejects(f.queue.drainAgentWork("session"), {code:"SESSION_BUSY"});
    await f.queue.tickAgentWorkQueue({forceDiscovery:false});
    assert.equal(calls, 1);
    assert.equal(f.tasks.get("work").status, "running");
  }
});

test("pre-delivery failures retry three times, then fail and release the drain lock", async () => {
  const error = Object.assign(new Error("busy"), { code: "SESSION_BUSY" });
  const f = fixture({ sendUnifiedSessionMessage: async () => { throw error; } });
  f.add("work");
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await f.queue.drainAgentWork("session");
    assert.equal(f.tasks.get("work").status, "queued");
    assert.equal((await f.queue.runtimeQueuePosition("session", "work")), 1);
  }
  await assert.rejects(f.queue.drainAgentWork("session"), err => err === error);
  assert.equal(f.tasks.get("work").status, "failed");
  assert.equal(f.events.filter(([type]) => type === "AgentWorkFailed").length, 1);
  f.add("after-failure");
  await f.queue.drainAgentWork("session");
  assert.equal(f.tasks.get("after-failure").status, "queued", "failure did not retain the Session lock");
});

test("a timed out preparation retries the same work and releases the following message", async () => {
  const sends = [];
  const f = fixture({ sendUnifiedSessionMessage: async (_session, text) => {
    sends.push(text);
    if (text === "first") throw Object.assign(new Error("timeout"), { code: "STORE_QUEUE_TIMEOUT", dispatchState: "not_sent" });
    return { result: { turnId: "next-turn" } };
  } });
  f.add("first");
  f.add("second");
  for (let retry = 0; retry < 3; retry++) await f.queue.drainAgentWork("session");
  await assert.rejects(f.queue.drainAgentWork("session"), { code: "STORE_QUEUE_TIMEOUT" });
  await f.queue.drainAgentWork("session");
  assert.deepEqual(sends, ["first", "first", "first", "first", "second"]);
  assert.equal(f.tasks.get("second").targetTurnId, "next-turn");
});

test("already dispatched work is not retried and runtime instances do not share membership", async () => {
  const f = fixture({
    sendUnifiedSessionMessage: async () => { throw Object.assign(new Error("busy"), { code: "SESSION_BUSY" }); }
  });
  f.add("work", { targetTurnId: "existing-turn" });
  f.state.decision=()=>({allowed:false,code:"PROVIDER_RECEIPT_PENDING",kind:"blocked",message:"The previous dispatch is unresolved."});
  const other = createRuntimeAgentWorkQueue(f.deps);
  await other.tickAgentWorkQueue();
  assert.equal(f.tasks.get("work").status, "queued");
  await f.queue.drainAgentWork("session");
  await f.queue.drainAgentWork("session");
  assert.equal(f.tasks.get("work").status, "queued");
  assert.equal(f.tasks.get("work").source.dispatchBlock.code,"PROVIDER_RECEIPT_PENDING");
  assert.equal(f.sends.length,0);
  assert.equal((await f.queue.runtimeQueuePosition("session", "work")), 1);
});

test("unknown delivery and invalid send receipts never requeue or announce running execution", async () => {
  for (const code of ["MESSAGE_DELIVERY_ALREADY_CLAIMED", "PROVIDER_SEND_RECEIPT_INVALID", "PROVIDER_SEND_RECEIPT_CORRELATION_CONFLICT"]) {
    let sends = 0;
    const failure = Object.assign(new Error("uncertain dispatch"), { code, dispatchState: "unknown" });
    const f = fixture({ sendUnifiedSessionMessage: async () => { sends++; throw failure; } });
    f.add("work");
    await assert.rejects(f.queue.drainAgentWork("session"), error => error === failure);
    assert.equal(f.tasks.get("work").status, "running");
    assert.equal(f.tasks.get("work").executionEvidence.restartRecovery.state,"awaiting_provider_receipt");
    assert.equal(f.events.some(([type]) => type === "AgentWorkStarted"), false);
    await f.queue.drainAgentWork("session");
    assert.equal(sends, 1);
  }
});

test("orphaned dispatched work retains an unknown outcome without resending", async () => {
  const f = fixture();
  f.add("work", { status: "running", targetTurnId: "existing-turn" }, false);
  await f.queue.drainAgentWork("session");
  assert.equal(f.tasks.get("work").status, "running");
  assert.equal(f.tasks.get("work").executionEvidence.restartRecovery.state,"awaiting_provider_receipt");
  assert.equal(f.sends.length, 0);
  assert.equal(f.events.some(([type])=>type==="AgentWorkCompleted"),false);
  assert.equal(f.settled.length,0);
});

test("channel preflight migrates queue membership before dispatch", async () => {
  const f = fixture({
    sessionChannelService: {
      getDeliveryEnvelope: () => ({ message: {} }),
      resolveDeliveryRoute: () => ({ providerSessionId: "replacement", sessionId: "logical" })
    }
  });
  f.add("work", { kind: "collaboration", deliveryId: "delivery", source: { type: "session_channel" } });
  await f.queue.drainAgentWork("session");
  assert.equal(f.tasks.get("work").sessionId, "replacement");
  assert.equal(f.tasks.get("work").source.recipientSessionId, "logical");
  assert.equal((await f.queue.runtimeQueuePosition("session", "work")), 0);
  assert.equal((await f.queue.runtimeQueuePosition("replacement", "work")), 1);
  assert.deepEqual(f.scheduled, [["replacement", null, "work"]]);
  assert.equal(f.sends.length, 0);
});

test("missing channel envelopes fail closed and emit a terminal work event", async () => {
  const f = fixture();
  f.add("work", { kind: "collaboration", deliveryId: "delivery", source: { type: "session_channel" } });
  await f.queue.drainAgentWork("session");
  assert.equal(f.tasks.get("work").status, "failed");
  assert.match(f.tasks.get("work").lastError, /no longer has an envelope/);
  assert.equal(f.events[0][0], "AgentWorkFailed");
  assert.equal((await f.queue.runtimeQueuePosition("session", "work")), 0);
});

test("a failed Channel resume leaves the next mailbox operation dispatchable exactly once", async () => {
  let resumes = 0;
  const operation = createSessionChannelDeliveryOperation({
    store: { query: async () => "stopped", command: () => assert.fail("no admission") },
    resumeSession: async () => { resumes++; throw new Error("Internal error"); },
    sendMessage: () => assert.fail("no Channel send")
  });
  const f = fixture({
    sessionChannelService: {
      getDeliveryEnvelope: () => ({ message: {} }),
      resolveDeliveryRoute: () => ({ providerSessionId: "session", sessionId: "logical" })
    },
    dispatchSessionChannelDelivery: operation.dispatchSessionChannelDelivery
  });
  // Equal timestamps sort by task ID, which would put "next" before "work".
  f.add("work", { createdAt: "2026-01-01T00:00:00.000Z", kind: "collaboration", deliveryId: "delivery",
    source: { type: "session_channel" } });
  f.add("next", { createdAt: "2026-01-01T00:00:01.000Z", source: { type: "mailbox_event", mailboxMessageId: "mail:next" } });
  await assert.rejects(f.queue.drainAgentWork("session"), { code: "CHANNEL_PREPARATION_FAILED" });
  assert.equal(f.tasks.get("work").status, "failed");
  assert.equal(f.tasks.get("next").status, "queued");
  assert.equal(f.sends.length, 0);
  for (let i = 0; i < 3; i++) await f.queue.drainAgentWork("session");
  assert.equal(resumes, 1);
  assert.equal(f.tasks.get("next").targetTurnId, "turn");
  assert.equal(f.sends.length, 1);
});

test("verified channel dispatch writes the returned turn and publishes work started", async () => {
  const f = fixture({
    sessionChannelService: {
      getDeliveryEnvelope: () => ({ message: {} }),
      resolveDeliveryRoute: () => ({ providerSessionId: "session", sessionId: "logical" })
    },
    dispatchSessionChannelDelivery: async () => ({ status: "delivered", targetTurnId: "channel-turn" })
  });
  f.add("work", { kind: "collaboration", deliveryId: "delivery", source: { type: "session_channel" } });
  await f.queue.drainAgentWork("session");
  assert.equal(f.tasks.get("work").targetTurnId, "channel-turn");
  assert.equal(f.tasks.get("work").status, "running");
  assert.equal(f.events[0][0], "AgentWorkPreparing");
  assert.equal(f.events.at(-1)[0], "AgentWorkStarted");
  assert.equal(f.settled[0][0], "started");
  assert.equal(f.sends.length, 0);
});

test('mailbox dispatch blocks carry reasons once and clear on actual resumption',async()=>{
 let paused=true;
 const f=fixture();
 f.state.decision=()=>paused?{allowed:false,code:'MAILBOX_PAUSED',message:'邮箱已暂停',kind:'paused'}:{allowed:true};
 f.add('waiting');
 for(let i=0;i<4;i++) await f.queue.drainAgentWork('session');
 assert.equal(f.sends.length,0);assert.equal(f.tasks.get('waiting').source.dispatchBlock.code,'MAILBOX_PAUSED');
 assert.equal(f.events.filter(([type])=>type==='AgentWorkDispatchBlocked').length,1);
 paused=false;await f.queue.drainAgentWork('session');
 assert.equal(f.sends.length,1);assert.equal(f.tasks.get('waiting').source.dispatchBlock,undefined);
 assert.equal(f.events.filter(([type])=>type==='AgentWorkDispatchReady').length,1);
});

for(const type of ['role','running','unknown','transition','missing']) test(`non-dispatchable ${type} returns an explicit recoverable reason`,async()=>{
 const f=fixture();f.add('waiting');let expected;
 if(type==='role'){f.state.boundAgent=null;expected='SESSION_ROLE_UNBOUND';}
 if(type==='running'||type==='unknown'){
  f.add('old',{status:'running'});f.deps.inspectCollaborationSession=async()=>type==='running'?'running':'missing';expected=type==='running'?'SESSION_BUSY':'SESSION_STATE_UNAVAILABLE';
 }
 if(type==='transition'){f.state.decision=()=>({allowed:false,kind:'waiting',code:'WORKSPACE_TRANSITION_IN_PROGRESS'});expected='WORKSPACE_TRANSITION_IN_PROGRESS';}
 if(type==='missing'){f.state.session=()=>null;f.state.decision=()=>({allowed:false,kind:'blocked',code:'RECIPIENT_SESSION_NOT_FOUND'});expected='RECIPIENT_SESSION_NOT_FOUND';}
 const queue=createRuntimeAgentWorkQueue(f.deps);queue.registerRuntimeQueuedWork('session','waiting');
 await queue.drainAgentWork('session');
 assert.equal(f.sends.length,0);assert.equal(f.tasks.get('waiting').status,'queued');assert.equal(f.tasks.get('waiting').source.dispatchBlock.code,expected);
 assert.equal(f.events.find(([event])=>event==='AgentWorkDispatchBlocked')[1].reason.code,expected);
});

test('mailbox hard rejection fails the operation with its original reason',async()=>{
 const f=fixture();f.state.decision=()=>({allowed:false,code:'MAILBOX_MESSAGE_NOT_FOUND',message:'消息不存在',kind:'rejected'});
 f.add('missing');await f.queue.drainAgentWork('session');
 assert.equal(f.tasks.get('missing').status,'failed');assert.equal(f.events.find(([event])=>event==='AgentWorkFailed')[1].reason.code,'MAILBOX_MESSAGE_NOT_FOUND');
 assert.equal(f.sends.length,0);
});

test("identical mailbox waits skip the writer but a changed block and resumption are observed", async () => {
  let reason = { allowed: false, code: "PROVIDER_DISABLED", kind: "paused", message: "disabled" };
  const f = fixture({ providerDispatchDecision: () => reason });
  const record = f.deps.store.recordRuntimeQueueBlock;
  let writes = 0;
  f.deps.store.recordRuntimeQueueBlock = (...args) => { writes++; return record(...args); };
  f.add("mail", { source: { type: "mailbox_event", mailboxMessageId: "mailbox:1" } });
  for (let i = 0; i < 6; i++) await f.queue.drainAgentWork("session");
  assert.equal(writes, 1);
  reason = { ...reason, message: "disabled for this session" };
  await f.queue.drainAgentWork("session");
  assert.equal(writes, 2);
  reason = { allowed: true };
  await f.queue.drainAgentWork("session");
  assert.equal(f.sends.length, 1);
});

test('disabled providers pause queued work without consuming retries and enabling resumes it', async () => {
  let enabled = false;
  const f = fixture({ providerDispatchDecision: () => enabled ? { allowed: true }
    : { allowed: false, code: 'PROVIDER_DISABLED', kind: 'paused', message: 'disabled' } });
  f.add('message');
  for (let i = 0; i < 6; i++) await f.queue.drainAgentWork('session');
  assert.equal(f.tasks.get('message').status, 'queued');
  assert.equal(f.sends.length, 0);
  enabled = true;
  await f.queue.drainAgentWork('session');
  assert.equal(f.sends.length, 1);
});

for (const change of ['busy', 'cancelled', 'provider']) {
  test(`asynchronous claim revalidates ${change} before Provider dispatch`, async () => {
    let enabled = true;
    const f = fixture({
      providerDispatchDecision: () => enabled ? { allowed: true } : { allowed: false, code: 'PROVIDER_DISABLED', kind: 'paused', message: 'disabled' } });
    f.add('message');
    const claim=f.deps.store.claimRuntimeQueueOperation;
    f.deps.store.claimRuntimeQueueOperation = async item => {
      const claimed = await claim(item);
      if (change === 'busy') f.state.session = id => ({ id, status: 'running' });
      if (change === 'cancelled') f.writeWorkerSession(item.operationId, { status: 'cancelled' });
      if (change === 'provider') enabled = false;
      return claimed;
    };
    const queue = createRuntimeAgentWorkQueue({ ...f.deps, inspectCollaborationSession: async () => 'running' });
    queue.registerRuntimeQueuedWork('session', 'message');
    await queue.drainAgentWork('session');
    assert.equal(f.sends.length, 0);
    assert.equal(f.tasks.get('message').status, change === 'cancelled' ? 'cancelled' : 'queued');
  });
}

test('asynchronous claim tolerates reconciled stale running flags', async () => {
  const f = fixture();
  f.add('message');
  f.state.session = id => ({ id, status: 'running', external: { activeTurnId: 'stale' } });
  await f.queue.drainAgentWork('session');
  assert.equal(f.sends.length, 1);
});

test('known Session work dispatches while background discovery is stalled', async () => {
  const f=fixture();
  let finish;
  let scans=0;
  const pending=new Promise(resolve=>{finish=resolve;});
  const queue=createRuntimeAgentWorkQueue({...f.deps,sessionMailbox:{
    syncQueuedOperations:()=>{scans++;return pending;},
    canDispatchOperation:()=>true, validateOperation:()=>{}
  }});
  f.add('message');
  queue.registerRuntimeQueuedWork('session','message');
  const first=queue.tickAgentWorkQueue();
  const second=queue.tickAgentWorkQueue();
  try {
    for(let i=0;i<20 && !f.sends.length;i++) await new Promise(resolve=>setImmediate(resolve));
    assert.equal(scans,1);
    assert.equal(f.sends.length,1);
  } finally { finish(); await Promise.all([first,second]); }
});

test("a budget-paused message stays unsent while an independent question can run",async()=>{
  const f=fixture();f.state.decision=op=>op.operationId==='continue'?{allowed:false,kind:'paused',code:'VERIFICATION_BUDGET_EXHAUSTED',message:'预算用尽，不会自动继续',instructionId:'original',sessionId:'logical:root'}:{allowed:true};
  f.add('continue');f.add('question');await f.queue.drainAgentWork('session');
  assert.equal(f.tasks.get('continue').status,'queued');
  assert.equal(f.tasks.get('continue').source.dispatchBlock.kind,'paused');
  assert.equal(f.tasks.get('continue').source.dispatchBlock.instructionId,'original');
  assert.equal(f.sends.length,1);assert.equal(f.sends[0][1],'question');
  assert.ok(f.events.some(event=>event[0]==='AgentWorkDispatchBlocked'));
});

async function workerQueueFixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'corptie-runtime-watch-'));
  const paths = { dbPath: join(directory, 'state.sqlite'), configPath: join(directory, 'config.json'), dataRoot: directory };
  let store;
  t.after(async () => { await store?.close(); await rm(directory, { recursive: true, force: true }); });
  const action = action => new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./fixtures/providerEventFixtureWorker.mjs', import.meta.url), { workerData: { paths, action } });
    let result;
    worker.once('message', message => { result = message; });
    worker.once('error', reject);
    worker.once('exit', code => {
      if (code || result?.error || !result) reject(new Error(result?.error ?? `Fixture exited ${code}`));
      else resolve(result.value);
    });
  });
  await action('seed');
  const task = await action('queue');
  store = new AsyncCorptieStore({ ...paths, readConcurrency: 1, startupTimeoutMs: 15000, ...options });
  await store.initialize();
  return { store, task, action, paths };
}

test('the sole claimed Session stays watched after a post-claim policy read failure', { timeout: 40000 }, async t => {
  const { store, action } = await workerQueueFixture(t);
  const task = await action("queueAutonomous");
  let decisions = 0;
  const unavailable = Object.assign(new Error('policy read unavailable'), { code: 'STORE_READ_FAILED' });
  const f = fixture({ store, providerDispatchDecision: async () => {
    // The claim and following snapshot are real Worker operations. Fail only
    // after that snapshot has removed the claimed ID from queued membership.
    await store.getSession(task.sessionId);
    if (++decisions === 3) throw unavailable;
    return { allowed: true };
  } });
  f.queue.registerRuntimeQueuedWork(task.sessionId, task.operationId);
  await assert.rejects(f.queue.drainAgentWork(task.sessionId), error => error === unavailable);
  const claimed = await store.getAgentTask(task.operationId);
  assert.equal(claimed.status, 'running');
  assert.equal(claimed.source.runtimeDispatchAttempted, undefined);
  assert.equal(await f.queue.runtimeQueuePosition(task.sessionId, task.operationId), 0);
  assert.equal(f.sends.length, 0);
  // No new message, discovery registration or explicit Session drain wakes it.
  await f.queue.tickAgentWorkQueue();
  assert.equal(f.sends.length, 1);
  assert.equal((await store.getAgentTask(task.operationId)).targetTurnId, 'turn');
  await f.queue.tickAgentWorkQueue();
  assert.equal(f.sends.length, 1, 'recovery interest never registers a running task for dispatch');
});

test('a lost real preparation ACK is decided by its receipt and dispatches exactly once', { timeout: 40000 }, async t => {
  const { store, task, action } = await workerQueueFixture(t, {
    createWorker: testWorkerAt(new URL('./fixtures/runtimeQueueCrashWorker.mjs', import.meta.url))
  });
  const f = fixture({ store });
  f.queue.registerRuntimeQueuedWork(task.sessionId, task.operationId);
  // The writer died after committing, but its receipt survived, so the
  // preparation is a known fact: the dispatch proceeds instead of stalling on an
  // undecided intent, and it is never submitted twice.
  await f.queue.drainAgentWork(task.sessionId);
  assert.equal((await store.getAgentTask(task.operationId)).source.runtimeDispatchAttempted, true);
  assert.equal(f.sends.length, 1);
  await f.queue.tickAgentWorkQueue();
  await f.queue.tickAgentWorkQueue();
  const held = await store.getAgentTask(task.operationId);
  assert.equal(held.status, 'running');
  assert.equal(held.executionEvidence.restartRecovery.state, 'awaiting_provider_receipt');
  assert.equal((await store.getMessageDelivery('delivery:queue')).status, 'failed');
  assert.equal(await f.queue.runtimeQueuePosition(task.sessionId, task.operationId), 0);
  assert.equal(f.sends.length, 1, 'the confirmed dispatch is never resubmitted');
  await action('queueTerminal');
  await f.queue.tickAgentWorkQueue();
  assert.equal((await store.getAgentTask(task.operationId)).status, 'completed');
  assert.equal(f.sends.length, 1, 'a late durable terminal fact releases observation without replay');
});

test('retired checklist releases its claim and dispatches the following message in the same drain', async t => {
  const { store, task, action } = await workerQueueFixture(t);
  const retired = await action('retiredContinuation');
  const f = fixture({ store });
  for (const operation of [retired, task]) f.queue.registerRuntimeQueuedWork(operation.sessionId, operation.operationId);
  await f.queue.drainAgentWork(task.sessionId);
  const settled = await store.getAgentTask(retired.operationId);
  assert.equal(settled.status, 'failed');
  assert.equal(settled.source.dispatchBlock.code, 'CHECKLIST_CONTINUATION_RETIRED');
  assert.equal(settled.source.runtimeDispatchAttempted, undefined);
  assert.deepEqual(f.sends.map(call => call[1]), [task.text]);
});

for (const attempted of [false, true]) {
  test(`restart reconciles retired checklist with previous receipt wait, attempted=${attempted}`, async t => {
    const { store, paths, action, task } = await workerQueueFixture(t);
    const retired = await action(attempted ? 'restartAttempted' : 'restartRetired');
    for (let boot = 0; boot < 2; boot++) {
      const { queued } = await recoverStartupExecutionOffMainThread(paths);
      const result = await store.getAgentTask(retired.operationId);
      assert.equal(result.status, attempted ? 'running' : 'failed');
      assert.equal(result.executionEvidence.restartRecovery.state, attempted ? 'awaiting_provider_receipt' : 'not_sent');
      assert.deepEqual(queued, [[task.operationId, task.sessionId]]);
    }
  });
}

test('a timed-out settlement preserves the original failure and retries bookkeeping before another dispatch', async () => {
  const primary = Object.assign(new Error('context unavailable'), { code:'STORE_QUEUE_TIMEOUT', stage:'context_assembly', dispatchState:'not_sent' });
  let attempts = 0;
  const f = fixture({sendUnifiedSessionMessage:async () => { attempts++; throw primary; }});
  const settle = f.deps.store.settleRuntimeQueueDispatch;
  f.deps.store.settleRuntimeQueueDispatch = async () => { throw Object.assign(new Error('writer busy'),{outcome:'not_submitted'}); };
  f.add('message');
  await assert.rejects(f.queue.drainAgentWork('session'), e => e === primary);
  f.deps.store.settleRuntimeQueueDispatch = settle;
  await f.queue.drainAgentWork('session');
  assert.equal(attempts,1);
  assert.equal(f.tasks.get('message').status,'queued');
  assert.match(f.tasks.get('message').lastError,/准备消息上下文失败/);
});

test("a busy provider releases its unsent claim and the worker can claim the same delivery once", async t => {
  const {store,task} = await workerQueueFixture(t);
  let busy = true;
  const sent = [];
  const deliveryId = "delivery:queue";
  const f = fixture({store, sendUnifiedSessionMessage:async sessionId => {
    const claim = await store.beginMessageDispatch({sessionId, deliveryId, reference:{bindingId:"binding:one"},
      startedAt:new Date().toISOString()});
    assert.equal(claim.allowed, true);
    if (busy) throw Object.assign(new Error("previous turn"), {code:"SESSION_BUSY", dispatchAttempted:true,
      dispatchState:"not_sent", unsentDeliveryId:deliveryId});
    sent.push(claim.delivery.deliveryId);
    return { result:{ turnId:"turn:next" } };
  }});
  f.queue.registerRuntimeQueuedWork(task.sessionId, task.operationId);
  await f.queue.drainAgentWork(task.sessionId);
  const waiting = await store.getMessageDelivery(deliveryId);
  assert.equal(waiting.status, "queued");
  assert.equal(waiting.attemptCount, 0);
  assert.equal(waiting.lastAttemptAt, null);
  assert.equal((await store.getAgentTask(task.operationId)).source.dispatchBlock.kind, "waiting");
  busy = false;
  await f.queue.drainAgentWork(task.sessionId);
  assert.deepEqual(sent, [deliveryId]);
  assert.equal((await store.getAgentTask(task.operationId)).targetTurnId, "turn:next");
  assert.equal((await store.getMessageDelivery(deliveryId)).attemptCount, 1);
});

test('a claimed user message fails once even when its error is known to precede native submission', async t => {
  const {store,task} = await workerQueueFixture(t);
  let attempts = 0;
  const deliveryId = 'delivery:queue';
  const f = fixture({store, sendUnifiedSessionMessage: async sessionId => {
    const claim = await store.beginMessageDispatch({sessionId, deliveryId, reference:{bindingId:'binding:one'},
      startedAt:new Date().toISOString()});
    assert.equal(claim.allowed,true);
    if (++attempts === 1) throw Object.assign(new Error('writer busy'),{code:'STORE_QUEUE_TIMEOUT',
      stage:'context_assembly', dispatchState:'not_sent', unsentDeliveryId:deliveryId});
    return {result:{turnId:'new-turn'}};
  }});
  f.queue.registerRuntimeQueuedWork(task.sessionId,task.operationId);
  await assert.rejects(f.queue.drainAgentWork(task.sessionId), { code: "STORE_QUEUE_TIMEOUT" });
  assert.equal((await store.getAgentTask(task.operationId)).status, 'failed');
  assert.equal((await store.getMessageDelivery(deliveryId)).status, 'failed');
  await f.queue.drainAgentWork(task.sessionId);
  assert.equal(attempts, 1);
  assert.equal((await store.getMessageDelivery(deliveryId)).attemptCount, 1);
});

test("live admission acknowledges before the Provider responds and a busy response holds the successor", async () => {
  const f = fixture(), blocked = Promise.withResolvers(), sent = [];
  const reference = {sessionId:"session", bindingId:"binding", routingVersion:1, metadata:{session:{id:"session"}}};
  f.deps.store.command = async (_method, [input, options]) => ({
    task:f.add(input.messageId, {source:input.source, status:options.dispatchStartedAt ? "running" : "queued"}, false)
  });
  f.deps.store.projectLiveMessageStart = (_id, id) => ({task:f.writeWorkerSession(id, {status:"running"})});
  const queue = createRuntimeAgentWorkQueue({...f.deps, sendUnifiedSessionMessage:async (_id, text, source, options) => {
    if (text === "one" && options.activeAdmission) {
      await blocked.promise;
      throw Object.assign(new Error("prior turn"), {code:"SESSION_BUSY", dispatchState:"not_sent"});
    }
    sent.push(text);
    const result = {turnId:"turn:"+text, delivery:"accepted"};
    options.activeAdmission?.submitted.resolve(result);
    return {result};
  }});
  const send = text => queue.admitActiveUserMessage({messageId:text, sessionId:"session",
    deliveryId:"delivery:"+text, text, source:{type:"remote-client"}}, reference, () => {}, false, undefined, {});
  const first = await send("one");
  assert.equal(first.memoryAccepted, true);
  const second = await send("two");
  assert.equal(second.task.status, "queued");
  await second.projection;
  blocked.resolve();
  await queue.flushLiveWrites();
  assert.equal(f.tasks.get("one").status, "queued");
  assert.deepEqual(sent, []);
  await queue.drainAgentWork("session");
  assert.deepEqual(sent, ["one"]);
  f.state.terminal = task => task.operationId === "one" ? {status:"completed"} : null;
  await queue.tickAgentWorkQueue({forceDiscovery:false});
  await queue.flushLiveWrites();
  assert.deepEqual(sent, ["one", "two"]);
});

for (const providerId of ["codex-app-server", "claude-sdk", "openclacky", "antigravity"]) {
  test(`${providerId}: a failed live send without a Turn waits for its stored outcome and rechecks availability`, async () => {
    const sent = [], sessionId = "session";
    const reference = { sessionId, providerId, providerSessionId: "thread", bindingId: "binding", routingVersion: 1,
      metadata: { session: { id: sessionId, external: { provider: providerId } } } };
    let enabled = true;
    const f = fixture({
      providerDispatchDecision: () => enabled ? { allowed: true } : { allowed: false, kind: "paused", code: "PROVIDER_DISABLED" },
      async sendUnifiedSessionMessage(_id, text, _source, { activeAdmission }) {
        sent.push(text);
        if (text === "first") throw Object.assign(new Error("Missing receipt"), { dispatchState: "unknown" });
        const result = { delivery: "accepted", turnId: text };
        activeAdmission?.submitted.resolve(result);
        return { result };
      }
    });
    const { queue } = f;
    f.deps.store.command = async (_method, [input, options]) => ({
      task: f.add(input.text, { source: input.source, status: options.dispatchStartedAt ? "running" : "queued" }, false)
    });
    f.deps.store.projectLiveMessageStart = (_id, id) => ({ task: f.writeWorkerSession(id, { status: "running" }) });
    const send = text => queue.admitActiveUserMessage({ sessionId, text, messageId: text, deliveryId: text,
      source: { type: "remote-client" } }, reference, () => {}, false, null, {});
    assert.equal((await send("first")).memoryAccepted, true);
    await (await send("next")).projection;
    await queue.flushLiveWrites();
    assert.equal(f.tasks.get("first").executionEvidence.restartRecovery.state, "awaiting_provider_receipt");
    await queue.tickAgentWorkQueue({ forceDiscovery: false });
    assert.deepEqual(sent, ["first"]);
    enabled = false;
    f.writeWorkerSession("first", { status: "completed", targetTurnId: "confirmed-late" });
    await queue.tickAgentWorkQueue({ forceDiscovery: false });
    await queue.flushLiveWrites();
    assert.equal(f.tasks.get("next").source.dispatchBlock.code, "PROVIDER_DISABLED");
    assert.deepEqual(sent, ["first"]);
    enabled = true;
    await queue.drainAgentWork(sessionId);
    assert.deepEqual(sent, ["first", "next"]);
  });
}

test("an admission rollback and a worker outage cannot reorder queued messages or repeat a live send", async () => {
  const attempts = [], sent = [], stored = [];
  const reference = { sessionId: "chat", providerId: "test", providerSessionId: "native", routingVersion: 1,
    bindingId: "binding", metadata: { session: { id: "chat" } } };
  const queue = createRuntimeAgentWorkQueue({
    store: {
      command(method, [input]) {
        assert.equal(method, "admitUserMessage");
        attempts.push(input.messageId);
        if (attempts.length === 1) throw Object.assign(new Error("rollback"), { code: "STORE_WRITE_NOT_COMMITTED" });
        if (attempts.length === 2) throw Object.assign(new Error("restart"),
          { code: "STORE_WORKER_UNAVAILABLE", outcome: "not_submitted" });
        stored.push(input.messageId);
        return { task: { operationId: input.messageId } };
      },
      projectLiveMessageStart: (_session, operationId) => ({ task: { operationId } }),
      settleRuntimeQueueDispatch() {}, projectLiveMessageEnd() {}
    },
    async sendUnifiedSessionMessage(_id, text, _source, { activeAdmission }) {
      sent.push(text);
      const result = { delivery: "accepted", turnId: text };
      activeAdmission.submitted.resolve(result);
      return { result };
    }
  });
  const send = text => queue.admitActiveUserMessage({ messageId: text, deliveryId: text, text, source: {} },
    reference, () => {}, false, null, {});
  const a = await send("a");
  const b = await send("b");
  assert.equal(b.task.status, "queued");
  const end = turnId => queue.receiveLiveProviderEvent("test", "native", () => ({ type: "turn.completed",
    turnId, bindingId: "binding", routingVersion: 1 }));
  end("a");
  assert.equal(queue.liveAdmissionForEvent({ ...reference, turnId: "a" }), a.projection);
  assert.equal(queue.liveAdmissionForEvent({ ...reference, turnId: "a", routingVersion: 2 }), undefined);
  await queue.flushLiveWrites();
  end("b");
  await queue.flushLiveWrites();
  assert.deepEqual(attempts, ["a", "a", "a", "b"]);
  assert.deepEqual(stored, ["a", "b"]);
  assert.deepEqual(sent, ["a", "b"]);
});

test("busy ordinary Session acknowledges the queued message before its background write", async () => {
  const commit = Promise.withResolvers(), scheduled = Promise.withResolvers();
  const queue = createRuntimeAgentWorkQueue({
    store: { command(method, [input, options]) {
      assert.equal(method, "admitUserMessage");
      assert.equal(input.messageId, "next");
      assert.deepEqual(options, { requireBoundRole: true });
      return commit.promise;
    } },
    scheduleAgentWorkDrain: (sessionId, _trace, operationId) => scheduled.resolve([sessionId, operationId]),
    sendUnifiedSessionMessage: () => assert.fail("a queued message cannot overtake the active turn")
  });
  const accepted = await queue.admitActiveUserMessage({messageId: "next", agentId: "role", source: {type: "remote-client"}},
    {metadata: {session: {id: "chat"}}}, () => {}, false, null, {busy: true});
  assert.equal(accepted.memoryAccepted, true);
  assert.equal(accepted.task.status, "queued");
  commit.resolve({task: accepted.task});
  assert.deepEqual(await scheduled.promise, ["chat", "next"]);
});

for (const timedOut of [false, true]) test(`a repeated terminal releases only its own turn (receipt timed out: ${timedOut})`, async () => {
  const first = Promise.withResolvers(), second = Promise.withResolvers(), both = [];
  const reference = {sessionId:"chat", providerId:"local", providerSessionId:"thread", routingVersion:1,
    bindingId:"binding", metadata:{session:{id:"chat"}}};
  const queue = createRuntimeAgentWorkQueue({
    logError:()=>{}, store:{ command:async (_method,[input])=>({task:{operationId:input.messageId}}),
      readRuntimeQueueSnapshot:async()=>({queued:[],session:{id:"chat",status:"complete"}}),
      settleRuntimeQueueDispatch:async()=>{}, projectLiveMessageStart:async()=>({task:{operationId:"B"}}),
      projectLiveMessageEnd:async()=>{} },
    async sendUnifiedSessionMessage(_id,text,_source,{activeAdmission}){
      both.push(text);
      if(text === "A") {
        await first.promise;
        if (timedOut) throw Object.assign(new Error("receipt timeout"), {
          code:"PROVIDER_DISPATCH_TIMEOUT", dispatchAttempted:true, dispatchState:"unknown", providerTurnId:"A"
        });
      }
      const result={delivery:"accepted",turnId:text};
      activeAdmission.submitted.resolve(result);
      if(text === "B") second.resolve();
      return {result};
    }
  });
  const send=text=>queue.admitActiveUserMessage({messageId:text,deliveryId:text,text,source:{}},reference,()=>{},false,null,{});
  const end=()=>queue.receiveLiveProviderEvent("local","thread",()=>({type:"turn.completed",turnId:"A",bindingId:"binding",routingVersion:1}));
  const a=send("A");
  await send("cancelled");
  await send("B");
  await queue.withLiveQueueRemoval("chat","cancelled",async()=>true);
  if (!timedOut) { end(); end(); }
  first.resolve();
  if (timedOut) {
    assert.equal((await a).memoryAccepted,true);
    queue.receiveLiveProviderEvent("local","thread",()=>({type:"turn.completed",turnId:"unrelated",bindingId:"binding",routingVersion:1}));
    assert.deepEqual(both, ["A"]);
    end();
    await queue.flushLiveWrites();
    assert.deepEqual(both, ["A"], "live notification alone cannot authorize a successor");
    await queue.drainAgentWork("chat");
  } else await a;
  await second.promise;
  end();
  await queue.tickAgentWorkQueue({forceDiscovery:false});
  assert.deepEqual(both,["A","B"]);
});

test("memory queued successor dispatches once after prior work clears with its admission write still held", async () => {
  const f = fixture(), gate = Promise.withResolvers(), sent = [];
  const reference = {sessionId:"session", bindingId:"binding", routingVersion:1, metadata:{session:{id:"session"}}};
  const input = {sessionId:"session", messageId:"later", deliveryId:"delivery:later", text:"later", source:{type:"desktop"}};
  const task = {operationId:"later", sessionId:"session", status:"queued", source:input.source};
  f.deps.store.command = () => gate.promise;
  f.deps.store.projectLiveMessageStart = () => ({task});
  const queue = createRuntimeAgentWorkQueue({...f.deps, sendUnifiedSessionMessage:async (_id, _text, _source, options) => {
    sent.push(options.agentTask.operationId);
    const result = {turnId:"next",delivery:"accepted"};
    options.activeAdmission.submitted.resolve(result);
    return {result};
  }});
  const accepted = await queue.admitActiveUserMessage(input, reference, () => {}, false, undefined, {busy:true});
  assert.equal(accepted.memoryAccepted, true);
  assert.deepEqual(sent, []);
  await queue.drainAgentWork("session");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sent, ["later"]);
  gate.resolve({task});
  await queue.flushLiveWrites();
});

test("a stable pending receipt does not re-evaluate each successor, and a completed predecessor releases it", async () => {
  const f = fixture();
  let checks = 0;
  f.state.decision = () => { checks++; return { allowed: true }; };
  f.add("previous", { status: "running", executionEvidence: { restartRecovery: { state: "awaiting_provider_receipt" } } }, false);
  f.add("following");
  await f.queue.drainAgentWork("session");
  assert.equal(f.tasks.get("following").source.dispatchBlock.code, "PREVIOUS_MESSAGE_RECEIPT_PENDING");
  const before = checks;
  for (let tick = 0; tick < 5; tick++) await f.queue.drainAgentWork("session");
  assert.equal(checks, before);
  assert.equal(f.sends.length, 0);
  f.writeWorkerSession("previous", { status: "completed" });
  await f.queue.drainAgentWork("session");
  assert.equal(f.sends.length, 1);
  assert.equal(f.sends[0][1], "following");
});
