import {testWorkerAt} from "./helpers/testWorkerAt.mjs";
import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CollaborationCore} from '../src/collaboration/collaborationCore.mjs';
import {CorptieStore} from '../src/store/corptieStore.mjs';
import {AsyncCorptieStore} from '../src/store/asyncCorptieStore.mjs';
import {AsyncCoordinationProgressService, AsyncSessionMailboxService} from '../src/application/asyncCoordinationServices.mjs';
import {AGENT_PROVIDER_CAPABILITIES as C} from '../src/agent-provider/contracts.mjs';
import {AgentContextService} from '../src/application/agentContextService.mjs';
import {AsyncHubService} from '../src/application/asyncHubService.mjs';
import {AsyncMemoryOperationService} from '../src/application/asyncMemoryOperationService.mjs';
import {AsyncMemoryRecallService} from '../src/application/asyncMemoryRecallService.mjs';
import {AsyncMemoryTopicService} from '../src/application/asyncMemoryTopicService.mjs';
import {CoordinationRequestService} from '../src/application/coordinationRequestService.mjs';
import {CoordinationTurnService} from '../src/application/coordinationTurnService.mjs';
import {createSessionApplicationComposition} from '../src/application/sessionApplicationComposition.mjs';
import {createProviderSessionRouteBootstrap} from '../src/application/providerSessionRouteBootstrap.mjs';
import {createPublishedSessionContexts} from '../src/application/publishedSessionContexts.mjs';
import {CoordinationEffectDispatcher} from '../src/application/coordinationEffectDispatcher.mjs';
import {createCoordinationDatabaseDomain} from '../src/store/coordinationDomainCommands.mjs';

