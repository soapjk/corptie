import test from "node:test";
import assert from "node:assert/strict";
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
  f.deps.store.getSession = id => ({ id, status: "running", external: { activeTurnId: "old" } });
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

function fixture(overrides = {}) {
  const tasks = new Map();
  const events = [];
  const sends = [];
  const syncs = [];
  const settled = [];
  const scheduled = [];
  const reads = [];
  const store = {
    listQueuedAgentTasksForSession(sessionId, limit) {
      reads.push({ sessionId, limit });
      return [...tasks.values()].filter(row => row.sessionId === sessionId && row.status === "queued").slice(0, limit);
    },
    getAgentTask: id => tasks.get(id),
    getRunningAgentTaskForSession: id => [...tasks.values()].find(row => row.sessionId === id && row.status === "running"),
    terminalTurnForAgentWork: () => null,
    getSession: id => ({ id, status: "idle" }),
    getLogicalSessionByLegacySessionId: () => null,
    updateAgentTask(id, patch) {
      const updated = { ...tasks.get(id), ...patch };
      tasks.set(id, updated);
      return updated;
    },
    claimAgentTask(id) {
      if (tasks.get(id)?.status !== "queued") return null;
      return this.updateAgentTask(id, { status: "running" });
    }
  };
  const deps = {
    store,
    collaborationCore: { getAgentForSession: () => ({ agentId: "agent" }), getDeliveryEnvelope: () => null },
    sessionChannelService: { getDeliveryEnvelope: () => null },
    collaborationDispatcher: {},
    workspaceContinuationCoordinator: {
      assertWorkTarget() {},
      recordWorkStarted: work => settled.push(["started", work]),
      recordWorkSettled: work => settled.push(["settled", work]),
      recordWorkRequeued: work => settled.push(["requeued", work])
    },
    inspectCollaborationSession: async () => "idle",
    resolveCollaborationDeliveryRoute: async () => { throw new Error("unexpected route resolution"); },
    scheduleAgentWorkDrain: (...args) => scheduled.push(args),
    dispatchSessionChannelDelivery: async () => { throw new Error("unexpected channel dispatch"); },
    sendUnifiedSessionMessage: async (...args) => {
      sends.push(args);
      return { result: { turnId: "turn", turn: { id: "legacy-field-must-not-win" }, delivery: "accepted" } };
    },
    emitEvent: (...args) => events.push(args),
    syncSessionChannelDeliveriesIntoAgentWorkQueue: async () => syncs.push("channel"),
    syncCollaborationDeliveriesIntoAgentWorkQueue: async () => syncs.push("collaboration"),
    ...overrides
  };
  const queue = createRuntimeAgentWorkQueue(deps);
  function add(id, patch = {}, admitted = true) {
    const task = { taskId: id, sessionId: "session", agentId: "agent", kind: "user", text: id, source: {}, status: "queued", ...patch };
    tasks.set(id, task);
    if (admitted) queue.registerRuntimeQueuedWork(task.sessionId, id);
    return task;
  }
  return { queue, add, tasks, events, sends, syncs, settled, scheduled, reads, deps };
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
  f.deps.store.updateAgentTask("uncertain", { status: "completed", targetTurnId: "proven-turn" });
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
  f.deps.store.terminalTurnForAgentWork = task => task.taskId === "retained" ? { status: "completed" } : null;
  await f.queue.drainAgentWork("session");
  assert.equal(f.tasks.get("retained").status, "completed");
  assert.equal(f.sends.length, 0, "terminal reconciliation never replays the retained send");
});

