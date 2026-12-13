import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { migrateSessionOwnership, migrateSessionParentOwnership, migrateSessionTimelineOwnership, resolveLegacySession } from '../src/store/sessionOwnershipMigration.mjs';

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE logical_sessions(logical_session_id TEXT PRIMARY KEY,legacy_session_id TEXT UNIQUE,
    archived INTEGER DEFAULT 0,pinned INTEGER DEFAULT 0,updated_at TEXT,deleted_at TEXT);
    CREATE TABLE sessions(id TEXT PRIMARY KEY,task_id TEXT,project_id TEXT,title TEXT,session_kind TEXT,
      archived INTEGER DEFAULT 0,pinned INTEGER DEFAULT 0,updated_at TEXT);
    CREATE TABLE tasks(id TEXT PRIMARY KEY,project_id TEXT,lifecycle_state TEXT);
    CREATE TABLE session_items(id TEXT PRIMARY KEY,session_id TEXT,created_at TEXT,text TEXT);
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
    migrateSessionTimelineOwnership(db);
    assert.equal(db.prepare('SELECT logical_session_id FROM session_items').get().logical_session_id, 'l1');
    const event = db.prepare('SELECT * FROM session_events').get();
    assert.equal(event.id, 7);
    assert.equal(event.sequence, 42);
    assert.equal(event.logical_session_id, 'l2');
    assert.equal(event.payload_json, '{"replyTo":"m1","attachmentHash":"unchanged"}');
  } finally { db.close(); }
});

test('parent migration links only unique routes and resumes without guessing ambiguous parents', () => {
  const db = fixture();
  try {
    db.exec(`ALTER TABLE tasks ADD COLUMN parent_task_id TEXT;
      INSERT INTO tasks VALUES ('root','p','in_progress',NULL),
        ('child','p','in_progress','root'),('ambiguous','p','in_progress','t');
      INSERT INTO sessions(id,task_id,project_id,title,session_kind) VALUES
        ('sr','root','p','Root','worker'),('sc','child','p','Child','worker'),
        ('sa','ambiguous','p','Ambiguous','worker');
      INSERT INTO logical_sessions(logical_session_id,legacy_session_id) VALUES
        ('lr','sr'),('lc','sc'),('la','sa');`);
    migrateSessionOwnership(db);
    assert.deepEqual(migrateSessionParentOwnership(db), { applied: 1, ambiguous: 1 });
    const parent = db.prepare('SELECT parent_logical_session_id AS id FROM logical_sessions WHERE logical_session_id=?');
    assert.equal(parent.get('lc').id, 'lr');
    assert.equal(parent.get('la').id, null);
    assert.deepEqual(migrateSessionParentOwnership(db), { applied: 0, ambiguous: 0 });
    assert.equal(parent.get('lc').id, 'lr');
  } finally { db.close(); }
});

test('request and summary shadows neither become parents nor acquire the ordinary parent edge', () => {
  const db = fixture();
  try {
    db.exec(`ALTER TABLE tasks ADD COLUMN parent_task_id TEXT;
      INSERT INTO tasks VALUES ('child','p','in_progress','t');
      INSERT INTO sessions(id,task_id,project_id,title,session_kind) VALUES
        ('sc','child','p','Child','worker'),('ss','child','p','Summary','worker');
      INSERT INTO logical_sessions(logical_session_id,legacy_session_id) VALUES ('lc','sc'),('ls','ss');
      CREATE TABLE coordination_requests(shadow_session_id TEXT);
      CREATE TABLE coordination_shadow_sessions(shadow_session_id TEXT);
      INSERT INTO coordination_requests VALUES ('l2');
      INSERT INTO coordination_shadow_sessions VALUES ('ls');`);
    migrateSessionOwnership(db);
    assert.deepEqual(migrateSessionParentOwnership(db), { applied: 1, ambiguous: 0 });
    assert.deepEqual(db.prepare('SELECT logical_session_id, parent_logical_session_id FROM logical_sessions WHERE parent_logical_session_id IS NOT NULL').all()
      .map(row => [row.logical_session_id, row.parent_logical_session_id]), [['lc','l1']]);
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

test('timeline migration keys messages by Session and preserves conflicting historical claims', () => {
  const db = fixture();
  try {
    db.exec(`ALTER TABLE logical_sessions ADD COLUMN project_id TEXT;
      UPDATE logical_sessions SET project_id='other' WHERE logical_session_id='l2';
      ALTER TABLE session_items RENAME TO seed_items;
      CREATE TABLE session_items(id TEXT,session_id TEXT,created_at TEXT,text TEXT,PRIMARY KEY(session_id,id));
      INSERT INTO session_items SELECT * FROM seed_items;
      INSERT INTO session_items VALUES('m1','s2','2026-01-02','another');`);
    assert.deepEqual(migrateSessionOwnership(db), { applied: 1, ambiguous: 1 });
    assert.deepEqual(migrateSessionTimelineOwnership(db), { applied: 1, ambiguous: 2 });
    assert.deepEqual(db.prepare('SELECT session_id,logical_session_id,text FROM session_items ORDER BY session_id').all()
      .map(r => [r.session_id,r.logical_session_id,r.text]), [['s1','l1','original'],['s2',null,'another']]);
    assert.equal(db.prepare("SELECT project_id FROM logical_sessions WHERE logical_session_id='l2'").get().project_id, 'other');
    assert.deepEqual(migrateSessionTimelineOwnership(db), { applied: 0, ambiguous: 0 });
  } finally { db.close(); }
});
