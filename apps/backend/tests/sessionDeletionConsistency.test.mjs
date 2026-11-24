import {testWorkerAt} from "./helpers/testWorkerAt.mjs";
import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {CorptieStore} from '../src/store/corptieStore.mjs';
import {AsyncCorptieStore} from '../src/store/asyncCorptieStore.mjs';
import {AsyncCollaborationCore} from '../src/application/asyncCoordinationServices.mjs';
import {AgentProviderRegistry} from '../src/agent-provider/agentProviderRegistry.mjs';
import {CallbackAgentProvider} from '../src/agent-provider/callbackAgentProvider.mjs';
import {AGENT_PROVIDER_CAPABILITIES as C} from '../src/agent-provider/contracts.mjs';
import {createSessionApplicationComposition} from '../src/application/sessionApplicationComposition.mjs';
import {createControlPlaneProjection} from '../src/application/controlPlaneProjection.mjs';

async function fixture(t,{lostAcknowledgement=false}={}){
 const directory=await mkdtemp(join(tmpdir(),'corptie-delete-consistency-'));
 const paths={dbPath:join(directory,'db.sqlite'),configPath:join(directory,'config.json'),dataRoot:directory};
 const seed=new CorptieStore(paths);await seed.initialize();
 const agent=seed.createAgent({name:'Deletion_worker',role:'independentContributor'});
 const input={id:'session:delete',title:'Delete_test',provider:'test',agentId:agent.agentId,sessionKind:'assistantChat',external:{provider:'test',threadId:'native:delete'}};
 seed.createSession(input);seed.createSession({id:'session:unrelated',title:'Unrelated',provider:'test',sessionKind:'assistantChat'});
 seed.createLogicalSessionRoute({logicalSessionId:'logical:delete',legacySessionId:input.id,providerThreadId:'native:delete',providerSessionId:'native:delete',providerId:'test',bindingId:'binding:delete',boundCwd:directory,sessionName:'Delete_test'});
 seed.upsertTimelineItemProjection(input.id,{id:'item:delete',type:'agentMessage',text:'Preserved until commit'});
 let store=new AsyncCorptieStore({...paths,readConcurrency:1,startupTimeoutMs:10000,...(lostAcknowledgement?{
  createWorker: testWorkerAt(new URL('./fixtures/messageDomainDelayedAcknowledgementWorker.mjs',import.meta.url)),writeTimeoutMs:250,
  config:{messageDomainTestFault:{method:'removeSessionApplicationBinding',delayMs:1000}}
 }: {})});
 t.after(async()=>{await store.close();await seed.close();await rm(directory,{recursive:true,force:true});});
 await store.initialize();let core=new AsyncCollaborationCore({store});await core.bindSession({agentId:agent.agentId,sessionId:input.id});
 const calls=[],events=[],timeline=[];let notifications=0;
 const registry=new AgentProviderRegistry([new CallbackAgentProvider({id:'test',displayName:'Test',transport:'test',capabilities:[C.SESSION_DELETE]},
  {deleteSession:async reference=>{calls.push(reference.providerSessionId);return {};}})]);
 // Production resolves this DTO from the same named Worker snapshot. No test
 // connection is consulted by the application reference or mutation paths.
 const resolve=async requested=>{
  const data=await store.getSessionReferenceData(requested);if(!data)return null;
  const binding=data.logical?.activeBinding;
  return {sessionId:data.sessionId,logicalSessionId:data.logical?.logicalSessionId??null,requestedSessionId:requested,
   bindingId:binding?.bindingId??null,routingVersion:data.logical?.routingVersion??null,
   providerId:binding?.providerId??'test',providerSessionId:binding?.providerSessionId??data.sessionId,
   metadata:{session:data.session,providerMetadata:binding?.providerMetadata??{}}};
 };
 const application=()=>createSessionApplicationComposition({store,agentProviderRegistry:registry,sessionBindingRepository:{resolve},collaborationCore:core,emitEvent:(...args)=>events.push(args)});
 store.setStateDirtyListener(()=>notifications++);store.setTimelineDirtyListener(change=>timeline.push(change));
 return {seed,input,agent,calls,events,timeline,resolve,application,get store(){return store;},get core(){return core;},get notifications(){return notifications;},
  restart:async()=>{await store.close();store=new AsyncCorptieStore({...paths,readConcurrency:1,startupTimeoutMs:10000});await store.initialize();core=new AsyncCollaborationCore({store});}};
}

