import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkChatReadOnlyTurnService, conversationWorktreeBlocker } from '../src/application/workChatReadOnlyTurnService.mjs';
import { CorptieStore } from '../src/store/corptieStore.mjs';
import { SessionApplicationService } from '../src/agent-provider/sessionApplicationService.mjs';
import { createSessionMessageOperation } from '../src/application/sessionMessageOperation.mjs';
import { createRuntimeAgentWorkQueue } from '../src/runtime/runtimeAgentWorkQueue.mjs';
import { reconcileStartupQueue } from '../src/application/backendStartupMaintenance.mjs';
import { WorkApplicationService } from '../src/application/workApplicationService.mjs';
function fixture({ provider = 'codex-app-server', kind = 'workChat', supported = true, images = true } = {}) {
  let job = {id:'merge',status:'paused',phase:'conflict',details:{dispatchSafety:{blockedWorktreeIds:['main']},
    currentWorktreeId:'child', plan:{targetBranchName:'task/parent',items:[{worktreeId:'child',mergeStatus:'conflict',conflictFiles:['apps/api/chat-tools.ts']}]}}};
  let session = {id:'session',sessionKind:kind,taskId:kind === 'worker' ? 'task' : null,provider,cwd:'/tmp',external:{provider}};
  const reference={sessionId:'session',logicalSessionId:'logical',bindingId:'binding',routingVersion:1,providerId:provider};
  const turns=new Map(),items=[],calls=[],terminal=[];
  let delivery={status:'dispatching',sessionId:'session',bindingId:'binding',routingVersion:1};
  const store={getSession:()=>session,getLogicalSessionByLegacySessionId:()=>({legacySessionId:'session',repositoryId:'repo',activeWorkspaceId:'main'}),
    listWorktreeIntegrationJobsForWorktree:()=>job?[job]:[],getWorktreeIntegrationJob:()=>job,getSessionTurn:(_s,_b,id)=>turns.get(id),listUnsettledSessionTurns:()=>[],
    selectOne:()=>null,updateAgentTask:()=>{},
    upsertSessionTurn:t=>turns.set(t.turnId,{execution_status:t.executionStatus}),upsertSession:s=>session=s,
    upsertTimelineItemProjection:(_s,item)=>items.push(item),getSessionTimelineHistoryPage:()=>({items:[{type:'userMessage',text:'earlier discussion'}]}),
    getMessageDelivery:()=>delivery,updateMessageDelivery:(_id,patch)=>delivery={...delivery,...patch}};
  const registry={supports:()=>supported,get:()=>({descriptor:{metadata:{backgroundExecutionPolicies:supported?['no-tools']:[],backgroundImages:images}}})};
  const planner={run:async request=>{calls.push(request);return {text:'Discussion reply'};}};
  const service=new WorkChatReadOnlyTurnService({store,registry,planner,onTerminal:t=>terminal.push(t)});
  return {store,registry,reference,service,calls,items,turns,terminal,planner,release:()=>job=null,delivery:()=>delivery};
}
for(const provider of ['codex-app-server','claude-sdk']) test(`${provider}: conflict Work Chat uses isolated no-tools turn, normal mode resumes after release`,async()=>{
  const f=fixture({provider});
  assert.equal(conversationWorktreeBlocker(f.store,f.registry,f.reference),null);
  await f.service.send(f.reference,{text:'Explain this'},{idempotencyKey:'delivery'});
  assert.equal(f.calls.length,1);assert.equal(f.calls[0].executionPolicy,'no-tools');assert.equal(f.calls[0].permissionProfile,'read-only');
  assert.equal(f.calls[0].allowProviderFallback,false);assert.equal(f.calls[0].preferredProviderId,provider);
  assert.match(f.calls[0].prompt,/earlier discussion/);
  assert.equal(f.delivery().status,'processing');assert.equal(f.terminal[0].status,'completed');
  assert.equal(f.items.at(-1).text,'Discussion reply');
  f.release();assert.equal(f.service.required(f.reference),false);
});
for (const provider of ['codex-app-server','claude-sdk']) test(`${provider}: user can discuss a real worker conflict from desktop or mobile while autonomous work waits`,async()=>{
  for (const type of ['desktop','remote-client']) {
    const f=fixture({provider,kind:'worker'}), source={type,messageId:'original-message'};
    const op={kind:'user',source}, context={options:{agentTask:op},source,idempotencyKey:'original-delivery'};
    assert.equal(conversationWorktreeBlocker(f.store,f.registry,f.reference,op),null);
    assert.equal(conversationWorktreeBlocker(f.store,f.registry,f.reference,{kind:'user',source:{type:'mailbox_event'}}).reason,'WORKTREE_CONFLICT_OR_RECOVERY');
    assert.equal(f.service.required(f.reference,context),true);
    const image={absolutePath:'/managed/photo.png',mimeType:'image/png'};
    await f.service.send(f.reference,{text:'哪里有冲突？',images:[image]},context);
    assert.equal(f.terminal[0].status,'completed');
    const input=f.calls[0], prompt=JSON.parse(input.prompt);
    assert.equal(input.executionPolicy,'no-tools');assert.deepEqual(input.images,[image]);
    assert.equal(prompt.workspace.branch,'task/parent');assert.deepEqual(prompt.workspace.conflictFiles,['apps/api/chat-tools.ts']);
    assert.match(prompt.workspace.recoveryAction,/在会话中解决冲突/);
    f.release();assert.equal(f.service.required(f.reference,context),false);
  }
});
test('a provider without isolated execution returns a visible reason and settles the message',async()=>{
  const f=fixture({provider:'openclacky',kind:'worker',supported:false}), source={type:'desktop'};
  assert.equal(conversationWorktreeBlocker(f.store,f.registry,f.reference,{kind:'user',source}),null);
  const result=await f.service.send(f.reference,'hello',{source});
  assert.equal(result.delivery,'accepted');assert.equal(f.calls.length,0);
  assert.equal(f.terminal[0].status,'failed');assert.match(f.items.at(-1).text,/在会话中解决冲突/);
});
test('failure settles the visible turn without native fallback; interruption is propagated',async()=>{
  const f=fixture();f.planner.run=async()=>{throw new Error('failed');};
  await f.service.send(f.reference,'hello');assert.equal(f.terminal[0].status,'failed');
  const g=fixture();g.planner.run=async request=>{await g.service.interrupt(g.reference);assert.equal(request.signal.aborted,true);return {text:'late reply'};};
  await g.service.send(g.reference,'hello');assert.equal(g.terminal[0].status,'cancelled');assert.ok(!g.items.some(i=>i.text==='late reply'));
});
test('images are explicitly rejected and terminal replay does not invoke model twice',async()=>{
  const f=fixture({images:false});await f.service.send(f.reference,{text:'image',images:[{}]});
  assert.equal(f.terminal[0].status,'failed');assert.match(f.items.at(-1).text,/无法读取图片/);
  await f.service.send(f.reference,'hello',{idempotencyKey:'same'});await f.service.send(f.reference,'hello',{idempotencyKey:'same'});
  assert.equal(f.calls.length,1);
});
test('the next native turn receives only the discussion since the previous native answer',()=>{
  const f=fixture();
  f.store.getSessionTimelineHistoryPage=(_session,options)=>{
    assert.equal(options.beforeId,'next-question');
    return {items:[
      {type:'agentMessage',turnId:'native',text:'old native answer'},
      {type:'userMessage',text:'选择第二个方案',status:'completed'},
      {type:'agentMessage',turnId:'workchat-readonly:d',text:'收到，保留网页接口。',status:'completed'}]};
  };
  const session={id:'session',external:{lastSettledTurnId:'workchat-readonly:d'}};
  const handoff=f.service.handoffContext(session,'next-question');
  assert.match(handoff.prompt,/选择第二个方案/);assert.match(handoff.prompt,/保留网页接口/);
  assert.doesNotMatch(handoff.prompt,/old native answer/);
  assert.equal(f.service.handoffContext({id:'session',external:{lastSettledTurnId:'native'}},'next-question'),null);
});

