import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CorptieStore } from '../src/store/corptieStore.mjs';
import { NativeDatabase } from '../src/store/nativeDatabase.mjs';
import { reserveStartupSession, failReservedSession } from '../src/store/startupSessionIdentity.mjs';
import { presentSessionManagement, withSessionParent } from '../src/application/clientSessionOwnershipCommands.mjs';
import { prepareSessionOwnershipCutover, activateSessionOwnershipCutover,
  recoverSessionOwnershipCutover } from '../../../scripts/maintenance/sessionOwnershipMaintenance.mjs';

// Count actual SQL adapter calls separately from the number of changed rows
// (including trigger writes). EXPLAIN is deliberately outside the samples.
function sample(t,store,name,fn) {
  const db=store.db;
  const measure=db.measure;
  const calls={reads:0,writes:0};
  const before=db.database.prepare('SELECT total_changes() n').get().n;
  db.measure=function(sql,source,operation,action) {
    if (operation==='selectAll'||operation==='selectOne') calls.reads++;
    if (operation==='run' && /^\s*(UPDATE|DELETE|INSERT|REPLACE)\b/i.test(sql)) calls.writes++;
    return measure.call(this,sql,source,operation,action);
  };
  let result;
  try { result=fn(); } finally {db.measure=measure;}
  const changed=db.database.prepare('SELECT total_changes() n').get().n-before;
  t.diagnostic(JSON.stringify({name,...calls,changed}));
  return {result,...calls,changed};
}

