import {testWorkerAt} from "./helpers/testWorkerAt.mjs";
import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {CorptieStore} from '../src/store/corptieStore.mjs';
import {AsyncCorptieStore} from '../src/store/asyncCorptieStore.mjs';
import {AsyncCollaborationCore} from '../src/application/asyncCoordinationServices.mjs';
import {AgentProviderRegistry} from '../src/agent-provider/agentProviderRegistry.mjs';
import {CallbackAgentProvider} from '../src/agent-provider/callbackAgentProvider.mjs';
import {AGENT_PROVIDER_CAPABILITIES as C} from '../src/agent-provider/contracts.mjs';
import {createSessionApplicationComposition} from '../src/application/sessionApplicationComposition.mjs';
import {createControlPlaneProjection} from '../src/application/controlPlaneProjection.mjs';

async function fixture(t,{lostAcknowledgement=false,providerFailures=0}={}){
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
  {deleteSession:async reference=>{calls.push(reference.providerSessionId);if(providerFailures-- > 0)throw new Error("offline provider");return {};}})]);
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
 const application=(options={})=>createSessionApplicationComposition({store,agentProviderRegistry:registry,sessionBindingRepository:{resolve},collaborationCore:core,emitEvent:(...args)=>events.push(args),...options});
 store.setStateDirtyListener(()=>notifications++);store.setTimelineDirtyListener(change=>timeline.push(change));
 return {directory,seed,input,agent,calls,events,timeline,resolve,application,get store(){return store;},get core(){return core;},get notifications(){return notifications;},
  restart:async()=>{await store.close();store=new AsyncCorptieStore({...paths,readConcurrency:1,startupTimeoutMs:10000});await store.initialize();core=new AsyncCollaborationCore({store});}};
}

test('failed final erasure page leaves a fenced, resumable job; retry retires exactly one Session',async t=>{
 const f=await fixture(t),{seed,input,agent}=f,service=f.application();
 seed.db.run(`CREATE TABLE observation_turn_executions(turn_execution_id TEXT, logical_session_id TEXT, provider_binding_id TEXT,raw_manifest_json TEXT);
  INSERT INTO observation_turn_executions VALUES ('one','logical:delete','old-binding',NULL),('two','session:unrelated','other',NULL)`);
 seed.db.run("CREATE TRIGGER reject_test_session_tombstone BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT,'injected late Session tombstone failure'); END");
 try{await assert.rejects(service.deleteSession('logical:delete'),/injected late Session tombstone failure/);}
 finally{seed.db.run('DROP TRIGGER reject_test_session_tombstone');}
 assert.equal(seed.getSession(input.id),null);
 assert.equal(seed.getItems(input.id).length,0);
 const pending=await f.store.readSessionErasure(input.id);
 assert.ok(pending.historyPage != null);
 assert.deepEqual(f.calls,[]);
 const result=await service.deleteSession('logical:delete');assert.equal(result.deleted,true);
 assert.deepEqual(f.calls,['native:delete']);assert.equal(seed.getSession(input.id),null);assert.equal(seed.getLogicalSession('logical:delete'),null);
 assert.equal(seed.getLogicalSessionByName('Delete_test'),null);assert.equal(await f.resolve(input.id),null);
 assert.deepEqual(seed.listActiveProviderSessionIds('test').filter(id=>id==='native:delete'),[]);assert.deepEqual(seed.getItems(input.id),[]);
 assert.equal((await f.core.getAgent(agent.agentId)).currentSessionId,null);assert.equal(f.notifications,1);
 assert.equal(f.timeline.length,1);assert.equal(f.timeline[0].quickMessagesGlobalChanged,true);
 const events=(await f.store.readPendingProductEventOutbox(100)).filter(event=>event.type==='SessionDeleted');
 assert.equal(events.length,1);assert.equal(events[0].payload.sessionId,input.id);
 assert.deepEqual(seed.selectAll("SELECT turn_execution_id FROM observation_turn_executions"),[{turn_execution_id:"two"}]);
 assert.equal(seed.getProviderThreadBinding('native:delete'),null);
 assert.equal(seed.selectOne('SELECT * FROM sessions WHERE id=?',[input.id]),null);
 assert.equal(seed.selectOne('SELECT * FROM logical_sessions WHERE logical_session_id=?',['logical:delete']),null);
 assert.equal(seed.selectOne('SELECT * FROM session_events WHERE session_id=?',[input.id]),null);
 const projection=createControlPlaneProjection({store:f.store,decorateSessionForClient:session=>session});
 assert.equal(await projection.readControlPlaneEntity('session',input.id),null);
 assert.equal(seed.upsertSession(input),false,'late Provider snapshots cannot resurrect a deleted Session');
 const revision=seed.stateRevision();assert.equal((await service.deleteSession('logical:delete')).deleted,true);
 assert.equal(f.calls.length,1);assert.equal(seed.stateRevision(),revision);assert.ok(seed.getSession('session:unrelated'));assert.deepEqual(seed.selectAll('PRAGMA foreign_key_check'),[]);
});

