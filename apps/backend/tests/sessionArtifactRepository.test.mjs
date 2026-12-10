import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ArtifactRepository } from '../src/store/repositories/artifactRepository.mjs';

test('publication identity join rejects another owner, project drift and deletion without Task reads', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE artifacts(artifact_id TEXT,project_id TEXT,bound_session_id TEXT);
      CREATE TABLE logical_sessions(logical_session_id TEXT,legacy_session_id TEXT,project_id TEXT,deleted_at TEXT);
      INSERT INTO artifacts VALUES('a','p','old-session');
      INSERT INTO logical_sessions VALUES('logical:one','old-session','p',NULL),('logical:other','other-session','p',NULL);`);
    const reads=[];
    const repo=new ArtifactRepository({selectOne:(sql,args)=>{reads.push(sql);return db.prepare(sql).get(...args);}});
    assert.equal(repo.getArtifact('a','logical:one').artifactId,'a');
    assert.equal(reads.length,1);
    assert.equal(repo.getArtifact('a','logical:other'),null);
    db.exec("UPDATE logical_sessions SET project_id='other' WHERE logical_session_id='logical:one'");
    assert.equal(repo.getArtifact('a','logical:one'),null);
    db.exec("UPDATE logical_sessions SET project_id='p',deleted_at='now' WHERE logical_session_id='logical:one'");
    assert.equal(repo.getArtifact('a','logical:one'),null);
    assert.equal(reads.every(sql=>!sql.includes('tasks')),true);
  } finally { db.close(); }
});

test('canonical publish receipt survives without any Task row and replays its immutable content hash', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE artifact_session_publish_operations(actor_scope_id TEXT,project_id TEXT,logical_session_id TEXT,
      idempotency_key TEXT,request_fingerprint TEXT,artifact_id TEXT,reference_id TEXT,version INTEGER,
      operation_status TEXT,created_at TEXT,content_hash TEXT,PRIMARY KEY(actor_scope_id,idempotency_key));`);
    const repo=new ArtifactRepository({getDatabase:()=>({run:(sql,args)=>db.prepare(sql).run(...args)}),
      selectOne:(sql,args)=>db.prepare(sql).get(...args)});
    const input={actorScopeId:'local-user',projectId:'p',logicalSessionId:'logical:one',idempotencyKey:'key',
      requestFingerprint:'fingerprint',artifactId:'a',referenceId:'r',version:2,contentHash:'hash',createdAt:'now'};
    const receipt=repo.createArtifactWorkerPublishOperation(input);
    assert.equal(receipt.logical_session_id,'logical:one'); assert.equal(receipt.content_hash,'hash');
    assert.deepEqual(repo.getArtifactWorkerPublishOperation('local-user','key','logical:one'),receipt);
    assert.throws(()=>repo.createArtifactWorkerPublishOperation(input),/UNIQUE/);
  } finally { db.close(); }
});
