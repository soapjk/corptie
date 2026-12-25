import {testWorkerAt} from "./helpers/testWorkerAt.mjs";
import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CollaborationCore} from '../src/collaboration/collaborationCore.mjs';
import {CorptieStore} from '../src/store/corptieStore.mjs';
import {AsyncCorptieStore} from '../src/store/asyncCorptieStore.mjs';
import {AsyncSessionMailboxService} from '../src/application/asyncCoordinationServices.mjs';
import {CoordinationEffectDispatcher} from '../src/application/coordinationEffectDispatcher.mjs';
import {createCoordinationDatabaseDomain} from '../src/store/coordinationDomainCommands.mjs';

async function fixture(t,{fault=null}={}){
  const directory=await mkdtemp(join(tmpdir(),'coordination-domain-worker-'));
  const paths={dbPath:join(directory,'database.sqlite'),configPath:join(directory,'config.json'),dataRoot:directory};
  const seed=new CorptieStore({...paths,manageProcessEnvironment:false});await seed.initialize({resolveDataPath:false});
  const agent=seed.createAgent({id:'agent:one',name:'Worker'}),work=seed.createProject({id:'work:one',name:'Coordination',contributorAgentIds:[agent.agentId]});
  const task=seed.createWorkerSession({id:'session:one',projectId:work.id,title:'Parent',mainAgentId:agent.agentId});
  seed.createSession({id:'session:one',provider:'codex-app-server',title:'Parent',agentId:agent.agentId,projectId:work.id,workerSessionId:task.id,sessionKind:'worker',status:'idle'});
  seed.createLogicalSessionRoute({logicalSessionId:'session:one',legacySessionId:'session:one',providerId:'codex-app-server',providerSessionId:'native:one',providerThreadId:'native:one',boundCwd:directory,sessionName:'Parent'});
  seed.db.run("UPDATE logical_sessions SET coordination_enabled=1,legacy_session_id=? WHERE session_kind='worker' AND logical_session_id=?",['session:one',task.id]);
  new CollaborationCore(seed).bindSession({agentId:agent.agentId,sessionId:'session:one'});
  let runtimeConfiguration={config:seed.config,defaultProviderId:'codex-app-server'};
  let port=new AsyncCorptieStore({...paths,readRuntimeConfiguration:()=>runtimeConfiguration,readConcurrency:1,startupTimeoutMs:10000,...(fault?{
    createWorker: testWorkerAt(new URL('./fixtures/messageDomainDelayedAcknowledgementWorker.mjs',import.meta.url)),writeTimeoutMs:150,
    config:{messageDomainTestFault:{method:fault,delayMs:800}}
  }:{})});await port.initialize();
  t.after(async()=>{await port.close();await seed.close();await rm(directory,{recursive:true,force:true});});
  return {seed,get port(){return port;},task,work,agent,setRuntimeConfiguration:value=>{runtimeConfiguration=value;},
    async restart(){await port.close();port=new AsyncCorptieStore({...paths,readRuntimeConfiguration:()=>runtimeConfiguration,readConcurrency:1,startupTimeoutMs:10000});await port.initialize();return port;}};
}
const mailInput=id=>[{operationId:id,sessionId:'session:one',agentId:'agent:one',kind:'user',priority:10,text:'Durable work',source:{type:'mailbox_event'}},
  {sourceType:'system',authorization:{sourceId:id,ownerLogicalSessionId:'session:one'}}];

test('central coordination services reject main-thread construction',()=>{
  assert.throws(()=>createCoordinationDatabaseDomain({}),/central database Worker/);
  assert.throws(()=>new AsyncSessionMailboxService({store:{}}),/asynchronous central Store/);
});