async function createFixture(t) {
  const root=mkdtempSync(join(tmpdir(),'session-work-cutover-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const dbPath=join(root,'fixture.sqlite');
  const open=async()=>{
    const store=new CorptieStore({dbPath,configPath:join(root,'test-config.json'),manageProcessEnvironment:false});
    await store.initialize({resolveDataPath:false,initializeRuntimeIndexes:false,deferHistoryBackfill:true});
    return store;
  };
  const store=await open();
  try {
    store.createAgent({id:'agent:test',name:'Test'});
    for (const id of ['work:test','work:other']) store.createProject({id,name:id.replace(':','-'),contributorAgentIds:['agent:test']});
    const legacy=sample(t,store,'before-create',()=>store.createTask({id:'task:old',title:'Existing',projectId:'work:test',mainAgentId:'agent:test'}));
    store.createSession({id:'session:old',taskId:legacy.result.id,projectId:'work:test',agentId:'agent:test',title:'Existing',status:'idle'});
    store.createLogicalSessionRoute({logicalSessionId:'logical:old',legacySessionId:'session:old',projectId:'work:test',
      sessionKind:'worker',providerId:'test',providerThreadId:'thread:test',boundCwd:root,title:'Existing'});
    store.db.run(`INSERT INTO session_items(id,session_id,turn_id,turn_status,type,title,text,created_at)
      VALUES('old','session:old','turn:test','completed','userMessage','Test','preserve','2026-01-01')`);
    store.appendSessionEvent({sessionId:'session:old',eventId:'event:one',type:'test',payload:{replyTo:'old'}});
    const reservedTask=store.createTask({id:'task:pending',title:'Pending',projectId:'work:test',mainAgentId:'agent:test'});
    const reservedProduct=store.runInTransaction(()=>reserveStartupSession(store,{task:reservedTask,
      projectId:'work:test',agentId:'agent:test',providerId:'test',title:'Pending'}));
    failReservedSession(store,reservedProduct,'before provider binding');
    const beforeOpen=sample(t,store,'before-open',()=>store.getLogicalSession('logical:old'));
    const beforeStream=sample(t,store,'before-stream',()=>store.selectAll(
      'SELECT * FROM session_events WHERE session_id=? AND sequence>? ORDER BY sequence LIMIT ?',['session:old',0,10]));
    const beforePage=sample(t,store,'before-history',()=>store.selectAll(
      'SELECT * FROM session_items WHERE session_id=? ORDER BY created_at,id LIMIT ?',['session:old',10]));
    return {root,dbPath,open,legacy,reservedProduct,beforeOpen,beforeStream,beforePage};
  } finally {await store.close();}
}

const lease={assertQuiescent(){}};
async function activate(t,fixture) {
  const {dbPath,root}=fixture;
  const db=new DatabaseSync(dbPath);
  try {
    const args={db,lease,backupPath:join(root,'before.sqlite'),checkpointPath:join(root,'prepared.sqlite'),batchSize:1};
    await assert.rejects(prepareSessionOwnershipCutover({...args,onProgress({phase,applied}){
      if (phase==='startup-reservations' && applied===1) throw new Error('interrupted');
    }}),/interrupted/);
    db.close();
    assert.throws(()=>new NativeDatabase(dbPath),/SESSION_OWNERSHIP_MAINTENANCE/);
  } catch(error) {if(db.isOpen)db.close();throw error;}
  const resumed=new DatabaseSync(dbPath);
  try {
    const prepared=await prepareSessionOwnershipCutover({db:resumed,lease,batchSize:1,
      backupPath:join(root,'before.sqlite'),checkpointPath:join(root,'prepared.sqlite')});
    assert.equal(prepared.counts['startup-reservations'].applied,0);
    t.diagnostic(JSON.stringify({counts:prepared.counts,before:prepared.before,after:prepared.after}));
    assert.equal(prepared.audit.ready,true,JSON.stringify(prepared.audit));
    const input={db:resumed,lease,checkpoint:prepared.checkpoint,consumersReady:true};
    await assert.rejects(activateSessionOwnershipCutover({...input,consumersReady:false}),/ALL_CONSUMERS/);
    await assert.rejects(activateSessionOwnershipCutover({...input,checkpoint:{fingerprint:'wrong'}}),/RECONCILIATION/);
    const activation=await activateSessionOwnershipCutover(input);
    assert.throws(()=>resumed.exec("DELETE FROM tasks WHERE id='task:old'"),/LEGACY_TASK_READ_ONLY/);
    const dest=join(root,'rollback.sqlite');
    await recoverSessionOwnershipCutover({db:resumed,lease,mode:'rollback',activation,destination:dest});
    const previous=new DatabaseSync(dest,{readOnly:true});
    try {
      assert.equal(previous.prepare("SELECT COUNT(*) n FROM tasks WHERE id='task:old'").get().n,1);
      assert.equal(previous.prepare("SELECT 1 FROM sqlite_schema WHERE name='session_work'").get(),undefined);
    } finally {previous.close();}
    return activation;
  } finally {resumed.close();}
}

test('stopped cutover, worker startup, exact ownership, data retention and forward recovery', async t=>{
  const fixture=await createFixture(t);
  const activation=await activate(t,fixture);
  const {root,dbPath}=fixture;
  const store=await fixture.open();
  let created;
  try {
    const sql=store.db.database;
    assert.equal(store.resolveHistoricalSessionOwner('task','task:old').logicalSessionId,'logical:old');
    const pending=store.getLogicalSessionByLegacySessionId(fixture.reservedProduct);
    assert.equal(pending.activeBinding,null);
    assert.equal(store.resolveHistoricalSessionOwner('task','task:pending').logicalSessionId,pending.logicalSessionId);
    assert.equal(store.runInTransaction(()=>reserveStartupSession(store,{task:store.getTask('task:pending'),
      projectId:'work:test',agentId:'agent:test',providerId:'test',title:'Pending'})),fixture.reservedProduct);
    const afterOpen=sample(t,store,'after-open',()=>store.getLogicalSession('logical:old'));
    const afterStream=sample(t,store,'after-stream',()=>store.listOwnedSessionEventsAfter('logical:old',0,10));
    const afterPage=sample(t,store,'after-history',()=>store.selectAll(
      'SELECT * FROM session_items WHERE logical_session_id=? ORDER BY created_at,id LIMIT ?',['logical:old',10]));
    for (const [before,after] of [[fixture.beforeOpen,afterOpen],[fixture.beforeStream,afterStream],[fixture.beforePage,afterPage]]) {
      assert.equal(after.reads,before.reads);
      assert.equal(after.writes,0);
    }
    assert.deepEqual(afterPage.result.map(({id,text,created_at})=>[id,text,created_at]),
      fixture.beforePage.result.map(({id,text,created_at})=>[id,text,created_at]));
    assert.equal(afterStream.result[0].payload_json,fixture.beforeStream.result[0].payload_json);
    const create=sample(t,store,'after-create',()=>store.createTask({title:'Fresh',projectId:'work:test',mainAgentId:'agent:test'},
      {originType:'direct_user',operationId:'create:test'}));
    assert.equal(create.writes,fixture.legacy.writes+1);
    created=create.result;
    const id=created.owner_logical_session_id;
    assert.match(id,/^logical:/);
    assert.equal(store.getDesktopSessionCreation('create:test').logicalSessionId,id);
    assert.equal(store.resolveHistoricalSessionOwner('task',created.id).status,'missing');
    assert.equal(sql.prepare('SELECT COUNT(*) n FROM main.tasks').get().n,2);
    const reserve=()=>store.runInTransaction(()=>reserveStartupSession(store,{task:created,projectId:'work:test',
      agentId:'agent:test',providerId:'test',title:'Fresh'}));
    const product=reserve();
    failReservedSession(store,product,'attempt failed');
    assert.equal(reserve(),product);
    assert.equal(store.getLogicalSessionByLegacySessionId(product).logicalSessionId,id);
    store.createLogicalSessionRoute({logicalSessionId:id,legacySessionId:product,providerThreadId:'thread:new',
      providerId:'test',boundCwd:root,projectId:'work:test',sessionKind:'worker'});
    // Same conditional resource claim used by both startup coordinators.
    store.db.run("UPDATE session_work SET current_session_id=?,lifecycle_state='in_progress' WHERE id=? AND current_session_id IS NULL",[product,created.id]);
    const management=sample(t,store,'management',()=>store.getSessionOwnership(id,{management:true}));
    assert.equal(management.reads,1);
    const dto=presentSessionManagement(management.result);
    assert.equal(dto.task.id,created.id);
    assert.equal(dto.task.taskId,null);
    assert.equal(dto.task.resourceKind,'session');
    assert.equal(dto.task.lifecycleState,'in_progress');
    assert.equal(dto.actions.delete.available,true);
    assert.doesNotMatch(JSON.stringify(dto),/thread:new|providerSessionId|permissionSnapshotJson/);
    assert.throws(()=>store.deleteTask(created.id),{code:'SESSION_SAFE_DELETION_REQUIRED',statusCode:409});
    await assert.rejects(withSessionParent(store,{parentLogicalSessionId:id,projectId:'work:other'}),{code:'SESSION_PARENT_SCOPE_MISMATCH'});
    assert.equal((await withSessionParent(store,{parentLogicalSessionId:id,projectId:'work:test'})).parentTaskId,created.id);
    assert.throws(()=>store.tombstoneOwnedSession(id,1),/CONFLICT_OR_BUSY/);
    store.appendSessionEvent({sessionId:product,eventId:'event:new',type:'test'});
    assert.equal(store.listOwnedSessionEventsAfter(id,0,10)[0].event_id,'event:new');
    assert.throws(()=>store.appendSessionEvent({sessionId:product,logicalSessionId:'logical:old',eventId:'event:spoof',type:'test'}),/SESSION_OWNER_REQUIRED/);
    const insert=sql.prepare(`INSERT INTO artifacts(artifact_id,project_id,title,visibility,scope,bound_session_id,created_by_actor_id,created_at,updated_at)
      VALUES(?,?,'File','session_private','session',?,'fixture','2026','2026')`);
    insert.run('keep','work:test',product);
    insert.run('sibling','work:test','session:old');
    insert.run('foreign','work:other',product);
    store.markTaskDeletion(created.id,'deleting');
    store.deleteLogicalSessionByLegacySessionId(product);
    assert.deepEqual(store.listTaskDeletionBlockingAssociations(created.id).artifacts.map(row=>row.artifactId),['keep']);
    assert.equal(store.getSessionOwnership(id,{deletion:true}).workResourceId,created.id);
    const privateChat=store.createOwnedSession({logicalSessionId:'logical:private',title:'Private',providerId:'test'});
    assert.equal(privateChat.workResourceId,null);
    await assert.rejects(withSessionParent(store,{parentLogicalSessionId:'logical:private',projectId:'work:test'}),
      {code:'SESSION_PARENT_SCOPE_MISMATCH'});
    const discussion={projectId:'work:test',title:'Discuss',providerId:'test',sessionKind:'projectChat'};
    store.createOwnedSession({...discussion,logicalSessionId:'logical:discussion'});
    assert.throws(()=>store.createOwnedSession({...discussion,logicalSessionId:'logical:duplicate'}),/UNIQUE/);
    assert.equal(store.getSessionOwnership('logical:duplicate'),null);
    assert.ok(store.readOwnedSessionHierarchyPage('work:test').tasks.every(task=>task.logicalSessionId!=='logical:discussion'));
    assert.equal(sql.prepare('PRAGMA foreign_key_check').all().length,0);
  } finally {await store.close();}
  const db=new DatabaseSync(dbPath);
  try {
    await assert.rejects(recoverSessionOwnershipCutover({db,lease,activation,mode:'rollback',
      destination:join(root,'unsafe.sqlite')}),/RECONCILIATION/);
    const restored=await recoverSessionOwnershipCutover({db,lease,mode:'forward',
      checkpointPath:join(root,'new.sqlite'),destination:join(root,'forward.sqlite')});
    const recovered=new DatabaseSync(restored.destination,{readOnly:true});
    try {
      assert.equal(recovered.prepare('SELECT deletion_status FROM session_work WHERE id=?').get(created.id).deletion_status,'deleting');
      assert.equal(recovered.prepare("SELECT COUNT(*) n FROM artifacts WHERE artifact_id='keep'").get().n,1);
    } finally {recovered.close();}
  } finally {db.close();}
});
