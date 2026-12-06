import test from 'node:test';
import assert from 'node:assert/strict';
import { ProjectChatReadOnlyTurnService, conversationWorktreeBlocker } from '../src/application/projectChatReadOnlyTurnService.mjs';
function fixture({ provider = 'codex-app-server', kind = 'projectChat', supported = true, images = true } = {}) {
  let job = {id:'merge',status:'paused',phase:'conflict',details:{dispatchSafety:{blockedWorktreeIds:['main']}}};
  let session = {id:'session',sessionKind:kind,provider,cwd:'/tmp',external:{provider}};
  const reference={sessionId:'session',logicalSessionId:'logical',bindingId:'binding',routingVersion:1,providerId:provider};
  const turns=new Map(),items=[],calls=[],terminal=[];
  let delivery={status:'dispatching',sessionId:'session',bindingId:'binding',routingVersion:1};
  const store={getSession:()=>session,getLogicalSessionByLegacySessionId:()=>({legacySessionId:'session',repositoryId:'repo',activeWorkspaceId:'main'}),
    listWorktreeIntegrationJobsForWorktree:()=>job?[job]:[],getSessionTurn:(_s,_b,id)=>turns.get(id),hasUnsettledSessionTurn:()=>false,
    upsertSessionTurn:t=>turns.set(t.turnId,{execution_status:t.executionStatus}),upsertSession:s=>session=s,
    upsertTimelineItemProjection:(_s,item)=>items.push(item),getSessionTimelineHistoryPage:()=>({items:[{type:'userMessage',text:'earlier discussion'}]}),
    getMessageDelivery:()=>delivery,updateMessageDelivery:(_id,patch)=>delivery={...delivery,...patch}};
  const port = {
    getSession: async () => session,
    readProjectChatReadOnlyRequirement: async () => kind === 'projectChat' && Boolean(job),
    beginProjectChatReadOnlyTurn: async ({ turnId }) => {
      if (turns.has(turnId)) return { replay: true };
      turns.set(turnId, { execution_status: 'running' });
      delivery = { ...delivery, status: 'processing' };
      return { claimId: 'claim', session, history: [{ role: 'user', text: 'earlier discussion' }], item: { text: 'Starting' } };
    },
    finishProjectChatReadOnlyTurn: async ({ turnId, status, text }) => {
      turns.set(turnId, { execution_status: status });
      const item = { text }; items.push(item);
      return { item, status, event: { type: `turn.${status}`, turnId } };
    }
  };
  const registry={supports:()=>supported,get:()=>({descriptor:{metadata:{backgroundExecutionPolicies:supported?['no-tools']:[],backgroundImages:images}}})};
  const planner={run:async request=>{calls.push(request);return {text:'Discussion reply'};}};
  const service=new ProjectChatReadOnlyTurnService({store:port,registry,planner,onTerminal:t=>terminal.push(t)});
  return {store,port,registry,reference,service,calls,items,turns,terminal,planner,release:()=>job=null,delivery:()=>delivery};
}
for(const provider of ['codex-app-server','claude-agent-sdk']) test(`${provider}: conflict Project Chat uses isolated no-tools turn, normal mode resumes after release`,async()=>{
  const f=fixture({provider});
  assert.equal(conversationWorktreeBlocker(f.store,f.registry,f.reference),null);
  await f.service.send(f.reference,{text:'Explain this'},{idempotencyKey:'delivery'});
  assert.equal(f.calls.length,1);assert.equal(f.calls[0].executionPolicy,'no-tools');assert.equal(f.calls[0].permissionProfile,'read-only');
  assert.equal(f.calls[0].allowProviderFallback,false);assert.equal(f.calls[0].preferredProviderId,provider);
  assert.match(f.calls[0].prompt,/earlier discussion/);
  assert.equal(f.delivery().status,'processing');assert.equal(f.terminal[0].status,'completed');
  assert.equal(f.items.at(-1).text,'Discussion reply');
  f.release();assert.equal(await f.service.required(f.reference),false);
});
test('worker remains blocked and unsupported provider never silently falls back',async()=>{
  const worker=fixture({kind:'worker'});assert.equal(conversationWorktreeBlocker(worker.store,worker.registry,worker.reference).reason,'WORKTREE_CONFLICT_OR_RECOVERY');
  const f=fixture({provider:'other',supported:false});
  assert.equal(conversationWorktreeBlocker(f.store,f.registry,f.reference).reason,'PROJECT_CHAT_READ_ONLY_UNSUPPORTED');
  await f.service.send(f.reference,'hello');assert.equal(f.terminal[0].status,'failed');assert.equal(f.calls.length,0);assert.match(f.items.at(-1).text,/不支持/);
});
test('failure settles the visible turn without native fallback; interruption is propagated',async()=>{
  const f=fixture();f.planner.run=async()=>{throw new Error('failed');};
  await f.service.send(f.reference,'hello');assert.equal(f.terminal[0].status,'failed');
  const g=fixture();g.planner.run=async request=>{await g.service.interrupt(g.reference);assert.equal(request.signal.aborted,true);return {text:'late reply'};};
  await g.service.send(g.reference,'hello');assert.equal(g.terminal[0].status,'cancelled');assert.ok(!g.items.some(i=>i.text==='late reply'));
});
test('images are explicitly rejected and terminal replay does not invoke model twice',async()=>{
  const f=fixture({images:false});await f.service.send(f.reference,{text:'image',images:[{}]});assert.equal(f.terminal[0].status,'failed');assert.match(f.items.at(-1).text,/无法读取图片/);
  await f.service.send(f.reference,'hello',{idempotencyKey:'same'});await f.service.send(f.reference,'hello',{idempotencyKey:'same'});
  assert.equal(f.calls.length,1);
});

