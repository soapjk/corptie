import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { SessionOwnershipRepository } from '../src/store/repositories/sessionOwnershipRepository.mjs';
import { sessionOwnershipDTO } from '../src/application/sessionOwnershipDTO.mjs';
import { presentSessionManagement, clientSessionOwnershipCommand } from '../src/application/clientSessionOwnershipCommands.mjs';

test('product resource identity and required inventory fields remain separate from routing', () => {
  const owner = {id:'task:original',taskId:'task:original',resourceKind:'task',logicalSessionId:'logical:route',
    parentTaskId:'task:parent',parentLogicalSessionId:'logical:parent',projectId:'p',title:'Original',
    updatedAt:'2026-12-10T00:00:00Z',executionStatus:'idle',priority:'medium',lifecycleState:'todo',
    permissionSnapshotJson:'secret',providerSessionId:'native-secret'};
  for (const dto of [sessionOwnershipDTO(owner),presentSessionManagement(owner).task]) {
    assert.equal(dto.id,'task:original');assert.equal(dto.logicalSessionId,'logical:route');
    assert.equal(dto.parentTaskId,'task:parent');assert.equal(dto.updatedAt,owner.updatedAt);
    assert.equal(dto.executionStatus,'idle');assert.equal('permissionSnapshotJson' in dto,false);
    assert.equal('providerSessionId' in dto,false);
  }
  const fresh=sessionOwnershipDTO({...owner,id:'session:resource',taskId:null,resourceKind:'session'});
  assert.equal(fresh.id,'session:resource');assert.equal(fresh.taskId,null);assert.equal(fresh.resourceKind,'session');
});

test('deletion without a resource lifecycle flow never falls through to a tombstone', async () => {
  const api={store:{getSessionOwnership:()=>({id:'session:r',logicalSessionId:'logical:r',taskId:null}),
    tombstoneOwnedSession:()=>{throw new Error('must not tombstone');}}};
  await assert.rejects(clientSessionOwnershipCommand(api,{},'logical:r','delete',{
    requestId:'request_123',mode:'force',deleteWorktree:true,stopRunning:true,acknowledgeDataLoss:true
  },()=>({})),{code:'SESSION_DELETION_FLOW_REQUIRED'});
});

test('titleSessionId preserves same-resource title targeting and rolls back cross-project targets', () => {
  const db=new DatabaseSync(':memory:'); let changed=0;
  try {
    db.exec(`CREATE TABLE sessions(id TEXT,task_id TEXT,project_id TEXT);
      CREATE TABLE logical_sessions(logical_session_id TEXT PRIMARY KEY,legacy_session_id TEXT,project_id TEXT,
        title TEXT,updated_at TEXT,ownership_revision INTEGER DEFAULT 1,routing_version INTEGER DEFAULT 1,
        lifecycle_state TEXT DEFAULT 'todo',deleted_at TEXT);
      INSERT INTO sessions VALUES('s1','t','p'),('s2','t','p'),('foreign','t','other');
      INSERT INTO logical_sessions(logical_session_id,legacy_session_id,project_id,title) VALUES
        ('logical:one','s1','p','one'),('logical:two','s2','p','two'),('logical:foreign','foreign','other','foreign');`);
    const repo=new SessionOwnershipRepository({getDatabase:()=>({run:(sql,args)=>{changed=Number(db.prepare(sql).run(...args).changes);},getRowsModified:()=>changed}),
      runInTransaction:fn=>{db.exec('BEGIN');try {fn();db.exec('COMMIT');}catch(error){db.exec('ROLLBACK');throw error;}},scheduleSave:()=>{}});
    repo.getSessionOwnership=id=>db.prepare('SELECT * FROM logical_sessions WHERE logical_session_id=?').get(id);
    repo.patchOwnedSessionMetadata('logical:one',{title:'changed',titleSessionId:'s2'},1);
    assert.equal(repo.getSessionOwnership('logical:two').title,'changed');
    assert.equal(repo.getSessionOwnership('logical:one').title,'one');
    const revision=repo.getSessionOwnership('logical:one').ownership_revision;
    assert.throws(()=>repo.patchOwnedSessionMetadata('logical:one',{title:'wrong',titleSessionId:'foreign'},1),{code:'TASK_SESSION_REQUIRED'});
    assert.equal(repo.getSessionOwnership('logical:one').ownership_revision,revision);
    assert.equal(repo.getSessionOwnership('logical:foreign').title,'foreign');
  } finally {db.close();}
});

test('worker with no historical Task uses the original safe deletion receipt after erasure',async()=>{
  const identity={deviceId:'device:one'}, receipts=new Map(),calls=[];
  const input={requestId:'delete_1234',idempotencyKey:'safe-original',mode:'safe',deleteWorktree:false,
    artifactDisposition:'retain',stopRunning:true,cancelStartup:true,deleteAssociatedTasks:false,
    cancelIntegration:false,acknowledgeDataLoss:false};
  const api={store:{
    getSessionOwnership:()=>({logicalSessionId:'logical:owner',workResourceId:'task:key',id:'task:key',
      sessionKind:'worker',projectId:'work:p',deletedAt:calls.length?'retired':null,taskId:null}),
    getTask:()=>calls.length?null:{id:'task:key',project_id:'work:p',owner_logical_session_id:'logical:owner'}
  },inFlight:new Set(),entityCommands:{deleteTask(id,fields,actor){
    calls.push({id,fields,actor});return {operation:{operationId:'delete:original',state:'queued',diagnostics:'secret'}};
  }},messageStore:{claimClientCommandReceipt({principal,requestId,fingerprint}){
    const key=principal+requestId,prior=receipts.get(key);
    if (prior && prior.fingerprint!==fingerprint) throw Object.assign(new Error('conflict'),{code:'IDEMPOTENCY_CONFLICT'});
    if (!prior) receipts.set(key,{fingerprint});
    return {inserted:!prior};
  }},update(principal,requestId,status,error,entityResult){Object.assign(receipts.get(principal+requestId),{status,entityResult});},
    receipt(principal,requestId){return receipts.get(principal.deviceId+requestId);}};
  const send=(fields,auth=()=>identity)=>clientSessionOwnershipCommand(api,identity,'logical:owner','delete',fields,auth);
  const first=await send(input);
  assert.equal(first.entityResult.operationId,'delete:original');
  assert.doesNotMatch(JSON.stringify(first),/secret/);
  assert.deepEqual(await send(input),first);
  assert.equal(calls.length,1);
  const {requestId,...fields}=input;
  assert.deepEqual(calls[0],{id:'task:key',fields,actor:{type:'user',id:'user:paired-device:device:one'}});
  await assert.rejects(send({...input,deleteWorktree:true}),{code:'IDEMPOTENCY_CONFLICT'});
  await assert.rejects(send(input,()=>({deviceId:'another'})),{code:'INVALID_CREDENTIAL'});
  assert.equal(calls.length,1);
});
