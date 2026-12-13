import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { migrateSessionArtifactOwnership } from '../src/store/sessionArtifactOwnershipMigration.mjs';

test('artifact migration preserves content and exact references; ambiguous Task edges require adjudication', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE logical_sessions(logical_session_id TEXT,legacy_session_id TEXT,project_id TEXT);
      CREATE TABLE legacy_session_resolution(source_kind TEXT,source_id TEXT,logical_session_id TEXT);
      CREATE TABLE session_ownership_migration(source_table TEXT,source_id TEXT,target_logical_session_id TEXT,
        rule TEXT,evidence_json TEXT,state TEXT,updated_at TEXT,PRIMARY KEY(source_table,source_id));
      CREATE TABLE artifacts(artifact_id TEXT,project_id TEXT,bound_task_id TEXT,bound_session_id TEXT,
        source_session_id TEXT,scope TEXT,visibility TEXT,resource_version INTEGER);
      CREATE TABLE artifact_references(reference_id TEXT,project_id TEXT,task_id TEXT,session_id TEXT,
        artifact_id TEXT,pinned_version INTEGER,resource_version INTEGER);
      CREATE TABLE artifact_versions(artifact_id TEXT,version INTEGER,storage_key TEXT,content_hash TEXT);
      INSERT INTO logical_sessions VALUES('l1','s1','p'),('l2','s2','p');
      INSERT INTO legacy_session_resolution VALUES('task','t1','l1'),('task','shared','l1'),('task','shared','l2');
      INSERT INTO artifacts VALUES('a','p','t1',NULL,'s1','task','task_private',4),
        ('b','p','shared',NULL,NULL,'task','task_private',9);
      INSERT INTO artifact_references VALUES('ref:a','p','t1',NULL,'a',2,7),('ref:b','p','shared',NULL,'b',1,1),
        ('ref:conflict','p','t1','s2','a',2,7);
      INSERT INTO artifact_versions VALUES('a',2,'original/image.png','same-hash');`);
    const before = db.prepare('SELECT * FROM artifact_versions').all();
    assert.deepEqual(migrateSessionArtifactOwnership(db),{applied:2,ambiguous:3});
    const conflict = db.prepare("SELECT * FROM artifact_references WHERE reference_id='ref:conflict'").get();
    assert.equal(conflict.task_id,'t1');
    assert.equal(conflict.session_id,'s2');
    const a = db.prepare("SELECT * FROM artifacts WHERE artifact_id='a'").get();
    assert.equal(a.bound_task_id,null);assert.equal(a.bound_session_id,'s1');assert.equal(a.resource_version,4);
    const ref = db.prepare("SELECT * FROM artifact_references WHERE reference_id='ref:a'").get();
    assert.equal(ref.session_id,'s1');assert.equal(ref.pinned_version,2);assert.equal(ref.resource_version,7);
    assert.deepEqual(db.prepare('SELECT * FROM artifact_versions').all(),before);
    assert.equal(db.prepare("SELECT bound_task_id FROM artifacts WHERE artifact_id='b'").get().bound_task_id,'shared');
    assert.equal(db.prepare("SELECT state FROM session_ownership_migration WHERE source_id='ref:b'").get().state,'ambiguous');
    assert.deepEqual(migrateSessionArtifactOwnership(db),{applied:0,ambiguous:0});
  } finally { db.close(); }
});