test('startup recovers an abandoned local claim and consumes it without a client', {timeout: 15000}, async t => {
  const f = await fixture(t);
  await f.port.command('sessionMailboxEnqueueExternalOperation', mailInput('operation:startup'));
  const [wake] = await f.port.readPendingCoordinationEffects({kinds:['queue.wake']});
  const claimed = await f.port.claimCoordinationEffect(wake.effectId);
  await f.restart();
  const observed = Promise.withResolvers();
  const dispatcher = await new CoordinationEffectDispatcher({
    store: f.port, handlers: {'queue.wake': input => observed.resolve(input.operationId)},
    onError: error => observed.reject(error)
  }).start();
  const stop = t.mock.method(dispatcher.poller, "stop");
  try { assert.equal(await observed.promise, 'operation:startup'); }
  finally { await dispatcher.close(); }
  const settled = await f.port.readCoordinationEffect(wake.effectId);
  assert.equal(settled.phase, 'completed');
  assert.notEqual(settled.claimId, claimed.claimId);
  assert.equal(settled.attempts, 2);
  assert.equal(stop.mock.callCount(), 1);
});

test('dispatcher startup awaits all recovery pages but does not await the backlog', {timeout: 5000}, async t => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  const calls = [];
  const backlog = Promise.withResolvers();
  const store = {
    async recoverCoordinationEffects({after}) {
      calls.push(after);
      return {nextCursor: after ? null : "page-2"};
    },
    readPendingCoordinationEffects() { calls.push("read"); return backlog.promise; },
    claimCoordinationEffect() { assert.fail("the backlog is empty"); }
  };
  const options = {store, handlers: {"coordination.dispatch": () => {}}};
  const dispatcher = await new CoordinationEffectDispatcher(options).start();
  try {
    assert.deepEqual(calls, ["", "page-2", "read"]);
    backlog.resolve([]);
    await dispatcher.flight;
    t.mock.timers.tick(dispatcher.poller.delay);
    assert.deepEqual(calls, ["", "page-2", "read", "read"]);
  } finally {
    backlog.resolve([]);
    await dispatcher.close();
  }
  store.recoverCoordinationEffects = async () => { throw new Error("recovery failed"); };
  await assert.rejects(new CoordinationEffectDispatcher(options).start(), /recovery failed/);
  assert.deepEqual(calls, ["", "page-2", "read", "read"]);
});

test('only equivalent unclaimed refreshes coalesce across writers, claims and restart', async t => {
  const f = await fixture(t);
  const schedule = (id, method = 'executionChecklistContinuationSchedule') => f.port.command(method, [id]);
  const plan = 'plan:one';
  const wakes = await Promise.all(Array.from({length: 12}, () => schedule(plan)));
  const first = wakes[0].effectId;
  assert.deepEqual([...new Set(wakes.map(row => row.effectId))], [first]);
  const different = await schedule('plan:two');
  assert.notEqual(different.effectId, first);
  const progress = await schedule(plan, 'coordinationProgressSchedule');
  assert.equal(progress.kind, 'progress.refresh');
  assert.notEqual(progress.effectId, first);
  await f.restart();
  assert.equal((await schedule(plan)).effectId, first);
  const claimed = await f.port.claimCoordinationEffect(first);
  const next = await schedule(plan);
  assert.notEqual(next.effectId, first);
  assert.equal((await schedule(plan)).effectId, next.effectId);
  await f.port.settleCoordinationEffect(first, {claimId: claimed.claimId, outcome:'completed'});
  const pending = await f.port.readPendingCoordinationEffects({kinds:['checklist.reconcile']});
  assert.deepEqual(pending.map(row => row.effectId).sort(), [different.effectId, next.effectId].sort());
  const last = await f.port.claimCoordinationEffect(next.effectId);
  await f.port.settleCoordinationEffect(last.effectId, {claimId: last.claimId, outcome:'completed'});
  const fresh = await schedule(plan);
  assert.ok(![first, last.effectId].includes(fresh.effectId));
  assert.equal((await f.port.readCoordinationEffect(first)).phase, 'completed');
});