test('failed real Worker deletion rolls back ownership, route, aliases and timeline; retry retires exactly one Session',async t=>{
 const f=await fixture(t),{seed,input,agent}=f,service=f.application();
 const before={session:seed.getSession(input.id),logical:seed.getLogicalSession('logical:delete'),agent:await f.core.getAgent(agent.agentId),items:seed.getItems(input.id),revision:seed.stateRevision()};
 // A real SQLite failure in the writer's final tombstone statement, after the
 // earlier ownership/route writes. A main-thread monkeypatch cannot cause this.
 seed.db.run("CREATE TRIGGER reject_test_session_tombstone BEFORE UPDATE OF deleted_at ON sessions WHEN NEW.deleted_at IS NOT NULL BEGIN SELECT RAISE(ABORT,'injected late Session tombstone failure'); END");
 try{await assert.rejects(service.deleteSession('logical:delete'),/injected late Session tombstone failure/);}
 finally{seed.db.run('DROP TRIGGER reject_test_session_tombstone');}
 assert.deepEqual(seed.getSession(input.id),before.session);assert.deepEqual(seed.getLogicalSession('logical:delete'),before.logical);
 assert.deepEqual(await f.core.getAgent(agent.agentId),before.agent);assert.deepEqual(seed.getItems(input.id),before.items);
 assert.equal(seed.stateRevision(),before.revision);assert.equal(f.notifications,0);assert.equal(f.timeline.length,0);assert.equal(f.events.length,0);
 assert.ok(seed.getLogicalSessionByName('Delete_test'));assert.ok(await f.resolve('logical:delete'));
 assert.deepEqual((await f.store.readPendingProductEventOutbox(100)).filter(event=>event.type==='SessionDeleted'),[]);
 const result=await service.deleteSession('logical:delete');assert.equal(result.deleted,true);
 assert.deepEqual(f.calls,['native:delete','native:delete']);assert.equal(seed.getSession(input.id),null);assert.equal(seed.getLogicalSession('logical:delete'),null);
 assert.equal(seed.getLogicalSessionByName('Delete_test'),null);assert.equal(await f.resolve(input.id),null);
 assert.deepEqual(seed.listActiveProviderSessionIds('test').filter(id=>id==='native:delete'),[]);assert.deepEqual(seed.getItems(input.id),[]);
 assert.equal((await f.core.getAgent(agent.agentId)).currentSessionId,null);assert.equal(f.notifications,1);
 assert.equal(f.timeline.length,1);assert.equal(f.timeline[0].quickMessagesGlobalChanged,true);
 const events=(await f.store.readPendingProductEventOutbox(100)).filter(event=>event.type==='SessionDeleted');
 assert.equal(events.length,1);assert.equal(events[0].payload.sessionId,input.id);
 assert.equal(seed.getProviderThreadBinding('native:delete').state,'invalid');assert.ok(seed.selectOne('SELECT deleted_at FROM sessions WHERE id=?',[input.id]).deleted_at);
 const projection=createControlPlaneProjection({store:f.store,decorateSessionForClient:session=>session});
 assert.equal(await projection.readControlPlaneEntity('session',input.id),null);
 assert.equal(seed.upsertSession(input),false,'late Provider snapshots cannot resurrect a deleted Session');
 const revision=seed.stateRevision();await assert.rejects(service.deleteSession('logical:delete'),{code:'SESSION_NOT_FOUND'});
 assert.equal(f.calls.length,2);assert.equal(seed.stateRevision(),revision);assert.ok(seed.getSession('session:unrelated'));assert.deepEqual(seed.selectAll('PRAGMA foreign_key_check'),[]);
});

test('lost deletion commit ACK survives restart without replaying the Provider deletion or event',async t=>{
 const f=await fixture(t,{lostAcknowledgement:true});
 // The acknowledgement was lost but the commit receipt was not, so the delete is
 // decided as committed and reported instead of surfacing an undecided outcome.
 assert.equal((await f.application().deleteSession('logical:delete')).deleted,true);
 assert.equal(f.seed.getSession(f.input.id),null);assert.deepEqual(f.calls,['native:delete']);
 await f.restart();await assert.rejects(f.application().deleteSession('logical:delete'),{code:'SESSION_NOT_FOUND'});
 assert.deepEqual(f.calls,['native:delete']);
 const events=(await f.store.readPendingProductEventOutbox(100)).filter(event=>event.type==='SessionDeleted');assert.equal(events.length,1);
 assert.deepEqual(f.seed.selectAll('PRAGMA foreign_key_check'),[]);
});