test('a previously queued task message survives startup and gets one visible answer before its merge is released', async t => {
  const store = new CorptieStore({dbPath:':memory:',configPath:'/unused-chat-merge',manageProcessEnvironment:false});
  await store.initialize({resolveDataPath:false});
  t.after(()=>store.close());
  const agentId='agent:worker', sessionId='session:worker';
  const binding={bindingId:'binding:b',providerId:'codex-app-server',providerSessionId:'thread:t',routingVersion:1,state:'active'};
  const logical={logicalSessionId:'logical:worker',legacySessionId:sessionId,repositoryId:'repo',activeWorkspaceId:'parent',activeBinding:binding};
  store.createAgent({id:agentId,name:'Worker'});
  const work=new WorkApplicationService({store}).createWork({name:'Example',contributorAgentIds:[agentId]});
  const task=store.createTask({workId:work.id,title:'Parent',mainAgentId:agentId});
  store.upsertSession({id:sessionId,title:'Worker',agentId,workId:work.id,taskId:task.id,sessionKind:'worker',provider:binding.providerId,status:'complete'});
  store.getLogicalSession=store.getLogicalSessionByLegacySessionId=()=>logical;
  const reference=()=>({...binding,sessionId,logicalSessionId:logical.logicalSessionId,metadata:{session:store.getSession(sessionId)}});
  const job={id:'merge',status:'paused',phase:'conflict',details:{dispatchSafety:{blockedWorktreeIds:['parent']},
    currentWorktreeId:'child',plan:{targetBranchName:'task/parent',items:[{worktreeId:'child',mergeStatus:'conflict',conflictFiles:['chat-tools.ts']}]}}};
  store.listWorktreeIntegrationJobsForWorktree=()=>[job];
  store.getWorktreeIntegrationJob=()=>job;
  const registry={supports:()=>true,get:()=>({descriptor:{metadata:{backgroundExecutionPolicies:['no-tools']}}}),
    invoke:()=>assert.fail('native tools cannot write into the occupied target')};
  const app=new SessionApplicationService({registry,resolveSessionReference:reference});
  let count=0;
  app.workChatReadOnlyTurns=new WorkChatReadOnlyTurnService({store,registry,
    planner:{run:async input=>{++count;assert.equal(JSON.parse(input.prompt).message,'继续');
      assert.deepEqual(JSON.parse(input.prompt).workspace.conflictFiles,['chat-tools.ts']);return {text:'合并停在 chat-tools.ts。'};}},
    onTerminal:({turnId,status})=>{const op=store.getAgentTaskForTurn(sessionId,turnId);store.updateAgentTask(op.taskId,{status});}});
  const collaborationCore={getAgentForSession:()=>({agentId})};
  const queue=createRuntimeAgentWorkQueue({store,collaborationCore,emitEvent(){},
    inspectWorkspaceDispatchBlocker:(id,op)=>conversationWorktreeBlocker(store,registry,{sessionId:id},op),
    sendUnifiedSessionMessage:(...args)=>messages.sendUnifiedSessionMessage(...args),workspaceContinuationCoordinator:{assertWorkTarget(){}}});
  const messages=createSessionMessageOperation({store,collaborationCore,requireSessionReference:reference,
    agentProviderRegistry:registry,sessionApplicationService:app,sessionBindingReadinessProbe:{verify:()=>assert.fail('no native probe')},
    publishProviderEventOutbox(){},emitEvent(){},scheduleAgentWorkDrain(){},now:()=>new Date().toISOString(),...queue});
  const source={type:'desktop',messageId:'message:continue',deliveryId:'delivery:continue'};
  await messages.sendUnifiedSessionMessage(sessionId,'继续',source);
  const op=store.getAgentTask(source.messageId);
  store.updateAgentTask(op.taskId,{source:{...op.source,dispatchBlock:{code:'WORKTREE_CONFLICT_OR_RECOVERY',kind:'waiting'}}});
  queue.forgetRuntimeQueuedWork(sessionId,op.taskId);
  reconcileStartupQueue(store,{recover(){}},queue.registerRuntimeQueuedWork);
  await queue.drainAgentWork(sessionId);
  assert.equal(store.getMessageDelivery(source.deliveryId).status,'completed');
  assert.equal(store.getMessageDelivery(source.deliveryId).attemptCount,1);
  assert.equal(store.getAgentTask(source.messageId).status,'completed');
  assert.equal(store.getSessionTimelineHistoryPage(sessionId).items.filter(item=>item.text==='合并停在 chat-tools.ts。').length,1);
  await messages.sendUnifiedSessionMessage(sessionId,'继续',source);
  await queue.drainAgentWork(sessionId);
  assert.equal(count,1);assert.equal(job.status,'paused');
});