test('mailbox operation, mailbox row and wake intent roll back together',async t=>{
  const f=await fixture(t);
  f.seed.db.run(`CREATE TRIGGER fail_coordination_wake BEFORE INSERT ON coordination_effect_queue
    WHEN NEW.topic='coordination-effects:v1' AND NEW.event_type='queue.wake'
    BEGIN SELECT RAISE(ABORT,'fixture outbox refusal'); END`);
  await assert.rejects(f.port.command('sessionMailboxEnqueueExternalOperation',mailInput('operation:rollback')),/fixture outbox refusal/);
  assert.equal(f.seed.getAgentTask('operation:rollback'),null);
  assert.equal(f.seed.selectOne('SELECT COUNT(*) n FROM session_mailbox_messages WHERE operation_id=?',['operation:rollback']).n,0);
  f.seed.db.run('DROP TRIGGER fail_coordination_wake');
  await f.port.command('sessionMailboxEnqueueExternalOperation',mailInput('operation:rollback'));
  assert.equal(f.seed.getAgentTask('operation:rollback').status,'queued');
  const effects=await f.port.readPendingCoordinationEffects({kinds:['queue.wake']});
  assert.ok(effects.some(row=>row.input.operationId==='operation:rollback'));
});

test('lost mailbox commit ACK preserves one operation and a replayable wake',async t=>{
  const f=await fixture(t,{fault:'sessionMailboxEnqueueExternalOperation'});
  let ticks=0;const timer=setInterval(()=>ticks++,5);
  // The lost acknowledgement is now settled from the durable receipt, so the
  // command succeeds instead of surfacing an unknown outcome.
  try{await f.port.command('sessionMailboxEnqueueExternalOperation',mailInput('operation:lost'));}
  finally{clearInterval(timer);}
  assert.ok(ticks>2,'a blocked database acknowledgement must not block the host event loop');
  await f.restart();
  assert.equal(f.seed.selectOne('SELECT COUNT(*) n FROM agent_operations WHERE operation_id=?',['operation:lost']).n,1);
  const wakes=[];
  const dispatcher=new CoordinationEffectDispatcher({store:f.port,handlers:{'queue.wake':input=>wakes.push(input)}});
  await dispatcher.drain();await dispatcher.close();
  assert.deepEqual(wakes.map(row=>row.operationId),['operation:lost']);
  assert.equal((await f.port.readPendingCoordinationEffects({kinds:['queue.wake']})).length,0);
});

test('a claimed external effect stays unknown after restart and cannot be replayed',async t=>{
  const f=await fixture(t);
  const prepared=await f.port.command('prepareCoordinationShadowCreation',['session:one']);
  const claimed=await f.port.claimCoordinationEffect(prepared.effect.effectId);
  assert.equal(claimed.phase,'executing');
  await f.restart();await f.port.recoverCoordinationEffects({limit:100});
  const receipt=await f.port.readCoordinationEffect(claimed.effectId);
  assert.equal(receipt.phase,'unknown');
  assert.equal(await f.port.claimCoordinationEffect(claimed.effectId),null);
  await assert.rejects(f.port.command('retryRejectedCoordinationEffect',[claimed.effectId]),{code:'COORDINATION_EFFECT_RETRY_UNPROVEN'});
});

test('changing the owner binding fences shadow creation commit without adopting the old result',async t=>{
  const f=await fixture(t);
  const prepared=await f.port.command('prepareCoordinationShadowCreation',['session:one']);
  const claim=await f.port.claimCoordinationEffect(prepared.effect.effectId);
  // The owner is retired after intent admission but before an external result.
  f.seed.db.run("UPDATE logical_sessions SET archived=1 WHERE logical_session_id='session:one'");
  await assert.rejects(f.port.command('commitCoordinationShadowCreation',[claim.effectId,{claimId:claim.claimId,sessionId:null}]));
  assert.notEqual(f.seed.selectOne("SELECT state FROM coordination_shadow_sessions WHERE main_session_id='session:one'").state,'ready');
});

