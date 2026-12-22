import test from 'node:test';
import assert from 'node:assert/strict';
import { NativeDatabase } from '../src/store/nativeDatabase.mjs';
import { readExtractionCandidates, readMailboxDispatchPage, mailboxCandidatePageSql } from '../src/store/dispatchReadQueries.mjs';

test('queue discovery skips history using the live index and advances past ineligible candidates', () => {
  const db = new NativeDatabase(':memory:');
  try {
    db.run(`CREATE TABLE session_mailbox_messages(sequence INTEGER PRIMARY KEY,operation_id TEXT,recipient_session_id TEXT,
      disposition TEXT,manual_requested INTEGER,intent TEXT);
      CREATE TABLE agent_operations(operation_id TEXT PRIMARY KEY,status TEXT);
      CREATE INDEX idx_session_mailbox_dispatch_candidates ON session_mailbox_messages(sequence,operation_id,recipient_session_id)
        WHERE disposition='pending' AND operation_id IS NOT NULL
        AND (manual_requested=1 OR intent IN ('action_required','response_required','notification'));
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<10000)
        INSERT INTO session_mailbox_messages SELECT i,'old:'||i,'session:a','adopted',0,'notification' FROM n;
      INSERT INTO agent_operations VALUES('blocked','completed'),('ready','queued');
      INSERT INTO session_mailbox_messages VALUES(10001,'blocked','session:a','pending',0,'notification'),
        (10002,'ready','session:b','pending',0,'notification');`);
    const plan = db.all('EXPLAIN QUERY PLAN '+mailboxCandidatePageSql, [0,1]);
    assert.ok(plan.some(r => r.detail.includes('idx_session_mailbox_dispatch_candidates')));
    const first = readMailboxDispatchPage(db,{limit:1});
    assert.equal(first.rows.length,0);
    assert.equal(first.nextCursor,10001);
    const second = readMailboxDispatchPage(db,{after:first.nextCursor,limit:1});
    assert.equal(second.rows[0].operation_id,'ready');
    assert.equal(readMailboxDispatchPage(db,{after:second.nextCursor,limit:1}).nextCursor,0);
  } finally { db.close(); }
});

test("extraction candidates require the exact worker projection and skip detached or shadow sources", () => {
  const db = new NativeDatabase(":memory:");
  try {
    db.run(`CREATE TABLE sessions(id TEXT PRIMARY KEY,project_id TEXT,session_kind TEXT,agent_id TEXT,deleted_at TEXT);
      CREATE TABLE logical_sessions(logical_session_id TEXT PRIMARY KEY,legacy_session_id TEXT,project_id TEXT,
        session_kind TEXT,role_id TEXT,deleted_at TEXT,deletion_status TEXT);
      CREATE TABLE coordination_shadow_sessions(shadow_session_id TEXT);
      CREATE TABLE coordination_requests(shadow_session_id TEXT);
      CREATE TABLE memories(id TEXT PRIMARY KEY,owner_type TEXT,owner_id TEXT,worker_session_id TEXT,
        content TEXT,keywords_json TEXT,updated_at TEXT,kind TEXT,source_type TEXT);
      CREATE TABLE memory_message_sources(memory_id TEXT,session_id TEXT,item_id TEXT);
      INSERT INTO sessions VALUES('projection','p','worker','role',NULL);
      INSERT INTO logical_sessions VALUES('session:main','projection','p','worker','role',NULL,NULL),
        ('session:reserved',NULL,'p','worker','role',NULL,NULL);
      INSERT INTO memories VALUES
        ('private','workerSession','session:main','session:main','fact','[]','1','fact','user'),
        ('invalid','workerSession','session:main','session:reserved','fact','[]','1','fact','user'),
        ('reserved','workerSession','session:reserved','session:reserved','fact','[]','1','fact','user'),
        ('shared','project','p',NULL,'fact','[]','1','fact','user');`);
    const ids = (changes = {}) => readExtractionCandidates(db, { projectId: "p", sessionId: "projection",
      workerSessionId: "session:main", itemIds: [], terms: [], ...changes }).map(row => row.id);
    assert.deepEqual(ids(), ["private", "shared"]);
    assert.deepEqual(ids({ sessionId: "session:main" }), ["shared"]);
    assert.deepEqual(ids({ workerSessionId: "session:reserved" }), ["shared"]);
    db.run("INSERT INTO coordination_requests VALUES('session:main')");
    assert.deepEqual(ids(), ["shared"]);
    db.run("DELETE FROM coordination_requests; UPDATE logical_sessions SET legacy_session_id=NULL");
    assert.deepEqual(ids(), ["shared"]);
  } finally { db.close(); }
});
