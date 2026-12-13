import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { migrateSessionArtifactOwnership, planArtifactOwnership } from '../src/store/sessionArtifactOwnershipMigration.mjs';

test('artifact migration preserves content and exact references; ambiguous Task edges require adjudication', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE artifacts(artifact_id TEXT,project_id TEXT,bound_task_id TEXT,bound_session_id TEXT,
        source_session_id TEXT,scope TEXT,visibility TEXT,resource_version INTEGER);
      CREATE TABLE artifact_references(reference_id TEXT,project_id TEXT,task_id TEXT,session_id TEXT,
        artifact_id TEXT,pinned_version INTEGER,resource_version INTEGER,authorized_by_actor_id TEXT);
      CREATE TABLE artifact_versions(artifact_id TEXT,version INTEGER,storage_key TEXT,content_hash TEXT);
      INSERT INTO artifacts VALUES('a','p','t1',NULL,'s1','task','task_private',4),
        ('b','p','shared',NULL,NULL,'task','task_private',9);
      INSERT INTO artifact_references VALUES('ref:a','p','t1',NULL,'a',2,7,'s1'),('ref:b','p','shared',NULL,'b',1,1,'s2');
      INSERT INTO artifact_versions VALUES('a',2,'original/image.png','same-hash');`);
    const before = db.prepare('SELECT * FROM artifact_versions').all();
    const first={id:'s1',logical:'l1',project_id:'p'};
    const candidates=new Map([['t1',[first]],['shared',[first,{id:'s2',logical:'l2',project_id:'p'}]]]);
    const issues=[];
    const changes=planArtifactOwnership(db,candidates,issues);
    assert.equal(issues.length,2);
    assert.equal(db.prepare("SELECT bound_task_id FROM artifacts WHERE artifact_id='a'").get().bound_task_id,'t1');
    db.exec("UPDATE artifacts SET source_session_id='s1' WHERE artifact_id='b'");
    const conflicts=[];
    planArtifactOwnership(db,candidates,conflicts);
    assert.deepEqual(conflicts.map(i=>i.id),['ref:b']);
    db.exec("UPDATE artifact_references SET authorized_by_actor_id='s1' WHERE reference_id='ref:b'");
    const resolved=[];
    const complete=planArtifactOwnership(db,candidates,resolved);
    assert.deepEqual(resolved,[]);
    assert.equal(migrateSessionArtifactOwnership(db,complete),4);
    const a = db.prepare("SELECT * FROM artifacts WHERE artifact_id='a'").get();
    assert.equal(a.bound_task_id,null);assert.equal(a.bound_session_id,'l1');assert.equal(a.resource_version,4);
    const ref = db.prepare("SELECT * FROM artifact_references WHERE reference_id='ref:a'").get();
    assert.equal(ref.session_id,'l1');assert.equal(ref.pinned_version,2);assert.equal(ref.resource_version,7);
    assert.deepEqual(db.prepare('SELECT * FROM artifact_versions').all(),before);
    assert.equal(db.prepare("SELECT session_id FROM artifact_references WHERE reference_id='ref:b'").get().session_id,'l1');
  } finally { db.close(); }
});