test('long external effects cannot occupy runtime wake capacity',async t=>{
  const f=await fixture(t);
  await f.port.command('prepareCoordinationShadowCreation',['session:one']);
  await f.port.command('sessionMailboxEnqueueExternalOperation',mailInput('operation:interactive'));
  let release,entered=false;const held=new Promise(resolve=>{release=resolve;});const wakes=[];
  const dispatcher=new CoordinationEffectDispatcher({store:f.port,concurrency:1,handlers:{
    'shadow.create':async()=>{entered=true;await held;},'queue.wake':input=>wakes.push(input)
  }});
  try{await dispatcher.drain();assert.equal(entered,true);assert.equal(wakes[0].operationId,'operation:interactive');}
  finally{release();await dispatcher.close();}
});


test('each admitted command carries current settings and default Provider into its Worker',async t=>{
  const f=await fixture(t),metadata={sessionId:'session:one',providerBindingId:f.seed.getLogicalSession('session:one').activeBinding.bindingId};
  const scope=await f.port.query('sessionCollaborationCoordinationScope',[metadata]);
  const item=key=>({action:'create',text:'Implement child',idempotencyKey:key,creation:{title:`Child_${key}`,roleId:f.agent.agentId}});
  const permissions={sandbox:'read-only',approvalPolicy:'on-request'};
  const standard={sandbox:'workspace-write',approvalPolicy:'on-request'};
  f.setRuntimeConfiguration({config:{...f.seed.config,newSessionDefaults:{permissionOverrides:{childTask:permissions},taskCreation:{providerId:'claude-sdk',model:'model:first',reasoningLevel:'high'}}},defaultProviderId:'codex-app-server'});
  const first=await f.port.query('sessionCollaborationPrepareCoordinationDispatch',[scope,item('first')]);
  assert.deepEqual(first.runtime,{permissions,providerId:'claude-sdk',model:'model:first',reasoningLevel:'high'});
  f.setRuntimeConfiguration({config:{...f.seed.config,newSessionDefaults:{taskCreation:{providerId:'openclacky',model:'model:second'}}},defaultProviderId:'codex-app-server'});
  const second=await f.port.query('sessionCollaborationPrepareCoordinationDispatch',[scope,item('second')]);
  assert.deepEqual(second.runtime,{permissions:standard,providerId:'openclacky',model:'model:second',reasoningLevel:null});
  f.setRuntimeConfiguration({config:{...f.seed.config,newSessionDefaults:{}},defaultProviderId:'claude-sdk'});
  const fallback=await f.port.query('sessionCollaborationPrepareCoordinationDispatch',[scope,item('fallback')]);
  assert.deepEqual(fallback.runtime,{permissions:standard,providerId:'claude-sdk',model:null,reasoningLevel:null});
});

test('message handlers follow the owning request through shadow execution and settlement', async t => {
  const {seed} = await fixture(t);
  for (const id of ['origin', 'unrelated']) {
    seed.upsertTimelineItemProjection('session:one', {id, type:'userMessage', text:id});
  }
  seed.db.run(`INSERT INTO coordination_requests(request_id,main_session_id,parent_worker_session_id,message_id,
      status,created_at,updated_at) VALUES('request:test','session:one','session:one','origin','running','now','now')`);
  const messages = seed.getItems('session:one');
  assert.equal(messages.find(item => item.id === 'origin').messageHandlers[0].title, '影子会话');
  assert.equal(messages.find(item => item.id === 'unrelated').messageHandlers, undefined);
  seed.db.run("UPDATE coordination_requests SET status='completed' WHERE request_id='request:test'");
  assert.equal(seed.getSessionItem('session:one','origin').messageHandlers, undefined);
});