async function fixture(t,{fault=null}={}){
  const directory=await mkdtemp(join(tmpdir(),'coordination-domain-worker-'));
  const paths={dbPath:join(directory,'database.sqlite'),configPath:join(directory,'config.json'),dataRoot:directory};
  const seed=new CorptieStore({...paths,manageProcessEnvironment:false});await seed.initialize({resolveDataPath:false});
  const agent=seed.createAgent({id:'agent:one',name:'Worker'}),work=seed.createProject({id:'work:one',name:'Coordination'});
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

test("duplicate wakes release capacity before the claim resolves and still wake a parked head", async () => {
  for (const parked of [false, true]) {
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    let status = "accepted", claims = 0, sends = 0;
    const requests = new CoordinationRequestService({
      store:{query:async () => ({status}), command:assert.fail}
    });
    requests.run = async () => {
      if (++claims === 1) {
        entered.resolve();
        await release.promise;
        if (parked) return null;
      }
      sends++;
      status = "running";
      return {status};
    };
    const input = {requestId:"request:overlap"};
    const original = requests.executeRequestEffect(input);
    await entered.promise;
    const duplicates = Promise.all([requests.executeRequestEffect(input), requests.executeRequestEffect(input)]);
    try {
      assert.equal(await Promise.race([duplicates.then(() => true), new Promise(r => setImmediate(() => r(false)))]), true);
      assert.equal(claims, 1);
    } finally {
      release.resolve();
      await Promise.all([original,duplicates]);
    }
    assert.equal(claims, parked ? 2 : 1);
    assert.equal(sends, 1);
    assert.equal(requests.running.size, 0);
    assert.equal(requests.preparing.size, 0);
  }
});

test("four Super Mode requests reach native dispatch together with their main Session's memory", async t => {
  const { port: store, seed, task, agent, work } = await fixture(t);
  const binding = seed.getLogicalSession(task.id).activeBinding;
  const resolve = id => store.readCoordinationRequestReference(id);
  const parent = await resolve(task.id);
  const preference = { kind: "preference", appliesTo: ["all"], deliveryMode: "applicable_preference" };
  seed.createMemory({ ...preference, ownerType: "project", ownerId: work.id, content: "project preference" });
  const parentPreference = seed.createMemory({ ...preference, ownerType: "workerSession", ownerId: task.id,
    content: "main Session preference", sourceSessionId: parent.sessionId });
  const profile = { topics: ["finance"], contexts: ["finance"], keywords: ["earnings"] };
  seed.upsertSessionMemoryTopics(parent.sessionId, profile);
  seed.createMemory({ ...preference, appliesTo: ["finance"], ownerType: "workerSession", ownerId: task.id,
    content: "use the finance profile", sourceSessionId: parent.sessionId });
  const hubService = new AsyncHubService({ store });
  const memoryRecallService = new AsyncMemoryRecallService({ store, hubService });
  const memoryTools = new AsyncMemoryOperationService({ store, hubService, recallService: memoryRecallService });
  const memoryTopicService = new AsyncMemoryTopicService({ store });
  t.after(() => memoryTopicService.close());
  const identity = new AgentContextService({ store, hubService, recallService: memoryRecallService });
  const toolHostService = {
    usesFixedGateway: () => true, discoveryContext: () => null, prepareSession: () => null,
    publishedAttachment: (_, scope) => identity.buildAgentContext(scope.actorId, { scope, includeMemories: false })
  };
  const sent = [], entered = Promise.withResolvers(), release = Promise.withResolvers();
  const registry = {
    get: () => ({ descriptor: { metadata: {} } }), supports: () => true,
    decorateSession: (_, session) => session,
    async invoke(provider, capability, input, message, context) {
      if (capability === C.SESSION_CREATE) {
        const id = "thread:" + input.title;
        return { id, title: input.title, status: "idle", sessionKind: "worker",
          external: { provider, threadId: id, cwd: input.cwd } };
      }
      assert.equal(capability, C.CONVERSATION_SEND);
      assert.match(context.publishedToolOptions.instructions, /Worker/);
      sent.push({ ref: input, message, key: context.idempotencyKey, prompt: context.sessionContext.prompt });
      if (sent.length === 4) entered.resolve();
      await release.promise;
      return { delivery: "accepted", turnId: "native:" + input.sessionId };
    }
  };
  const publishedContexts = createPublishedSessionContexts({
    store, catalogService: { listeners: new Set() }, toolHostService, resolveReference: resolve,
    sessionToolMetadata: session => ({ sessionId: session.id, workerSessionId: session.workerSessionId }),
    prepareMessage: ref => application.resolveMessageContext(ref, { preparingOrdinary: true, directUserIntentContext: null }),
    report(error) { if (error.code !== "SESSION_BUSY") entered.reject(error); }
  });
  const application = createSessionApplicationComposition({
    store, agentProviderRegistry: registry, sessionBindingRepository: { resolve }, publishedContexts,
    memoryRecallService, toolHostService, requiredToolDomainsForSession: () => [],
    memoryTopicService,
    resolveContextReferences: () => null, mcpAssignmentRevisionForAgent: () => null,
    ...createProviderSessionRouteBootstrap({ store, codexPermissionsForSession: () => ({}) })
  });
  application.coordinationTurns = new CoordinationTurnService({ store, dispatch: {}, registry });
  const requests = new CoordinationRequestService({ store, nativeSession: application,
    turns: application.coordinationTurns, createSession: application.createSession.bind(application) });
  const progress = new AsyncCoordinationProgressService({ store });
  const dispatcher = new CoordinationEffectDispatcher({ store, handlers: {
    "coordination.request": input => requests.executeRequestEffect(input)
  }, onCapacity: () => setImmediate(() => dispatcher.drain().catch(entered.reject)),
  onError: error => entered.reject(error) });
  const rows = [];
  for (const text of ["first", "second", "third", "fourth"]) {
    const messageId = "operation:" + text, source = { type: "desktop", messageId };
    const message = { text, images: [] };
    const admitted = await store.admitUserMessage({ sessionId: parent.sessionId, agentId: agent.agentId,
      binding, messageId, deliveryId: "delivery:" + text, text, source, content: message, createdAt: new Date().toISOString() });
    rows.push(await requests.admit(parent, message, source, admitted.delivery, admitted.task));
  }
  const deadline = Promise.withResolvers();
  const timer = setTimeout(() => {
    const states = seed.selectAll("SELECT message_id,status,phase,attempt FROM coordination_requests ORDER BY created_at");
    deadline.reject(new Error("Incomplete parallel dispatch " + JSON.stringify({
      sent: sent.length, states, waiting: publishedContexts.waiters.size, active: requests.running.size,
      dispatcher: dispatcher.active.external.size, queued: requests.queue.pending.length,
      wakes: seed.selectAll(`SELECT json_extract(payload_json,'$.input.requestId') AS request,
        json_extract(payload_json,'$.phase') AS phase FROM coordination_effect_queue WHERE event_type='coordination.request'`)
    })));
  }, 10_000);
  try {
    publishedContexts.start();
    await dispatcher.start();
    await Promise.race([entered.promise, deadline.promise]);
    assert.equal(new Set(sent.map(item => item.ref.sessionId)).size, 4);
    assert.deepEqual(sent.map(item => item.key).sort(), rows.map(row => row.request_id + ":1").sort());
    assert.equal((await store.readMessageQueue(parent.sessionId)).count, 0);
    assert.equal((await store.getSession(parent.sessionId)).runningRequestShadowCount, 0);
    // A repeated queue wake must finish without waiting for the first receipt.
    await Promise.race([requests.executeRequestEffect({ requestId: rows[0].request_id }), deadline.promise]);
    assert.equal(sent.length, 4);
    for (const { ref, prompt } of sent) {
      assert.match(prompt, /project preference/);
      assert.match(prompt, /main Session preference/);
      assert.match(prompt, /use the finance profile/);
      assert.match(prompt, /request shadow/);
      assert.deepEqual(await progress.history(ref.logicalSessionId),
        { shadowRole: "request", requestStatus: "preparing", turns: [] });
      const { session, profile: inherited } = await store.readMemoryTopicSnapshot(ref.sessionId);
      assert.equal(session.id, ref.sessionId);
      assert.deepEqual(inherited, profile);
      assert.equal(memoryTopicService.cachedProfile(ref.sessionId), undefined);
      const read = await memoryTools.execute({ tool: "corptie_memory_get", actorId: agent.agentId,
        metadata: { sessionId: ref.sessionId, logicalSessionId: ref.logicalSessionId, workerSessionId: task.id },
        arguments: { memory_id: parentPreference.id } });
      assert.equal(read.memory.content, parentPreference.content);
      assert.equal(read.scopes.sessionId, ref.sessionId);
      assert.equal(read.scopes.workerSessionId, task.id);
    }
    assert.deepEqual(memoryTopicService.cachedProfile(parent.sessionId), profile);
    assert.equal(memoryTopicService.changedSessions.size, 0);
  } finally {
    clearTimeout(timer);
    release.resolve();
    publishedContexts.close();
    await dispatcher.close();
  }
  assert.equal((await store.getSession(parent.sessionId)).runningRequestShadowCount, 4);
  for (const { ref } of sent) {
    const turnId = "native:" + ref.sessionId;
    seed.upsertSessionTurn({ ...ref, turnId, executionStatus: "running", startedAt: new Date().toISOString() });
    const history = await progress.history(ref.sessionId);
    assert.equal(history.requestStatus, "running");
    assert.deepEqual(history.turns.map(turn => turn.turnId), [turnId]);
    assert.equal(history.turns[0].bindingId, ref.bindingId);
  }
  assert.deepEqual(await progress.history(parent.sessionId), { turns: [] });
  for (const row of rows) await requests.executeRequestEffect({ requestId: row.request_id });
  assert.equal(sent.length, 4);
  for (const row of rows.reverse()) {
    const { ref, message } = sent.find(entry => entry.key === row.request_id + ":1");
    const input = JSON.parse(row.message_json).text;
    assert.ok(message.text.endsWith(input));
    const turnId = "native:" + ref.sessionId, finalItemId = "answer:" + row.message_id;
    const receipt = { sessionId: ref.sessionId, bindingId: ref.bindingId, turnId };
    const endedAt = new Date().toISOString();
    seed.upsertTimelineItemProjection(ref.sessionId, { id: finalItemId, turnId, bindingId: ref.bindingId,
      type: "agentMessage", status: "completed", text: "answer to " + input, createdAt: endedAt });
    seed.upsertSessionTurn({ ...receipt, routingVersion: ref.routingVersion, executionStatus: "completed", finalItemId, endedAt });
    await requests.settleNativeTurn(ref.logicalSessionId, receipt);
    const answer = seed.getSessionItem(parent.sessionId, row.request_id + ":reply");
    assert.equal(answer.text, "answer to " + input);
    assert.equal(JSON.parse(answer.rawMetadataJSON).replyToMessageId, row.message_id);
    await assert.rejects(store.readOrdinaryRecallInputs({ sessionId: ref.sessionId, workerSessionId: task.id }),
      { code: "MEMORY_SCOPE_MISMATCH" });
  }
  assert.equal((await store.getSession(parent.sessionId)).runningRequestShadowCount, 0);
});

test("a live summary shadow shares memory tools with its owner, keeps provenance and cannot access another worker", async t => {
  const { port: store, seed, task, agent, work } = await fixture(t);
  const summary = "session:summary", sibling = "session:sibling";
  const core = new CollaborationCore(seed);
  for (const id of [summary, sibling]) {
    seed.createOwnedSession({ logicalSessionId: id, projectId: work.id, title: id, agentId: agent.agentId,
      sessionKind: "worker", providerId: "codex-app-server" });
    seed.createLogicalSessionRoute({ logicalSessionId: id, legacySessionId: id, projectId: work.id,
      sessionKind: "worker", providerId: "codex-app-server", providerSessionId: id, providerThreadId: id,
      boundCwd: seed.getLogicalSession(task.id).activeBinding.boundCwd });
    core.bindSession({ agentId: agent.agentId, sessionId: id });
  }
  seed.db.run(`INSERT INTO coordination_shadow_sessions
    (main_session_id,parent_worker_session_id,shadow_session_id,state,scope_json,created_at,updated_at)
    VALUES (?,?,?,'ready','[]','now','now')`, [task.id, task.id, summary]);
  const fact = id => seed.createMemory({ ownerType: "workerSession", ownerId: id, sourceSessionId: id,
    kind: "fact", content: "Earnings convention for " + id });
  const mainFact = fact(task.id), unrelated = fact(sibling);
  const preference = seed.createMemory({ ownerType: "workerSession", ownerId: task.id, sourceSessionId: task.id,
    kind: "preference", appliesTo: ["all"], deliveryMode: "applicable_preference", content: "Report units" });
  const hubService = new AsyncHubService({ store });
  const recallService = new AsyncMemoryRecallService({ store, hubService });
  const tools = new AsyncMemoryOperationService({ store, hubService, recallService });
  const call = (sessionId, name, args, claimed = {}) => tools.execute({ actorId: agent.agentId,
    metadata: { sessionId, logicalSessionId: sessionId, workerSessionId: task.id, projectId: work.id, ...claimed },
    tool: "corptie_memory_" + name, arguments: args });
  const scope = { sessionId: summary, workerSessionId: task.id, projectId: work.id, agentId: agent.agentId };
  assert.deepEqual((await store.readDispatchPreferences(scope, {}, "")).selected.map(m => m.id), [preference.id]);
  const identity = new AgentContextService({ store, hubService, recallService });
  const context = await identity.buildAgentContext(agent.agentId, { scope, intent: mainFact.content });
  assert.match(context.instructions, /Report units/);
  assert.ok(context.memories.some(m => m.id === mainFact.id));
  assert.ok(!context.memories.some(m => m.id === unrelated.id));
  const list = async id => (await call(id, "list", { scope: "workerSession" })).memories.map(m => m.id).sort();
  assert.deepEqual(await list(summary), await list(task.id));
  const search = await call(summary, "search", { intent: mainFact.content });
  assert.ok(search.memories.some(m => m.id === mainFact.id));
  assert.ok(!search.memories.some(m => m.id === unrelated.id));
  assert.deepEqual(search.scopes, scope);
  const audit = await store.readMemoryRecallAuditPage({ sessionId: summary });
  assert.deepEqual(audit.find(row => row.id === search.recall.id)?.scope, scope);
  assert.deepEqual(await store.readMemoryRecallAuditPage({ sessionId: task.id }), []);
  await assert.rejects(call(summary, "get", { memory_id: unrelated.id }), { code: "MEMORY_SCOPE_FORBIDDEN" });
  await assert.rejects(call(summary, "list", {}, { workerSessionId: sibling }), { code: "MEMORY_SESSION_SCOPE_REQUIRED" });
  await assert.rejects(call(summary, "list", {}, { logicalSessionId: task.id }), { code: "MEMORY_SESSION_SCOPE_REQUIRED" });
  await assert.rejects(store.readOrdinaryRecallInputs({ ...scope, workerSessionId: sibling }), { code: "MEMORY_SCOPE_MISMATCH" });
  await assert.rejects(store.readMemoryExecutionScope(summary), { code: "INVALID_TASK_SESSION" });
  assert.throws(() => seed.createMemory({ ownerType: "workerSession", ownerId: task.id, sourceSessionId: summary,
    sourceType: "user", kind: "fact", content: "No remember event" }), { code: "INVALID_MEMORY_SOURCE_SESSION" });
  const args = { kind: "fact", content: "Use local units", idempotency_key: "remember-once" };
  const { memory } = await call(summary, "remember", args);
  assert.equal(memory.ownerId, task.id);
  assert.equal(memory.sourceSessionId, summary);
  assert.equal((await call(summary, "remember", args)).idempotentReplay, true);
  await call(summary, "update", { memory_id: memory.id, content: "Use metric units" });
  assert.equal((await call(task.id, "get", { memory_id: memory.id })).memory.content, "Use metric units");
  await call(summary, "revoke", { memory_id: memory.id });
  assert.ok(!(await list(task.id)).includes(memory.id));
  seed.db.run("UPDATE coordination_shadow_sessions SET state='failed' WHERE shadow_session_id=?", [summary]);
  await assert.rejects(call(summary, "get", { memory_id: mainFact.id }), { code: "MEMORY_SESSION_SCOPE_REQUIRED" });
  await assert.rejects(store.readMemoryTopicSnapshot(summary), { code: "MEMORY_SCOPE_MISMATCH" });
  await assert.rejects(store.readOrdinaryRecallInputs(scope), { code: "MEMORY_SCOPE_MISMATCH" });
  assert.equal((await call(task.id, "get", { memory_id: mainFact.id })).memory.content, mainFact.content);
});

test("restart wakes only the unstarted request at the queue head and preserves uncertain receipts", async t => {
  const f = await fixture(t);
  const sessionId = f.task.id;
  const ref = await f.port.readCoordinationRequestReference(sessionId);
  const binding = f.seed.getLogicalSession(sessionId).activeBinding;
  const pending = () => f.port.readPendingCoordinationEffects({kinds:["coordination.request"]});
  const recover = () => f.port.command("coordinationRequestRecover", []);
  const prepare = id => f.port.command("coordinationRequestPrepareRun", [id]);
  const admit = async name => {
    const messageId = "operation:" + name, message = {text:name, images:[]};
    const source = {type:"remote-client", messageId};
    const {delivery,task} = await f.port.admitUserMessage({sessionId, agentId:f.agent.agentId,
      binding, messageId, deliveryId:"delivery:" + name, text:name, source, content:message});
    const row = await f.port.command("coordinationRequestAdmit", [ref,message,source,delivery,task]);
    const [wake] = await pending();
    assert.equal(wake.input.requestId, row.request_id);
    await f.port.claimCoordinationEffect(wake.effectId);
    return wake;
  };
  const first = await admit("one"), second = await admit("two");
  await f.restart();
  // Startup reconciles requests before the dispatcher retires abandoned claims.
  await recover();
  await f.port.recoverCoordinationEffects({limit:100});
  await recover();
  const wakes = await pending();
  assert.deepEqual(wakes.map(w => w.input), [first.input]);
  assert.notEqual(wakes[0].effectId, first.effectId);
  for (const old of [first, second]) {
    assert.equal((await f.port.readCoordinationEffect(old.effectId)).phase, "unknown");
    assert.equal(await f.port.claimCoordinationEffect(old.effectId), null);
  }
  // Another crash can leave only archived receipts for this head.
  await f.port.claimCoordinationEffect(wakes[0].effectId);
  await f.restart();
  await f.port.recoverCoordinationEffects({limit:100});
  await recover();
  const [replacement] = await pending();
  assert.deepEqual(replacement.input, first.input);
  await f.port.claimCoordinationEffect(replacement.effectId);
  assert.equal(await prepare(second.input.requestId), null);
  assert.equal((await prepare(first.input.requestId)).row.message_id, "operation:one");
  assert.equal(await prepare(first.input.requestId), null);
  assert.deepEqual((await pending()).map(w => w.input), [second.input]);
  assert.equal((await prepare(second.input.requestId)).row.message_id, "operation:two");
  assert.equal((await f.port.readMessageQueue(sessionId)).count, 0);
});

test("an abandoned wake cannot override a paused queue, changed route or Provider attempt", async t => {
  const f = await fixture(t);
  const sessionId = f.task.id, messageId = "operation:guard";
  const ref = await f.port.readCoordinationRequestReference(sessionId);
  const binding = f.seed.getLogicalSession(sessionId).activeBinding;
  const source = {type:"desktop", messageId}, message = {text:"guard", images:[]};
  const {delivery,task} = await f.port.admitUserMessage({sessionId, agentId:f.agent.agentId, binding,
    messageId, deliveryId:"delivery:guard", text:message.text, source, content:message});
  await f.port.command("coordinationRequestAdmit", [ref,message,source,delivery,task]);
  const pending = () => f.port.readPendingCoordinationEffects({kinds:["coordination.request"]});
  const [wake] = await pending();
  await f.port.claimCoordinationEffect(wake.effectId);
  const paused = await f.port.setMessageQueuePaused(sessionId, true, 0);
  await f.restart();
  await f.port.recoverCoordinationEffects({limit:100});
  await f.port.command("coordinationRequestRecover", []);
  assert.deepEqual(await pending(), []);
  await f.port.setMessageQueuePaused(sessionId, false, paused.generation);
  const [resumed] = await pending();
  await f.port.claimCoordinationEffect(resumed.effectId);
  await f.port.recoverCoordinationEffects({limit:100});
  f.seed.db.run("UPDATE message_deliveries SET routing_version=routing_version+1 WHERE delivery_id=?", [delivery.deliveryId]);
  await f.port.command("coordinationRequestRecover", []);
  assert.deepEqual(await pending(), []);
  f.seed.db.run("UPDATE message_deliveries SET routing_version=?,attempt_count=1 WHERE delivery_id=?",
    [delivery.routingVersion, delivery.deliveryId]);
  await f.port.command("coordinationRequestRecover", []);
  assert.deepEqual(await pending(), []);
  assert.equal((await f.port.readMessageQueue(sessionId)).count, 1);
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