test("an idle probe cannot cancel work already settled by its own turn", async () => {
  const f = fixture();
  f.add("old", {status:"running",targetTurnId:"turn:old"});
  const queue = createRuntimeAgentWorkQueue({...f.deps,inspectCollaborationSession:async () => {
    f.deps.store.updateAgentTask("old",{status:"completed"});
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
  f.deps.store.terminalTurnForAgentWork = task => {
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
  assert.equal(f.queue.runtimeQueuePosition("session", "first"), 1);
  assert.equal(f.queue.runtimeQueuePosition("session", "second"), 2);
  assert.equal(f.queue.runtimeQueuePosition("session", "missing"), 0);
  assert.deepEqual(f.reads[0], { sessionId: "session", limit: 2 });
  await f.queue.drainAgentWork("session");
  assert.equal(f.sends.length, 1);
  assert.equal(f.tasks.get("first").targetTurnId, "turn");
  assert.equal(f.queue.runtimeQueuePosition("session", "first"), 0);
  assert.equal(f.queue.runtimeQueuePosition("session", "second"), 1);
});

test("membership moves to the new Session and stale members are removed", async () => {
  const f = fixture();
  f.add("work");
  f.tasks.set("work", { ...f.tasks.get("work"), sessionId: "replacement" });
  f.queue.moveRuntimeQueuedWork("session", "replacement", "work");
  assert.equal(f.queue.runtimeQueuePosition("session", "work"), 0);
  assert.equal(f.queue.runtimeQueuePosition("replacement", "work"), 1);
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
    assert.equal(f.queue.runtimeQueuePosition("session", "work"), 1);
  }
  await assert.rejects(f.queue.drainAgentWork("session"), err => err === error);
  assert.equal(f.tasks.get("work").status, "failed");
  assert.equal(f.events.filter(([type]) => type === "AgentWorkFailed").length, 1);
  f.add("after-failure");
  await f.queue.drainAgentWork("session");
  assert.equal(f.tasks.get("after-failure").status, "queued", "failure did not retain the Session lock");
});

test("already dispatched work is not retried and runtime instances do not share membership", async () => {
  const f = fixture({
    sendUnifiedSessionMessage: async () => { throw Object.assign(new Error("busy"), { code: "SESSION_BUSY" }); }
  });
  f.add("work", { targetTurnId: "existing-turn" });
  const other = createRuntimeAgentWorkQueue(f.deps);
  await other.tickAgentWorkQueue();
  assert.equal(f.tasks.get("work").status, "queued");
  await assert.rejects(f.queue.drainAgentWork("session"), /busy/);
  assert.equal(f.tasks.get("work").status, "failed");
  assert.equal(f.queue.runtimeQueuePosition("session", "work"), 0);
});

test("unknown delivery and invalid send receipts never requeue or announce running execution", async () => {
  for (const code of ["DELIVERY_UNKNOWN", "PROVIDER_SEND_RECEIPT_INVALID", "PROVIDER_SEND_RECEIPT_CORRELATION_CONFLICT"]) {
    let sends = 0;
    const failure = Object.assign(new Error("uncertain dispatch"), { code, dispatchState: "unknown" });
    const f = fixture({ sendUnifiedSessionMessage: async () => { sends++; throw failure; } });
    f.add("work");
    await assert.rejects(f.queue.drainAgentWork("session"), error => error === failure);
    assert.equal(f.tasks.get("work").status, "failed");
    assert.equal(f.events.some(([type]) => type === "AgentWorkStarted"), false);
    await f.queue.drainAgentWork("session");
    assert.equal(sends, 1);
  }
});

test("orphaned dispatched work is cancelled without resending", async () => {
  const f = fixture();
  f.add("work", { status: "running", targetTurnId: "existing-turn" }, false);
  await f.queue.drainAgentWork("session");
  assert.equal(f.tasks.get("work").status, "cancelled");
  assert.equal(f.sends.length, 0);
  assert.equal(f.events[0][0], "AgentWorkCompleted");
  assert.equal(f.settled[0][0], "settled");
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
  assert.equal(f.queue.runtimeQueuePosition("session", "work"), 0);
  assert.equal(f.queue.runtimeQueuePosition("replacement", "work"), 1);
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
  assert.equal(f.queue.runtimeQueuePosition("session", "work"), 0);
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
 const f=fixture({sessionMailbox:{dispatchDecision:()=>paused?{allowed:false,code:'MAILBOX_PAUSED',message:'邮箱已暂停',kind:'paused'}:{allowed:true},validateOperation(){}}});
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
 if(type==='role'){f.deps.collaborationCore.getAgentForSession=()=>null;expected='SESSION_ROLE_UNBOUND';}
 if(type==='worktree'){f.deps.inspectWorkspaceDispatchBlocker=()=>({reason:'WORKTREE_CONFLICT_OR_RECOVERY',message:'工作区有冲突'});expected='WORKTREE_CONFLICT_OR_RECOVERY';}
 if(type==='running'||type==='unknown'){
  f.add('old',{status:'running'});f.deps.inspectCollaborationSession=async()=>type==='running'?'running':'missing';expected=type==='running'?'SESSION_BUSY':'SESSION_STATE_UNAVAILABLE';
 }
 if(type==='transition'){f.deps.store.getLogicalSessionByLegacySessionId=()=>({transitionState:'committingRoute'});expected='WORKSPACE_TRANSITION_IN_PROGRESS';}
 if(type==='missing'){f.deps.store.getSession=()=>null;expected='RECIPIENT_SESSION_NOT_FOUND';}
 const queue=createRuntimeAgentWorkQueue(f.deps);queue.registerRuntimeQueuedWork('session','waiting');
 await queue.drainAgentWork('session');
 assert.equal(f.sends.length,0);assert.equal(f.tasks.get('waiting').status,'queued');assert.equal(f.tasks.get('waiting').source.dispatchBlock.code,expected);
 assert.equal(f.events.find(([event])=>event==='AgentWorkDispatchBlocked')[1].reason.code,expected);
});

test('mailbox hard rejection fails the operation with its original reason',async()=>{
 const f=fixture({sessionMailbox:{dispatchDecision:()=>({allowed:false,code:'MAILBOX_MESSAGE_NOT_FOUND',message:'消息不存在',kind:'rejected'})}});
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
    f.deps.store.claimAgentTaskAsync = async item => {
      const claimed = f.deps.store.claimAgentTask(item.taskId);
      if (change === 'workspace') mutating = true;
      if (change === 'busy') f.deps.store.getSession = id => ({ id, status: 'running' });
      if (change === 'cancelled') f.deps.store.updateAgentTask(item.taskId, { status: 'cancelled' });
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
  f.deps.store.getSession = id => ({ id, status: 'running', external: { activeTurnId: 'stale' } });
  f.deps.store.claimAgentTaskAsync = async item => f.deps.store.claimAgentTask(item.taskId);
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
  f.deps.store.claimAgentTaskAsync=async item=>{
    const claimed=f.deps.store.claimAgentTask(item.taskId);
    mutating=true;
    return claimed;
  };
  f.add('message');
  await f.queue.drainAgentWork('session');
  assert.equal(f.sends.length,0);
  assert.equal(f.tasks.get('message').status,'queued');
});


test("a budget-paused message stays unsent while an independent question can run",async()=>{
  const f=fixture({sessionMailbox:{validateOperation(){},dispatchDecision:op=>op.taskId==='continue'?{allowed:false,kind:'paused',code:'VERIFICATION_BUDGET_EXHAUSTED',message:'预算用尽，不会自动继续',instructionId:'original',sessionId:'logical:root'}:{allowed:true},reportDispatchBlock(){}}});
  f.add('continue');f.add('question');await f.queue.drainAgentWork('session');
  assert.equal(f.tasks.get('continue').status,'queued');
  assert.equal(f.tasks.get('continue').source.dispatchBlock.kind,'paused');
  assert.equal(f.tasks.get('continue').source.dispatchBlock.instructionId,'original');
  assert.equal(f.sends.length,1);assert.equal(f.sends[0][1],'question');
  assert.ok(f.events.some(event=>event[0]==='AgentWorkDispatchBlocked'));
});