test('completed parent replies keep only the exact child dispatches still processing the message', async t => {
  const {seed} = await fixture(t);
  const session = 'session:one';
  for (const [message, state] of [['first','completed'], ['second','running']]) {
    seed.upsertTimelineItemProjection(session, {id:message, type:'userMessage', text:message});
    const dispatchId = 'dispatch:' + message;
    seed.db.run(`INSERT INTO session_coordination_dispatches(dispatch_id,source_session_id,parent_worker_session_id,source_role_id,
      idempotency_key,request_json,runtime_json,mode_at_admission,status,created_at,updated_at)
      VALUES(?,'session:one','session:one','role',?,?,'{}',1,?,'now','now')`,
    [dispatchId, message, JSON.stringify({creation:{title:'验证工作台'}}), state]);
    seed.db.run(`INSERT INTO coordination_requests(request_id,main_session_id,parent_worker_session_id,message_id,
      dispatch_json,status,created_at,updated_at) VALUES(?,'session:one','session:one',?,?,'completed','now','now')`,
    ['request:' + message, message, JSON.stringify([{dispatchId}])]);
  }
  for (const provider of ['codex-app-server','claude-code']) {
    const {items} = seed.getLatestTimelineItemWindow(session, {provider});
    assert.equal(items.find(item => item.id === 'first').messageHandlers, undefined);
    const [handler] = items.find(item => item.id === 'second').messageHandlers;
    assert.equal(handler.id, 'dispatch:second');
    assert.equal(handler.title, '验证工作台');
    assert.equal(handler.state, 'running');
  }
});

test("startup mailbox discovery consumes recovery and dispatch pages without another timer", async () => {
  const pages = [
    { queued: [], nextCursor: 0, pendingAfter: 100 },
    { queued: [{sessionId:"chat",operationId:"first"}], nextCursor: 101 },
    { queued: [{sessionId:"chat",operationId:"last"}], nextCursor: 0 }
  ];
  const cursors = [], ids = [];
  const service = new AsyncSessionMailboxService({store: {
    query: () => assert.fail(),
    command(method, [options]) {
      assert.equal(method, "synchronizeMailboxQueuePage");
      cursors.push([options.after, options.pendingAfter]);
      return pages.shift();
    }
  }});
  await service.syncQueuedOperations((_session, id) => ids.push(id));
  assert.deepEqual(cursors, [[0,0],[0,100],[101,0]]);
  assert.deepEqual(ids, ["first","last"]);
});

test("paused task requests survive restart, respect budget and start in order without affecting mailbox work",async t=>{
  const f=await fixture(t);
  const sessionId="session:one",logical="session:one";
  const ref=await f.port.readCoordinationRequestReference(logical);
  const binding=f.seed.getLogicalSession(logical).activeBinding;
  const admit=async name=>{
    const messageId="operation:"+name,source={type:"desktop",messageId};
    const message={text:name,images:[]};
    const result=await f.port.admitUserMessage({sessionId,agentId:"agent:one",binding,
      messageId,deliveryId:"delivery:"+name,text:name,source,content:message,createdAt:new Date().toISOString()});
    return (await f.port.command("coordinationRequestAdmit",[ref,message,source,result.delivery,result.task])).request_id;
  };
  const prepare=id=>f.port.command("coordinationRequestPrepareRun",[id]);
  const cancel=id=>f.port.command("coordinationRequestCancel",[logical,id,true]);
  await f.port.setMessageQueuePaused(sessionId,true,0);
  const b=await admit("B"), c=await admit("C");
  const fromInspector=await admit("inspector");
  const ordinary=await f.port.admitUserMessage({sessionId,agentId:"agent:one",binding,
    messageId:"operation:C2",deliveryId:"delivery:C2",text:"C2",source:{type:"desktop"},
    content:{text:"C2",images:[]},createdAt:new Date().toISOString()});
  const d=await admit("D");
  assert.equal((await f.port.readMessageQueue(sessionId)).count,5);
  assert.equal(await prepare(c),null);
  assert.equal((await cancel(b)).status,"cancelled");
  await assert.rejects(cancel(b),{code:"SESSION_BUSY"});
  const removed=await f.port.command("coordinationRequestCancel",[logical,fromInspector]);
  assert.equal(removed.phase,"queue_cancelled");
  assert.equal(await prepare(fromInspector),null);
  const queued=await f.port.readMessageQueue(sessionId);
  assert.deepEqual(queued.items.map(item=>item.text),["C","C2","D"]);
  assert.equal((await f.port.getCoordinationRequestForUserOperation("operation:C")).request_id,c);
  await f.restart();
  await f.port.command("coordinationRequestRecover",[]);
  assert.deepEqual(await f.port.readMessageQueue(sessionId),queued);
  assert.deepEqual((await f.port.readSessionSync(sessionId,null)).page.items,[]);
  await f.port.command("sessionMailboxEnqueueExternalOperation",mailInput("operation:mail"));
  assert.equal(f.seed.claimAgentTask("operation:mail").status,"running");
  f.seed.updateAgentTask("operation:mail",{status:"completed"});
  f.seed.db.run(`INSERT INTO verification_budgets(instruction_id,worker_session_id,session_id,limit_count,created_at,enabled,pause_reason)
    VALUES('budget',?,?,1,?,1,'budget')`,[f.task.id,logical,new Date().toISOString()]);
  await f.port.setMessageQueuePaused(sessionId,false,1);
  assert.equal(await prepare(c),null);
  f.seed.db.run("UPDATE verification_budgets SET pause_reason=NULL WHERE instruction_id='budget'");
  assert.equal(await prepare(d),null);
  assert.equal((await f.port.decideRuntimeQueueOperation(ordinary.task)).decision.code,"MESSAGE_QUEUE_PREDECESSOR");
  assert.equal((await prepare(c)).row.message_id,"operation:C");
  assert.equal(await prepare(d),null);
  assert.equal((await f.port.cancelQueuedUserMessage({sessionId,operationId:ordinary.task.operationId})).status,"cancelled");
  const effects=await f.port.readPendingCoordinationEffects({kinds:["coordination.request"]});
  assert.ok(effects.some(row=>row.input.requestId===d));
  await assert.rejects(cancel(c),{code:"SESSION_BUSY"});
  assert.equal((await prepare(d)).row.message_id,"operation:D");
  assert.equal((await f.port.readMessageQueue(sessionId)).count,0);
  assert.deepEqual((await f.port.readSessionSync(sessionId,null)).page.items
    .filter(i=>i.type==="userMessage").map(i=>i.id),["operation:C","operation:D"]);
});

