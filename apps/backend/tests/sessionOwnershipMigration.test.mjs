import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { inspectSessionReferenceColumns } from '../src/store/sessionOwnershipCutover.mjs';

test('reference inventory runs read-only and finds foreign keys and unguarded aliases', () => {
  const db = fixture();
  try {
    db.exec(`CREATE TABLE links(owner TEXT REFERENCES tasks(id), historical_task_id TEXT,
      parent_logical_session_id TEXT, resource_id TEXT, label TEXT);
      PRAGMA query_only=ON;`);
    const columns = inspectSessionReferenceColumns(db).filter(row => row.tableName === 'links');
    assert.deepEqual(columns.map(row => row.columnName),
      ['owner', 'historical_task_id', 'parent_logical_session_id', 'resource_id']);
    assert.equal(columns[0].referencedTable, 'tasks');
    assert.equal(columns[0].referencedColumn, 'id');
  } finally { db.close(); }
});
import { migrateSessionOwnership } from '../src/store/sessionOwnershipMigration.mjs';

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE logical_sessions(logical_session_id TEXT PRIMARY KEY,legacy_session_id TEXT UNIQUE,
    archived INTEGER DEFAULT 0,pinned INTEGER DEFAULT 0,created_at TEXT,updated_at TEXT,deleted_at TEXT);
    CREATE TABLE sessions(id TEXT PRIMARY KEY,task_id TEXT,project_id TEXT,title TEXT,session_kind TEXT,deleted_at TEXT,created_at TEXT,
      archived INTEGER DEFAULT 0,pinned INTEGER DEFAULT 0,updated_at TEXT);
    CREATE TABLE tasks(id TEXT PRIMARY KEY,project_id TEXT,lifecycle_state TEXT);
    CREATE TABLE session_items(id TEXT PRIMARY KEY,session_id TEXT,created_at TEXT,text TEXT);
    CREATE TABLE session_events(id INTEGER PRIMARY KEY,session_id TEXT,sequence INTEGER,payload_json TEXT);
    INSERT INTO tasks VALUES('t','p','in_progress');
    INSERT INTO sessions(id,task_id,project_id,title,session_kind) VALUES('s1','t','p','first','worker'),('s2','t','p','second','worker');
    INSERT INTO logical_sessions(logical_session_id,legacy_session_id) VALUES('l1','s1'),('l2','s2');
    INSERT INTO session_items VALUES('m1','s1','2026-01-01','original');
    INSERT INTO session_events VALUES(7,'s2',42,'{"replyTo":"m1","attachmentHash":"unchanged"}');`);
  db.exec(`CREATE TABLE event_changes(id INTEGER);
    CREATE TRIGGER log_event AFTER UPDATE ON session_events BEGIN INSERT INTO event_changes VALUES(new.id); END;
    CREATE TABLE session_collaboration_channels(session_a_id TEXT,session_b_id TEXT);
    INSERT INTO session_collaboration_channels VALUES('s1','s2');
    CREATE TABLE provider_thread_bindings(provider_session_id TEXT,logical_session_id TEXT);
    INSERT INTO provider_thread_bindings VALUES('s1','l1');`);
  return db;
}

test('one transaction rekeys distinct sessions of a shared task without replaying triggers', () => {
  const db = fixture();
  try {
    assert.equal(migrateSessionOwnership(db).status,'migrated');
    assert.equal(migrateSessionOwnership(db).status,'already_migrated');
    assert.deepEqual(db.prepare('SELECT id FROM sessions ORDER BY id').all().map(s=>s.id),['l1','l2']);
    assert.equal(db.prepare('SELECT session_id FROM session_items').get().session_id,'l1');
    const event = db.prepare('SELECT * FROM session_events').get();
    assert.equal(event.session_id,'l2');
    assert.equal(event.logical_session_id,'l2');
    assert.equal(event.payload_json,'{"replyTo":"m1","attachmentHash":"unchanged"}');
    assert.equal(db.prepare('SELECT provider_session_id FROM provider_thread_bindings').get().provider_session_id,'s1');
    assert.equal(db.prepare('SELECT session_b_id FROM session_collaboration_channels').get().session_b_id,'l2');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM event_changes').get().n,0);
    db.exec('UPDATE session_events SET sequence=43');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM event_changes').get().n,1);
    assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE sql LIKE '%legacy_session_id%' OR name IN ('legacy_session_resolution','session_ownership_migration')").get(),undefined);
    db.exec("UPDATE logical_sessions SET parent_logical_session_id='l1' WHERE logical_session_id='l2'");
    assert.throws(() => db.exec("UPDATE logical_sessions SET parent_logical_session_id='l2' WHERE logical_session_id='l1'"), /CYCLE/);
    assert.throws(() => db.exec("UPDATE logical_sessions SET project_id='other' WHERE logical_session_id='l1'"), /PROJECT_MISMATCH/);
  } finally { db.close(); }
});

test('an ambiguous parent blocks the whole conversion until a creator is known', () => {
  const db = fixture();
  try {
    db.exec(`ALTER TABLE tasks ADD COLUMN parent_task_id TEXT;
      ALTER TABLE tasks ADD COLUMN created_by_session_id TEXT;
      INSERT INTO tasks VALUES('child','p','todo','t',NULL);
      INSERT INTO sessions(id,task_id,project_id,title,session_kind) VALUES('s3','child','p','child','worker');
      INSERT INTO logical_sessions(logical_session_id,legacy_session_id) VALUES('l3','s3');`);
    const result = migrateSessionOwnership(db);
    assert.equal(result.status,'blocked');
    assert.equal(result.issues[0].code,'PARENT_UNRESOLVED');
    assert.equal(db.prepare('SELECT session_id FROM session_items').get().session_id,'s1');
    db.exec("UPDATE tasks SET created_by_session_id='s2' WHERE id='child'");
    assert.equal(migrateSessionOwnership(db).status,'migrated');
    assert.equal(db.prepare("SELECT parent_logical_session_id AS parent FROM logical_sessions WHERE logical_session_id='l3'").get().parent,'l2');
  } finally { db.close(); }
});

test('conflicting timeline rolls back schema, guards and all preceding changes', () => {
  const db=fixture();
  try {
    db.exec("PRAGMA foreign_keys=ON; ALTER TABLE session_events ADD COLUMN logical_session_id TEXT DEFAULT 'l1'");
    assert.throws(()=>migrateSessionOwnership(db),/TIMELINE_OWNER_CONFLICT/);
    assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys,1);
    assert.equal(db.prepare('SELECT session_id FROM session_items').get().session_id,'s1');
    assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='log_event'").get());
    assert.equal(db.prepare('SELECT count(*) n FROM sqlite_temp_schema').get().n,0);
  } finally {db.close();}
});

test('isolated cutover backs up before activation and leaves its source intact', async t => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { activateSessionOwnershipCutover } = await import('../../../scripts/maintenance/sessionOwnershipMaintenance.mjs');
  const root=mkdtempSync(join(tmpdir(),'ownership-cutover-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const source=fixture();
  const copy=join(root,'isolated.sqlite'), backupPath=join(root,'backup.sqlite');
  try {
    source.exec(`ALTER TABLE logical_sessions ADD COLUMN historical_task_id TEXT;
      ALTER TABLE logical_sessions ADD COLUMN historical_parent_task_id TEXT;
      ALTER TABLE logical_sessions ADD COLUMN resource_id TEXT;
      CREATE TABLE project_session_startup_operations(id TEXT PRIMARY KEY,logical_session_id TEXT,legacy_session_id TEXT,
        worktree_id TEXT,FOREIGN KEY (legacy_session_id) REFERENCES sessions(id) ON DELETE RESTRICT);
      INSERT INTO project_session_startup_operations VALUES('op','l1','s1','wt');
      CREATE TABLE task_deletion_operations(operation_id TEXT PRIMARY KEY,state TEXT,input_json TEXT);
      INSERT INTO task_deletion_operations VALUES('d','failed','{"target":{"sessionIds":["s2","s1"]}}');
      UPDATE sessions SET deleted_at='2026-01-01' WHERE id='s2';
      DELETE FROM logical_sessions WHERE logical_session_id='l2'`);
    source.prepare('VACUUM INTO ?').run(copy);
  } finally {source.close();}
  const db=new DatabaseSync(copy);
  try {
    const result=await activateSessionOwnershipCutover({db,backupPath,consumersReady:true,lease:{assertQuiescent(){}}});
    assert.equal(result.activated,true);
    assert.equal(db.prepare("SELECT worktree_id FROM project_session_startup_operations").get().worktree_id,'wt');
    const deleted = db.prepare('SELECT id FROM sessions WHERE deleted_at IS NOT NULL').get();
    assert.match(deleted.id,/^logical:/);
    assert.deepEqual(JSON.parse(db.prepare('SELECT input_json FROM task_deletion_operations').get().input_json).target.sessionIds,['l1',deleted.id].sort());
    const backup=new DatabaseSync(backupPath,{readOnly:true});
    try {assert.equal(backup.prepare('SELECT session_id FROM session_events').get().session_id,'s2');}
    finally {backup.close();}
  } finally {db.close();}
});
