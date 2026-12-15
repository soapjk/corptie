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

test('hierarchy derives the parent resource from the logical edge even with stale historical metadata', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, task_id TEXT, status TEXT, project_id TEXT,
        title TEXT, session_kind TEXT DEFAULT 'worker', archived INTEGER DEFAULT 0, deleted_at TEXT, agent_id TEXT, updated_at TEXT);
      CREATE TABLE tasks(id TEXT PRIMARY KEY, project_id TEXT DEFAULT 'p', current_session_id TEXT, parent_task_id TEXT,
        creation_state TEXT DEFAULT 'ready', lifecycle_state TEXT DEFAULT 'in_progress', priority TEXT, archived INTEGER DEFAULT 0,
        revision INTEGER,resource_version INTEGER, processing_source TEXT, deletion_status TEXT,auto_title_enabled INTEGER,coordination_enabled INTEGER);
      INSERT INTO tasks(id,current_session_id,parent_task_id) VALUES ('task:real','s1',NULL),('task:child','s2','task:real');
      CREATE TABLE logical_sessions(logical_session_id TEXT PRIMARY KEY, legacy_session_id TEXT,
        project_id TEXT DEFAULT 'p', title TEXT, resource_id TEXT, historical_task_id TEXT,
        historical_parent_task_id TEXT DEFAULT 'task:stale', parent_logical_session_id TEXT,
        lifecycle_state TEXT DEFAULT 'in_progress', archived INTEGER DEFAULT 0, deleted_at TEXT,
        session_kind TEXT DEFAULT 'worker',routing_version INTEGER DEFAULT 1,created_at TEXT,role_id TEXT,priority TEXT,
        auto_title_enabled INTEGER, coordination_enabled INTEGER, updated_at TEXT, ownership_revision INTEGER);
      INSERT INTO sessions(id,task_id,status,project_id) VALUES ('s1','task:real','idle','p'),('s2','task:child','running','p');
      INSERT INTO logical_sessions(logical_session_id,legacy_session_id,parent_logical_session_id)
        VALUES ('logical:parent','s1',NULL),('logical:child','s2','logical:parent');`);
    const repo = new SessionOwnershipRepository({selectAll: (sql, args) => db.prepare(sql).all(...args)});
    const page = repo.readOwnedSessionHierarchyPage('p', [['parentLogicalSessionId', 'logical:parent']]);
    assert.deepEqual(page.tasks.map(row => row.id), ['task:child']);
    assert.equal(page.tasks[0].parentTaskId, 'task:real');
    assert.equal(page.ancestors[0].parentTaskId, null);
    assert.deepEqual(repo.readOwnedSessionHierarchyPage('p').tasks.map(row => row.id), ['task:real']);

    db.exec(`UPDATE logical_sessions SET project_id=NULL,session_kind=NULL,lifecycle_state=NULL
      WHERE logical_session_id='logical:parent'`);
    const children = () => repo.readOwnedSessionHierarchyPage('p', [['parentLogicalSessionId','logical:parent']]);
    const resolved = children();
    assert.equal(resolved.ancestors[0].projectId, 'p');
    assert.equal(resolved.ancestors[0].lifecycleState, 'in_progress');
    assert.equal(resolved.ancestors[0].sessionKind, 'worker');
    assert.equal(resolved.tasks[0].id, 'task:child');
    assert.throws(() => repo.readOwnedSessionHierarchyPage('other', [['parentLogicalSessionId','logical:parent']]),
      {code:'SESSION_PARENT_UNAVAILABLE',statusCode:404});
    for (const change of ["sessions SET session_kind='shadow' WHERE id='s1'",
      "tasks SET current_session_id='retired' WHERE id='task:real'",
      "tasks SET parent_task_id='missing' WHERE id='task:real'",
      "logical_sessions SET project_id='other' WHERE logical_session_id='logical:parent'",
      "logical_sessions SET deleted_at='now' WHERE logical_session_id='logical:parent'"]) {
      db.exec('SAVEPOINT invalid');
      db.exec('UPDATE ' + change);
      assert.throws(children, {code:'SESSION_PARENT_UNAVAILABLE',statusCode:404});
      db.exec('ROLLBACK TO invalid; RELEASE invalid');
    }
  } finally { db.close(); }
});