test("Super Mode cannot replay a failed request through a Stop or recover a cancelled retry", async t=>{
  const f=await fixture(t);
  const sessionId="session:one", logical="session:one";
  const ref=await f.port.readCoordinationRequestReference(logical);
  const binding=f.seed.getLogicalSession(logical).activeBinding;
  const messageId="operation:retry", message={text:"retry",images:[]};
  const source={type:"remote-client",messageId,messageContent:message};
  const result=await f.port.admitUserMessage({sessionId,agentId:"agent:one",binding,
    messageId,deliveryId:"delivery:retry",text:message.text,source,content:message});
  const {request_id:id}=await f.port.command("coordinationRequestAdmit",[ref,message,source,result.delivery,result.task]);
  const prepare=()=>f.port.command("coordinationRequestPrepareRun",[id]);
  assert.equal((await prepare()).row.message_id,messageId);
  await f.port.command("coordinationRequestFinish",[id,"failed",{code:"TEST",message:"fixture"}]);
  f.seed.upsertSessionTurn({sessionId,bindingId:binding.bindingId,routingVersion:binding.routingVersion,
    turnId:"A",executionStatus:"running"});
  const target=await f.port.readSessionInterruptTarget(sessionId);
  assert.equal(target.turnId,"A");
  const stopped=await f.port.setMessageQueuePaused(sessionId,true,null,target);
  assert.ok(stopped.paused);
  await f.port.command("coordinationRequestRetry",[logical,id]);
  assert.deepEqual((await f.port.readMessageQueue(sessionId)).items.map(i=>i.operationId),[messageId]);
  assert.equal(await prepare(),null);
  await f.restart();
  await f.port.command("coordinationRequestRecover",[]);
  assert.equal(await prepare(),null);
  assert.equal((await f.port.command("coordinationRequestCancel",[logical,id,true])).phase,"queue_cancelled");
  const empty=await f.port.readMessageQueue(sessionId);
  assert.equal(empty.count,0);
  assert.ok(empty.paused);
  assert.equal((await f.port.setMessageQueuePaused(sessionId,false,empty.generation)).paused,false);
  assert.equal(await prepare(),null);
  assert.deepEqual((await f.port.readSessionSync(sessionId,null)).page.items,[]);
});

