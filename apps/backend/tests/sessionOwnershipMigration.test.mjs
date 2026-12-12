import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { migrateSessionOwnership, migrateSessionTimelineOwnership, resolveLegacySession } from '../src/store/sessionOwnershipMigration.mjs';
import { sealLegacyTaskWrites } from '../src/store/sessionOwnershipCutover.mjs';
import { SessionOwnershipRepository } from '../src/store/repositories/sessionOwnershipRepository.mjs';

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE logical_sessions(logical_session_id TEXT PRIMARY KEY,legacy_session_id TEXT UNIQUE,
    archived INTEGER DEFAULT 0,pinned INTEGER DEFAULT 0,updated_at TEXT,deleted_at TEXT);
    CREATE TABLE sessions(id TEXT PRIMARY KEY,task_id TEXT,project_id TEXT,title TEXT,session_kind TEXT,
      archived INTEGER DEFAULT 0,pinned INTEGER DEFAULT 0,updated_at TEXT);
    CREATE TABLE tasks(id TEXT PRIMARY KEY,project_id TEXT,lifecycle_state TEXT);
    CREATE TABLE session_items(id TEXT,session_id TEXT,created_at TEXT,text TEXT,PRIMARY KEY(session_id,id));
    CREATE TABLE session_events(id INTEGER PRIMARY KEY,session_id TEXT,sequence INTEGER,payload_json TEXT);
    INSERT INTO tasks VALUES('t','p','in_progress');
    INSERT INTO sessions(id,task_id,project_id,title,session_kind) VALUES('s1','t','p','first','worker'),('s2','t','p','second','worker');
    INSERT INTO logical_sessions(logical_session_id,legacy_session_id) VALUES('l1','s1'),('l2','s2');
    INSERT INTO session_items VALUES('m1','s1','2026-01-01','original');
    INSERT INTO session_events VALUES(7,'s2',42,'{"replyTo":"m1","attachmentHash":"unchanged"}');`);
  return db;
}

test('multiple historical Task routes stay ambiguous; migration resumes without reapplying', () => {
  const db = fixture();
  try {
    assert.deepEqual(migrateSessionOwnership(db, { limit: 1 }), { applied: 1, ambiguous: 0 });
    assert.deepEqual(migrateSessionOwnership(db), { applied: 1, ambiguous: 0 });
    assert.deepEqual(migrateSessionOwnership(db), { applied: 0, ambiguous: 0 });
    assert.equal(resolveLegacySession(db, 'task', 't').status, 'ambiguous');
    const identity = db.prepare("SELECT resource_id,historical_task_id FROM logical_sessions WHERE logical_session_id='l1'").get();
    assert.equal(identity.resource_id,'t');
    assert.equal(identity.historical_task_id,'t');
    assert.equal(resolveLegacySession(db, 'session', 's1').logicalSessionId, 'l1');
    let resolutionReads=0;
    const repository=new SessionOwnershipRepository({selectAll:(sql,args)=>{
      resolutionReads++; return db.prepare(sql).all(...args);
    }});
    assert.equal(repository.resolveHistoricalSessionOwner('task','t').status,'ambiguous');
    const resolved=repository.resolveHistoricalSessionOwner('session','s1');
    assert.equal(resolved.status,'resolved');
    assert.equal(resolved.candidates[0].id,'t');
    assert.equal(resolved.candidates[0].taskId,'t');
    assert.equal(resolved.candidates[0].historicalSessionId,'s1');
    assert.equal(repository.resolveHistoricalSessionOwner('task','missing').status,'missing');
    assert.equal(resolutionReads,3);
    migrateSessionTimelineOwnership(db);
    assert.equal(db.prepare('SELECT logical_session_id FROM session_items').get().logical_session_id, 'l1');
    const event = db.prepare('SELECT * FROM session_events').get();
    assert.equal(event.id, 7);
    assert.equal(event.sequence, 42);
    assert.equal(event.logical_session_id, 'l2');
    assert.equal(event.payload_json, '{"replyTo":"m1","attachmentHash":"unchanged"}');
  } finally { db.close(); }
});

test('database prevents cycles and moving a parent away from its children', () => {
  const db = fixture();
  try {
    migrateSessionOwnership(db);
    db.exec("UPDATE logical_sessions SET parent_logical_session_id='l1' WHERE logical_session_id='l2'");
    assert.throws(() => db.exec("UPDATE logical_sessions SET parent_logical_session_id='l2' WHERE logical_session_id='l1'"), /CYCLE/);
    assert.throws(() => db.exec("UPDATE logical_sessions SET project_id='other' WHERE logical_session_id='l1'"), /PROJECT_MISMATCH/);
  } finally { db.close(); }
});

test('cutover seals message ownership on updates without blocking content edits', () => {
  const db = fixture();
  try {
    db.exec(`CREATE TABLE projects(id TEXT PRIMARY KEY); INSERT INTO projects VALUES('p');
      CREATE TABLE task_creation_origins(origin_type TEXT,operation_id TEXT);
      ALTER TABLE tasks ADD COLUMN parent_task_id TEXT;
      ALTER TABLE tasks ADD COLUMN deletion_status TEXT;
      ALTER TABLE tasks ADD COLUMN current_session_id TEXT;
      INSERT INTO tasks(id,project_id,lifecycle_state) VALUES('t2','p','in_progress');
      UPDATE sessions SET task_id='t2' WHERE id='s2'`);
    migrateSessionOwnership(db);
    migrateSessionTimelineOwnership(db);
    sealLegacyTaskWrites(db);
    for (const table of ['session_items', 'session_events']) {
      assert.throws(() => db.exec(`UPDATE ${table} SET logical_session_id=NULL`), /SESSION_OWNER_IMMUTABLE/);
      assert.throws(() => db.exec(`UPDATE ${table} SET logical_session_id='other'`), /SESSION_OWNER_IMMUTABLE/);
      assert.throws(() => db.exec(`UPDATE ${table} SET session_id='other'`), /SESSION_OWNER_IMMUTABLE/);
    }
    db.exec("UPDATE session_items SET text='edited'; UPDATE session_events SET payload_json='{}'");
    assert.equal(db.prepare('SELECT text FROM session_items').get().text, 'edited');
    assert.equal(db.prepare('SELECT logical_session_id FROM session_events').get().logical_session_id, 'l2');
    assert.throws(() => db.exec("DELETE FROM tasks"), /LEGACY_TASK_READ_ONLY/);
  } finally { db.close(); }
});

test('item keys include source Session, preserve conflicts and resume with one-row batches', () => {
  const db=fixture();
  try {
    db.exec(`INSERT INTO session_items VALUES('m1','s2','2026-01-02','other');
      ALTER TABLE session_items ADD COLUMN logical_session_id TEXT;
      INSERT INTO session_items VALUES('m2','s2','2026-01-03','conflict','l1')`);
    migrateSessionOwnership(db);
    const batches=Array.from({length:4},()=>migrateSessionTimelineOwnership(db,{limit:1}));
    assert.equal(batches.reduce((n,x)=>n+x.ambiguous,0),1);
    assert.deepEqual(batches.at(-1),{applied:0,ambiguous:0});
    assert.deepEqual(db.prepare('SELECT logical_session_id FROM session_items ORDER BY session_id,id').all()
      .map(row=>row.logical_session_id),['l1','l2','l1']);
    const ledger=db.prepare("SELECT * FROM session_ownership_migration WHERE source_table='session_items'").all();
    assert.equal(ledger.length,3);
    assert.equal(ledger.find(row=>row.state==='ambiguous').rule,'message-owner-conflict');
    for (const [table,order] of [['session_items','created_at,id'],['session_events','sequence']]) {
      const plan=db.prepare(`EXPLAIN QUERY PLAN SELECT * FROM ${table} WHERE logical_session_id=? ORDER BY ${order} LIMIT 20`).all('l1');
      assert.ok(plan.some(row=>row.detail.includes('idx_'+table+'_logical_page')));
      assert.ok(!plan.some(row=>row.detail.includes('TEMP B-TREE')));
    }
  } finally {db.close();}
});
