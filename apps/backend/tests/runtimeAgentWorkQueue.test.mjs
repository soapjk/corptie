import {testWorkerAt} from "./helpers/testWorkerAt.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AsyncCorptieStore } from "../src/store/asyncCorptieStore.mjs";
import { createRuntimeAgentWorkQueue } from "../src/runtime/runtimeAgentWorkQueue.mjs";
import { automaticWorktreeMutationActive } from "../src/application/worktreeAutoFollowService.mjs";

for (const phase of ["awaiting_session_idle", "awaiting_integration_acceptance"]) {
test(`a paused integration yields its verified safe source so queued work can run: ${phase}`, async () => {
  const job = { id: "integration", status: "paused", phase, details: {
    plan: { orchestration: {}, reservedWorktreeIds: ["source", "target"] },
    dispatchSafety: { safeWorktrees: [{ worktreeId: "source" }], blockedWorktreeIds: ["target"] }
  } };
  const store = { getLogicalSessionByLegacySessionId: () => ({ repositoryId: "repo", activeWorkspaceId: "source" }),
    getLatestWorktreeIntegrationJob: () => job };
  const f = fixture({ isWorkspaceMutationActive: () => automaticWorktreeMutationActive(store, { sessionId: "session" }) });
  f.add("message");
  await f.queue.drainAgentWork("session");
  assert.equal(f.sends.length, 1);
  assert.equal(f.tasks.get("message").status, "running");
  store.getLogicalSessionByLegacySessionId = () => ({ repositoryId: "repo", activeWorkspaceId: "target" });
  assert.equal(automaticWorktreeMutationActive(store, { sessionId: "session" }), true);
});
}

test("integration starting during an asynchronous route probe prevents claiming queued work", async () => {
  let mutating = false;
  const f = fixture({ isWorkspaceMutationActive: () => mutating });
  // Active-run reconciliation is an asynchronous boundary before claim.
  f.state.session = id => ({ id, status: "running", external: { activeTurnId: "old" } });
  // Recreate with a probe that observes the run settling as integration starts.
  const queue = createRuntimeAgentWorkQueue({ ...f.deps,
    inspectCollaborationSession: async () => { mutating = true; return "idle"; } });
  f.add("message");
  queue.registerRuntimeQueuedWork("session", "message");
  await queue.drainAgentWork("session");
  assert.equal(f.tasks.get("message").status, "queued");
  assert.equal(f.sends.length, 0);
});

test("automatic Worktree mutation holds messages without claiming or exhausting retries", async () => {
  let mutating = true;
  const f = fixture({ isWorkspaceMutationActive: () => mutating });
  f.add("message");
  for (let i = 0; i < 10; i++) await f.queue.drainAgentWork("session");
  assert.equal(f.tasks.get("message").status, "queued");
  assert.equal(f.sends.length, 0);
  mutating = false;
  await f.queue.drainAgentWork("session");
  assert.equal(f.sends.length, 1);
});

test("a held execution ahead of a direct message does not block that user's turn", async () => {
  const f = fixture({ inspectWorkspaceDispatchBlocker: (_id, operation) => operation.source.type === "desktop"
    ? null : { reason: "WORKTREE_CONFLICT_OR_RECOVERY", message: "冲突待处理" } });
  const task = f.add("autonomous", {source:{type:"mailbox_event"}});
  f.add("user", {source:{type:"desktop",dispatchBlock:{code:"WORKTREE_CONFLICT_OR_RECOVERY",kind:"waiting"}}});
  await f.queue.drainAgentWork("session");
  assert.equal(f.tasks.get(task.taskId).status,"queued");
  assert.equal(f.tasks.get(task.taskId).source.dispatchBlock.code,"WORKTREE_CONFLICT_OR_RECOVERY");
  assert.equal(f.sends.length,1);assert.equal(f.sends[0][1],"user");
  assert.equal(f.tasks.get("user").source.dispatchBlock,undefined);
});