test('lost deletion commit ACK survives restart without replaying the Provider deletion or event',async t=>{
 const f=await fixture(t,{lostAcknowledgement:true});
 // The acknowledgement was lost but the commit receipt was not, so the delete is
 // decided as committed and reported instead of surfacing an undecided outcome.
 assert.equal((await f.application().deleteSession('logical:delete')).deleted,true);
 assert.equal(f.seed.getSession(f.input.id),null);assert.deepEqual(f.calls,['native:delete']);
 await f.restart();assert.equal((await f.application().deleteSession('logical:delete')).deleted,true);
 assert.deepEqual(f.calls,['native:delete']);
 const events=(await f.store.readPendingProductEventOutbox(100)).filter(event=>event.type==='SessionDeleted');assert.equal(events.length,1);
 assert.deepEqual(f.seed.selectAll('PRAGMA foreign_key_check'),[]);
});

test('task reclamation retries the retained Provider target after restart', async t => {
 const f = await fixture(t, {providerFailures:1});
 await assert.rejects(f.application().deleteSessionForTaskDeletion(f.input.id), /offline provider/);
 assert.equal(f.seed.getSession(f.input.id), null);
 assert.equal((await f.store.readSessionErasure(f.input.id)).threads.length, 1);
 await f.restart();
 assert.equal((await f.application().deleteSessionForTaskDeletion(f.input.id)).deleted,true);
 assert.deepEqual(f.calls,['native:delete','native:delete']);
 assert.deepEqual(await f.store.listSessionErasures(),[]);
});

test('restoring a pre-deletion database applies the receipt before serving history and retains the parent delivery', async t => {
 const f = await fixture(t);
 const ledger = join(f.directory,'session-erasures');
 const project = f.seed.createProject({name:'Parent_project',contributorAgentIds:[f.agent.agentId]});
 const parent = f.seed.createTask({title:'Parent_delivery',projectId:project.id});
 f.seed.db.run(`INSERT INTO task_snapshots(id,task_id,version,title,created_by_session_id,content_hash,created_at)
   VALUES(?,?,1,?,?,?,?)`,['snapshot:accepted',parent.id,'Delivered',f.input.id,'accepted-version',new Date().toISOString()]);
 await mkdir(ledger);
 const name = createHash('sha256').update(f.input.id).digest('hex')+'.json';
 await writeFile(join(ledger,name),JSON.stringify({sessionId:f.input.id,logicalSessionId:'logical:delete'}));
 const app = f.application({erasureDirectory:()=>ledger});
 await app.replaySessionErasures();
 assert.equal(f.seed.getSession(f.input.id),null);
 assert.equal(f.seed.selectOne("SELECT title FROM task_snapshots WHERE id='snapshot:accepted'").title,'Delivered');
 assert.equal((await app.deleteSession(f.input.id)).deleted,true);
 assert.deepEqual(f.calls,['native:delete']);
 assert.deepEqual(f.seed.selectAll('PRAGMA foreign_key_check'),[]);
});

test('task erasure resumes durable bounded history pages after restart',async t=>{
 const f=await fixture(t);
 for(let i=0;i<260;i++)f.seed.upsertTimelineItemProjection(f.input.id,{id:"large:"+i,type:"agentMessage",text:"history"});
 const ref=await f.resolve(f.input.id);
 const job=await f.store.removeSessionApplicationBinding(ref,true,true);
 assert.equal(job.historyPage,0);
 await f.store.drainSessionErasurePage(job.sessionId);
 assert.equal(f.seed.selectOne("SELECT count(*) n FROM session_items WHERE session_id=?",[job.sessionId]).n,133);
 await f.restart();
 assert.equal((await f.application().deleteSessionForTaskDeletion(job.sessionId)).deleted,true);
 assert.equal(f.seed.selectOne("SELECT count(*) n FROM session_items WHERE session_id=?",[job.sessionId]).n,0);
 assert.deepEqual(f.calls,["native:delete"]);
});