test('non-channel authorization and an aligned shadow mailbox stay readable while another writer holds the lock', async t => {
  const { seed, port } = await fixture(t);
  await port.command("sessionMailboxEnqueueExternalOperation", mailInput("operation:validate"));
  const row = seed.selectOne("SELECT * FROM session_mailbox_messages WHERE operation_id=?", ["operation:validate"]);
  const task = seed.getAgentTask(row.operation_id);
  const count = () => seed.selectOne("SELECT count(*) n FROM store_write_receipts").n;
  const before = count();
  seed.db.run("BEGIN IMMEDIATE");
  try {
    await port.sessionMailboxValidate(row);
    await port.sessionMailboxValidateOperation(task);
    await port.coordinationShadowReconcileMailbox("session:one");
    assert.equal((await port.decideRuntimeQueueOperation(task)).task.operationId, task.operationId);
  } finally { seed.db.run("ROLLBACK"); }
  assert.equal(count(), before);
});

test("shutdown during recovery cannot install a new coordination poller", async () => {
  const recovery = Promise.withResolvers();
  const dispatcher = new CoordinationEffectDispatcher({ store: {
    recoverCoordinationEffects: () => recovery.promise,
    readPendingCoordinationEffects: () => assert.fail("late admission"),
    claimCoordinationEffect: () => assert.fail("late claim")
  }, handlers: { "queue.wake": () => {} } });
  const started = dispatcher.start();
  assert.equal(dispatcher.start(), started);
  await dispatcher.close();
  recovery.resolve({ nextCursor: null });
  await started;
  assert.equal(dispatcher.poller, undefined);
  assert.equal((await dispatcher.drain()).processed, 0);
});

test("duplicate refresh lookups use the v53 partial index without writes or merging delayed work", async t => {
  const { seed } = await fixture(t);
  const { enqueueCoordinationEffect } = await import("../src/store/coordinationEffects.mjs");
  let sql, args;
  const lookup = {
    selectOne(statement, parameters) {
      sql = statement; args = parameters;
      return seed.selectOne(statement, parameters);
    },
    enqueueEventOutbox: () => assert.fail("equivalent wake must not insert")
  };
  seed.runInTransaction(() => {
    for (let i = 0; i < 187; ++i) {
      enqueueCoordinationEffect(seed, "checklist.reconcile", { planId: "p" + (i % 10) }, { original: i });
    }
    for (let i = 0; i < 500; ++i) enqueueCoordinationEffect(seed, "progress.refresh", { batchId: "b" + i });
    const delayed = enqueueCoordinationEffect(seed, "progress.refresh", { batchId: "later" });
    seed.db.run("UPDATE coordination_effect_queue SET payload_json=json_set(payload_json,'$.readyAt','2099-12-31') WHERE outbox_id=?", [delayed.effectId]);
    const next = enqueueCoordinationEffect(seed, "progress.refresh", { batchId: "later" });
    assert.notEqual(delayed.effectId, next.effectId);
  });
  const changes = () => seed.selectOne("SELECT total_changes() AS n").n;
  const before = changes();
  const started = performance.now();
  for (let i = 0; i < 187; ++i) enqueueCoordinationEffect(lookup, "checklist.reconcile", { planId: "p" + (i % 10) });
  enqueueCoordinationEffect(lookup, "progress.refresh", { batchId: "b488" });
  const elapsed = performance.now() - started;
  assert.equal(changes(), before);
  assert.equal(seed.selectOne("SELECT count(*) AS n FROM coordination_effect_queue WHERE event_type='checklist.reconcile'").n, 187);
  const plan = seed.selectAll("EXPLAIN QUERY PLAN " + sql, args).map(row => row.detail).join(" ");
  assert.match(plan, /SEARCH .*coordination_pending_refresh_input/);
  assert.match(plan, /<expr>=\?/);
  t.diagnostic("188 equivalent lookups, 0 writes, " + elapsed.toFixed(1) + " ms. " + plan);
});