function fixture(overrides = {}) {
  // This is a host orchestration contract fixture. Transactional authorization
  // and compare-and-set races are exercised separately with the real Worker.
  const tasks = new Map(), events = [], sends = [], syncs = [], settled = [], scheduled = [], reads = [];
  const state = { session: id => ({ id, status: 'idle' }), boundAgent: { agentId: 'agent' },
    terminal: () => null, decision: () => ({ allowed: true }) };
  const copy = value => value == null ? value : structuredClone(value);
  const writeTask = (id, patch) => { const value={...tasks.get(id),...patch};tasks.set(id,value);return copy(value); };
  const emit = (type, task, extra={}) => events.push([type,{sessionId:task.sessionId,task:copy(task),...extra}]);
  const markUnknown = task => writeTask(task.taskId,{executionEvidence:{...task.executionEvidence,restartRecovery:{state:'outcome_unknown'}}});
  const store = {
    async readRuntimeQueueSnapshot(sessionId, ids) {
      reads.push({sessionId,limit:ids.length});
      const running=[...tasks.values()].find(row=>row.sessionId===sessionId&&row.status==='running');
      return copy({session:state.session(sessionId),boundAgent:state.boundAgent,running,terminal:running?state.terminal(running):null,
        runIdentity:JSON.stringify(state.session(sessionId)),queued:ids.map(id=>tasks.get(id)).filter(row=>row?.sessionId===sessionId&&row.status==='queued')});
    },
    async decideRuntimeQueueOperation(task) { return {task:copy(tasks.get(task.taskId)),decision:await state.decision(task)}; },
    async recordRuntimeQueueBlock(task, reason) {
      if(!task)return null;
      const live=tasks.get(task.taskId);
      if(!live||['failed','completed','cancelled'].includes(live.status)||reason.allowed)return copy(live);
      if(JSON.stringify(live.source.dispatchBlock)===JSON.stringify(reason))return copy(live);
      const value=writeTask(task.taskId,{status:reason.kind==='rejected'?'failed':live.status,lastError:reason.message,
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
      return tasks.get(task.taskId)?.status==='queued'?writeTask(task.taskId,{status:'running'}):null;
    },
    async prepareRuntimeQueueDispatch(task, input) {
      const live=tasks.get(task.taskId);
      if(live?.status!=='running'||live.targetTurnId)return null;
      if(!input.hostDecision.allowed||(state.session(task.sessionId)?.status==='running'&&!input.reconciledIdle)){
        const waiting=writeTask(task.taskId,{status:'queued'});
        return {prepared:false,task:await store.recordRuntimeQueueBlock(waiting,!input.hostDecision.allowed?input.hostDecision:{allowed:false,code:'SESSION_STATE_CHANGED',kind:'waiting'})};
      }
      const {dispatchBlock,...source}=live.source;
      const prepared=writeTask(task.taskId,{source:{...source,runtimeDispatchAttempted:true}});
      if(dispatchBlock)emit('AgentWorkDispatchReady',prepared);
      emit('AgentWorkPreparing',prepared);return {prepared:true,task:prepared};
    },
    async settleRuntimeQueueDispatch(task,outcome) {
      const live=tasks.get(task.taskId);
      if(live?.status!=='running')return null;
      if(outcome.state==='unknown')return markUnknown(live);
      if(outcome.state==='started'){
        const value=writeTask(task.taskId,{targetTurnId:outcome.turnId});emit('AgentWorkStarted',value);settled.push(['started',value]);return value;
      }
      const {runtimeDispatchAttempted,...source}=live.source;
      const value=writeTask(task.taskId,{status:outcome.state==='not_dispatched'?'queued':'running',source});
      return store.recordRuntimeQueueBlock(value,{allowed:false,code:outcome.code,kind:outcome.state==='not_dispatched'?(outcome.kind??'waiting'):'rejected',message:outcome.message});
    },
    async recoverRuntimeQueueOperation(task) {
      const live=tasks.get(task.taskId);
      if(live?.status!=='running')return null;
      const terminal=state.terminal(live);
      if(terminal){const value=writeTask(task.taskId,{status:terminal.status,lastError:terminal.failure?.message??null});emit('AgentWorkCompleted',value);settled.push(['settled',value]);return value;}
      if(live.targetTurnId||live.source.runtimeDispatchAttempted||live.executionEvidence?.restartRecovery?.state==='outcome_unknown')return markUnknown(live);
      const value=writeTask(task.taskId,{status:'queued'});settled.push(['requeued',value]);return value;
    },
    async rerouteRuntimeQueueOperation(task,route){return writeTask(task.taskId,{sessionId:route.providerSessionId,source:{...task.source,recipientSessionId:route.sessionId}});}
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
  function add(id,patch={},admitted=true){const task={taskId:id,sessionId:'session',agentId:'agent',kind:'user',text:id,source:{},status:'queued',priority:0,createdAt:new Date().toISOString(),...patch};tasks.set(id,task);if(admitted)queue.registerRuntimeQueuedWork(task.sessionId,id);return task;}
  return {queue,add,tasks,events,sends,syncs,settled,scheduled,reads,deps,state,writeTask};
}

test("an unknown database commit is never marked failed or redispatched after an idle probe", async () => {
  let attempts = 0;
  const uncertain = Object.assign(new Error("acknowledgment lost"), { code: "STORE_WRITE_OUTCOME_UNKNOWN", outcome: "unknown" });
  const f = fixture({ sendUnifiedSessionMessage: async () => { attempts++; throw uncertain; } });
  f.add("uncertain");
  await assert.rejects(f.queue.drainAgentWork("session"), { code: "STORE_WRITE_OUTCOME_UNKNOWN" });
  assert.equal(f.tasks.get("uncertain").status, "running");
  assert.equal(f.events.some(([type]) => type === "AgentWorkFailed"), false);
  f.add("following");
  await f.queue.drainAgentWork("session");
  await f.queue.drainAgentWork("session");
  assert.equal(attempts, 1);
  assert.equal(f.tasks.get("following").status, "queued");
  // A durable completion, not an empty Provider probe, releases the hold.
  f.writeTask("uncertain", { status: "completed", targetTurnId: "proven-turn" });
  await assert.rejects(f.queue.drainAgentWork("session"), { code: "STORE_WRITE_OUTCOME_UNKNOWN" });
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
  f.state.terminal = task => task.taskId === "retained" ? { status: "completed" } : null;
  await f.queue.drainAgentWork("session");
  assert.equal(f.tasks.get("retained").status, "completed");
  assert.equal(f.sends.length, 0, "terminal reconciliation never replays the retained send");
});

test("an idle probe cannot cancel work already settled by its own turn", async () => {
  const f = fixture();
  f.add("old", {status:"running",targetTurnId:"turn:old"});
  const queue = createRuntimeAgentWorkQueue({...f.deps,inspectCollaborationSession:async () => {
    f.writeTask("old",{status:"completed"});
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
  assert.deepEqual(f.syncs, ["channel", "collaboration"]);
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
  f.state.decision=()=>({allowed:false,code:"DISPATCH_OUTCOME_UNKNOWN",kind:"blocked",message:"The previous dispatch is unresolved."});
  const other = createRuntimeAgentWorkQueue(f.deps);
  await other.tickAgentWorkQueue();
  assert.equal(f.tasks.get("work").status, "queued");
  await f.queue.drainAgentWork("session");
  await f.queue.drainAgentWork("session");
  assert.equal(f.tasks.get("work").status, "queued");
  assert.equal(f.tasks.get("work").source.dispatchBlock.code,"DISPATCH_OUTCOME_UNKNOWN");
  assert.equal(f.sends.length,0);
  assert.equal((await f.queue.runtimeQueuePosition("session", "work")), 1);
});

test("unknown delivery and invalid send receipts never requeue or announce running execution", async () => {
  for (const code of ["DELIVERY_UNKNOWN", "PROVIDER_SEND_RECEIPT_INVALID", "PROVIDER_SEND_RECEIPT_CORRELATION_CONFLICT"]) {
    let sends = 0;
    const failure = Object.assign(new Error("uncertain dispatch"), { code, dispatchState: "unknown" });
    const f = fixture({ sendUnifiedSessionMessage: async () => { sends++; throw failure; } });
    f.add("work");
    await assert.rejects(f.queue.drainAgentWork("session"), error => error === failure);
    assert.equal(f.tasks.get("work").status, "running");
    assert.equal(f.tasks.get("work").executionEvidence.restartRecovery.state,"outcome_unknown");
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
  assert.equal(f.tasks.get("work").executionEvidence.restartRecovery.state,"outcome_unknown");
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

for(const type of ['role','worktree','running','unknown','transition','missing']) test(`non-dispatchable ${type} returns an explicit recoverable reason`,async()=>{
 const f=fixture();f.add('waiting');let expected;
 if(type==='role'){f.state.boundAgent=null;expected='SESSION_ROLE_UNBOUND';}
 if(type==='worktree'){f.deps.inspectWorkspaceDispatchBlocker=()=>({reason:'WORKTREE_CONFLICT_OR_RECOVERY',message:'工作区有冲突'});expected='WORKTREE_CONFLICT_OR_RECOVERY';}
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

for (const change of ['workspace', 'busy', 'cancelled', 'provider']) {
  test(`asynchronous claim revalidates ${change} before Provider dispatch`, async () => {
    let mutating = false, enabled = true;
    const f = fixture({ isWorkspaceMutationActive: () => mutating,
      providerDispatchDecision: () => enabled ? { allowed: true } : { allowed: false, code: 'PROVIDER_DISABLED', kind: 'paused', message: 'disabled' } });
    f.add('message');
    const claim=f.deps.store.claimRuntimeQueueOperation;
    f.deps.store.claimRuntimeQueueOperation = async item => {
      const claimed = await claim(item);
      if (change === 'workspace') mutating = true;
      if (change === 'busy') f.state.session = id => ({ id, status: 'running' });
      if (change === 'cancelled') f.writeTask(item.taskId, { status: 'cancelled' });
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

test('workspace changes during worker claim release the reservation before Provider execution',async()=>{
  let mutating=false;
  const f=fixture({isWorkspaceMutationActive:()=>mutating});
  const claim=f.deps.store.claimRuntimeQueueOperation;
  f.deps.store.claimRuntimeQueueOperation=async item=>{
    const claimed=await claim(item);
    mutating=true;
    return claimed;
  };
  f.add('message');
  await f.queue.drainAgentWork('session');
  assert.equal(f.sends.length,0);
  assert.equal(f.tasks.get('message').status,'queued');
});


test("a budget-paused message stays unsent while an independent question can run",async()=>{
  const f=fixture();f.state.decision=op=>op.taskId==='continue'?{allowed:false,kind:'paused',code:'VERIFICATION_BUDGET_EXHAUSTED',message:'预算用尽，不会自动继续',instructionId:'original',sessionId:'logical:root'}:{allowed:true};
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
  return { store, task, action };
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
  f.queue.registerRuntimeQueuedWork(task.sessionId, task.taskId);
  await assert.rejects(f.queue.drainAgentWork(task.sessionId), error => error === unavailable);
  const claimed = await store.getAgentTask(task.taskId);
  assert.equal(claimed.status, 'running');
  assert.equal(claimed.source.runtimeDispatchAttempted, undefined);
  assert.equal(await f.queue.runtimeQueuePosition(task.sessionId, task.taskId), 0);
  assert.equal(f.sends.length, 0);
  // No new message, discovery registration or explicit Session drain wakes it.
  await f.queue.tickAgentWorkQueue();
  assert.equal(f.sends.length, 1);
  assert.equal((await store.getAgentTask(task.taskId)).targetTurnId, 'turn');
  await f.queue.tickAgentWorkQueue();
  assert.equal(f.sends.length, 1, 'recovery interest never registers a running task for dispatch');
});

test('a lost real preparation ACK is observed and durably held without another message or Provider probe', { timeout: 40000 }, async t => {
  const { store, task, action } = await workerQueueFixture(t, {
    createWorker: testWorkerAt(new URL('./fixtures/runtimeQueueCrashWorker.mjs', import.meta.url))
  });
  let probes = 0;
  const f = fixture({ store, inspectCollaborationSession: async () => {
    probes++;
    throw new Error('an unconfirmed dispatch intent must not depend on a Provider probe');
  } });
  f.queue.registerRuntimeQueuedWork(task.sessionId, task.taskId);
  await assert.rejects(f.queue.drainAgentWork(task.sessionId), { code: 'STORE_WRITE_OUTCOME_UNKNOWN', outcome: 'unknown' });
  assert.equal((await store.getAgentTask(task.taskId)).source.runtimeDispatchAttempted, true);
  assert.equal(await f.queue.runtimeQueuePosition(task.sessionId, task.taskId), 0);
  await f.queue.tickAgentWorkQueue();
  await f.queue.tickAgentWorkQueue();
  const held = await store.getAgentTask(task.taskId);
  assert.equal(held.status, 'running');
  assert.equal(held.executionEvidence.restartRecovery.state, 'outcome_unknown');
  assert.equal((await store.getMessageDelivery('delivery:queue')).status, 'delivery_unknown');
  assert.equal(f.sends.length, 0);
  assert.equal(probes, 0);
  await action('queueTerminal');
  await f.queue.tickAgentWorkQueue();
  assert.equal((await store.getAgentTask(task.taskId)).status, 'completed');
  assert.equal(f.sends.length, 0, 'a late durable terminal fact releases observation without replay');
});