test('old phase-four jobs drain all inbox ownership paths in bounded commits and fence late events', async t => {
  const f = await fixture(t);
  const ref = await f.resolve(f.input.id);
  const insert = (id, session, logical, binding) => f.seed.db.run(
    `INSERT INTO provider_event_inbox(provider_id,provider_session_id,provider_event_id,binding_id,
      logical_session_id,session_id,routing_version,event_type,received_at,raw_payload_json,normalized_event_json,status)
      VALUES('test','thread',?,?,?,?,1,'event','now','{}','{}','received')`, [id,binding,logical,session]);
  for (let i = 0; i < 260; i++) insert('logical'+i,null,ref.logicalSessionId,'other');
  insert('binding',null,null,ref.bindingId);
  insert('session',f.input.id,null,'other');
  insert('keep','session:unrelated',null,'other');
  await f.store.removeSessionApplicationBinding(ref,true,true);
  f.seed.db.run("UPDATE session_erasure_jobs SET targets_json=json_set(targets_json,'$.historyPage',4)");
  const count = () => f.seed.selectOne('SELECT count(*) n FROM provider_event_inbox').n;
  const before = count();
  const job = await f.store.drainSessionErasurePage(f.input.id);
  assert.equal(job.historyPage,4);
  assert.equal(count(),before-128);
  await f.restart();
  await f.application().deleteSessionForTaskDeletion(f.input.id);
  assert.deepEqual(f.seed.selectAll('SELECT provider_event_id FROM provider_event_inbox'),[{provider_event_id:'keep'}]);
  assert.throws(() => insert('late',null,null,ref.bindingId), /SESSION_PERMANENTLY_DELETED/);
});

test('legacy page four resumes indexed inbox cleanup through all three ownership paths',async t=>{
 const f=await fixture(t);
 const insert=(key,logical,physical,binding)=>f.seed.db.run(`INSERT INTO provider_event_inbox
   (provider_id,provider_session_id,provider_event_id,binding_id,logical_session_id,session_id,
    routing_version,event_type,received_at,raw_payload_json,normalized_event_json,status)
   VALUES('test','test',?,?,?,?,1,'test','now','{}','{}','applied')`,[key,binding,logical,physical]);
 for(let i=0;i<130;i++)insert('logical:'+i,'logical:delete',null,'other');
 insert('binding',null,null,'binding:delete');
 insert('physical',null,f.input.id,'other');
 insert('unrelated',null,'session:unrelated','other');
 const job=await f.store.removeSessionApplicationBinding(await f.resolve(f.input.id),true,true);
 for(let n=0;n<4;n++)await f.store.drainSessionErasurePage(job.sessionId);
 assert.equal((await f.store.readSessionErasure(job.sessionId)).historyPage,4);
 await f.store.drainSessionErasurePage(job.sessionId);
 assert.equal(f.seed.selectOne("SELECT count(*) n FROM provider_event_inbox WHERE logical_session_id='logical:delete'").n,2);
 await f.restart();
 await f.application().deleteSessionForTaskDeletion(job.sessionId);
 assert.deepEqual(f.seed.selectAll('SELECT provider_event_id FROM provider_event_inbox').map(r=>r.provider_event_id),['unrelated']);
});

test('the background sweep defers only the RESTRICT stage and resumes after the reference is removed', async t => {
  const { store, seed, input, agent } = await fixture(t);
  const { logicalSessionCleanupStage } = await import('../src/store/sessionErasure.mjs');
  const project = seed.createProject({ name: 'Deletion_project', contributorAgentIds: [agent.agentId] });
  const logical = 'logical:delete';
  seed.db.run(`INSERT INTO artifacts(artifact_id,project_id,title,visibility,created_by_actor_id,created_at,updated_at)
    VALUES ('a',?,'sample','project_private','user','ts','ts')`, [project.id]);
  seed.db.run("INSERT INTO artifact_versions(artifact_id,version,byte_length,created_by_actor_id,created_at) VALUES ('a',1,0,'user','ts')");
  seed.db.run(`INSERT INTO artifact_references(reference_id,artifact_id,project_id,relation,version_policy,pinned_version,authorized_by_actor_id,authorized_at)
    VALUES ('r','a',?,'handoff','fixed',1,'user','ts')`, [project.id]);
  seed.db.run(`INSERT INTO artifact_session_publish_operations
    VALUES ('scope',?,?,'hash','key','fingerprint','a','r',1,'completed','ts')`, [project.id, logical]);
  const job = { sessionId: input.id, logicalSessionId: logical, historyPage: 99, cleanupStage: logicalSessionCleanupStage - 1 };
  seed.db.run("INSERT INTO session_erasure_jobs VALUES (?,?,?,?)", [input.id, logical, null, JSON.stringify(job)]);
  const available = () => store.listSessionErasures(null, { independentOnly: true });
  assert.deepEqual(await available(), [{ session_id: input.id }]);
  assert.equal((await store.drainSessionErasurePage(input.id)).cleanupStage, logicalSessionCleanupStage);
  assert.deepEqual(await available(), []);
  assert.deepEqual(await store.listSessionErasures(), [{ session_id: input.id }]);
  assert.equal(seed.selectOne("SELECT COUNT(*) n FROM artifact_session_publish_operations").n, 1);
  seed.db.run("DELETE FROM artifact_session_publish_operations WHERE actor_scope_id='scope'");
  assert.deepEqual(await available(), [{ session_id: input.id }]);
});
