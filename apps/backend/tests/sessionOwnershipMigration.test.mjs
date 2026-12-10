import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { migrateSessionOwnership, migrateSessionTimelineOwnership, resolveLegacySession } from '../src/store/sessionOwnershipMigration.mjs';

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

test('database prevents cycles and moving a parent away from its children', () => {
  const db = fixture();
  try {
    migrateSessionOwnership(db);
    db.exec("UPDATE logical_sessions SET parent_logical_session_id='l1' WHERE logical_session_id='l2'");
    assert.throws(() => db.exec("UPDATE logical_sessions SET parent_logical_session_id='l2' WHERE logical_session_id='l1'"), /CYCLE/);
    assert.throws(() => db.exec("UPDATE logical_sessions SET project_id='other' WHERE logical_session_id='l1'"), /PROJECT_MISMATCH/);
  } finally { db.close(); }
});