test('unknown admission cannot invoke the model or fabricate a failed turn',async()=>{
  const f=fixture();let settlements=0;
  f.port.beginProjectChatReadOnlyTurn=async()=>{throw Object.assign(new Error('lost commit ACK'),{code:"STORE_WRITE_COMMITTED_RESULT_UNAVAILABLE", committed: true});};
  f.port.finishProjectChatReadOnlyTurn=async()=>{settlements++;};
  await assert.rejects(f.service.send(f.reference,'hello'),{code:"STORE_WRITE_COMMITTED_RESULT_UNAVAILABLE", committed: true});
  assert.equal(f.calls.length,0);assert.equal(settlements,0);
});
test('unknown terminal commit cannot overwrite success with failure or resend',async()=>{
  const f=fixture();let settlements=0;
  f.port.finishProjectChatReadOnlyTurn=async()=>{settlements++;throw Object.assign(new Error('lost commit ACK'),{code:"STORE_WRITE_COMMITTED_RESULT_UNAVAILABLE", committed: true});};
  await assert.rejects(f.service.send(f.reference,'hello'),{code:"STORE_WRITE_COMMITTED_RESULT_UNAVAILABLE", committed: true});
  assert.equal(f.calls.length,1);assert.equal(settlements,1);assert.equal(f.terminal.length,0);
});

test('direct worker messages bypass Git blockers while autonomous messages remain waiting', async () => {
  const f = fixture({kind:'worker'});
  for (const type of ['desktop','remote-client']) {
    assert.equal(conversationWorktreeBlocker(f.store,f.registry,f.reference,{kind:'user',source:{type}}),null);
  }
  const chat = fixture();
  assert.equal(conversationWorktreeBlocker(chat.store,chat.registry,chat.reference,
    {kind:'user',source:{type:'scheduled_session_task'}}).reason,'WORKTREE_CONFLICT_OR_RECOVERY');
});

test('supported isolated discussion carries images and gives the model current workspace facts',async()=>{
  const f=fixture();
  const begin=f.port.beginProjectChatReadOnlyTurn;
  f.port.beginProjectChatReadOnlyTurn=async input=>({...await begin(input),workspace:{phase:'conflict',conflictFiles:['app.swift'],recoveryAction:'Open conflict session'}});
  const images=[{absolutePath:'/tmp/local-after-send.png',mimeType:'image/png'}];
  await f.service.send(f.reference,{text:'解释这张图和冲突',images},{source:{type:'desktop'}});
  assert.deepEqual(f.calls[0].images,images);
  assert.match(f.calls[0].prompt,/app.swift/);
  assert.match(f.calls[0].prompt,/Open conflict session/);
  assert.equal(f.terminal[0].status,'completed');
});

test("first send refreshes a paused conflict before choosing the executor", async () => {
  const f = fixture();
  let restriction = {reason:"WORKTREE_CONFLICT_OR_RECOVERY",jobId:"old"};
  let probes = 0;
  f.port.readProjectChatReadOnlyRequirement = async () => restriction;
  f.service.reconcileDispatchSafety = async id => { assert.equal(id,"old"); probes++; restriction = null; };
  assert.equal(await f.service.required(f.reference),false);
  assert.equal(await f.service.required(f.reference),false);
  assert.equal(probes,1);
});
