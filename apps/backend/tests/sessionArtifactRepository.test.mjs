import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { ArtifactRepository } from '../src/store/repositories/artifactRepository.mjs';
import { ArtifactReferenceAuthorizer } from '../src/application/artifactAuthorization.mjs';
import { artifactSchemaSql } from '../src/store/migrations/artifactSchemaSql.mjs';

test('fixed reference authorization uses indexed point reads and enforces audience without widening project access', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('PRAGMA foreign_keys=OFF; CREATE TABLE projects(id TEXT PRIMARY KEY); CREATE TABLE tasks(id TEXT PRIMARY KEY)');
  db.exec(artifactSchemaSql.split('CREATE TABLE IF NOT EXISTS task_file_references')[0]);
  db.exec("INSERT INTO artifacts(artifact_id,project_id,title,scope,visibility,bound_session_id,current_version,created_by_actor_id,created_at,updated_at) " +
    "VALUES ('private','p','png','session','session_private','owner',2,'actor','now','now')," +
    "('shared','p','png','project','project_private',NULL,2,'actor','now','now')");
  db.exec("INSERT INTO artifact_versions(artifact_id,version,byte_length,mime_type,created_by_actor_id,created_at) " +
    "VALUES ('private',1,68,'image/png','actor','now'),('shared',1,68,'image/png','actor','now')");
  db.exec("INSERT INTO artifact_references(reference_id,artifact_id,project_id,session_id,relation,version_policy,pinned_version,authorized_by_actor_id,authorized_at) " +
    "VALUES ('private-ref','private','p','owner','handoff','fixed',1,'actor','now')," +
    "('shared-ref','shared','p',NULL,'research_evidence','fixed',1,'system:work-scope-read','now')");
  const reads = [];
  const repo = new ArtifactRepository({ selectOne(sql, args) {
    reads.push({ sql, args });
    return db.prepare(sql).get(...args);
  } });
  const authorizer = new ArtifactReferenceAuthorizer({ store: repo });
  const owner = { kind: 'worker', projectId: 'p', logicalSessionId: 'logical:owner', productSessionId: 'owner' };
  const peer = { ...owner, logicalSessionId: 'logical:peer', productSessionId: 'peer' };
  const privatePin = { artifactId: 'private', referenceId: 'private-ref', version: 1 };
  const sharedPin = { artifactId: 'shared', referenceId: 'shared-ref', version: 1 };
  const changes = () => db.prepare('SELECT total_changes() AS n').get().n;
  const before = changes();
  assert.equal(authorizer.authorize(owner, privatePin).version.version, 1);
  assert.equal(reads.length, 1);
  const [{ sql, args }] = reads;
  const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args).map(row => row.detail);
  t.diagnostic(JSON.stringify({ reads: reads.length, changedRows: changes() - before, plan }));
  assert.equal(plan.filter(step => /\bSEARCH\b.*\bINDEX\b/i.test(step)).length, 3);
  assert.ok(!plan.some(step => /\bSCAN\b/i.test(step)));
  assert.equal(authorizer.authorize(peer, sharedPin).reference.referenceId, 'shared-ref');
  assert.throws(() => authorizer.authorize({ ...peer, projectId: 'elsewhere' }, sharedPin),
    { code: 'ARTIFACT_NOT_FOUND_OR_FORBIDDEN' });
  assert.throws(() => authorizer.authorize(owner, { ...privatePin, referenceId: 'shared-ref' }));
  assert.equal(changes(), before);
  assert.throws(() => authorizer.authorize(peer, privatePin), { code: 'ARTIFACT_NOT_FOUND_OR_FORBIDDEN' });
  assert.throws(() => authorizer.authorize({ ...peer, projectId: 'elsewhere' }, privatePin),
    { code: 'ARTIFACT_NOT_FOUND_OR_FORBIDDEN' });
  assert.equal(changes(), before);
});

test('publication identity join rejects another owner, project drift and deletion without Task reads', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE artifacts(artifact_id TEXT,project_id TEXT,bound_session_id TEXT);
      CREATE TABLE logical_sessions(logical_session_id TEXT,legacy_session_id TEXT,project_id TEXT,deleted_at TEXT,
        archived INTEGER DEFAULT 0,session_kind TEXT DEFAULT 'worker',historical_task_id TEXT,transition_state TEXT);
      CREATE TABLE sessions(id TEXT,project_id TEXT,session_kind TEXT,task_id TEXT,deleted_at TEXT,archived INTEGER);
      CREATE TABLE coordination_shadow_sessions(shadow_session_id TEXT);
      CREATE TABLE coordination_requests(shadow_session_id TEXT);
      INSERT INTO artifacts VALUES('a','p','old-session');
      INSERT INTO sessions VALUES('old-session','p','worker',NULL,NULL,0);
      INSERT INTO logical_sessions(logical_session_id,legacy_session_id,project_id) VALUES('logical:one','old-session','p'),('logical:other','other-session','p');`);
    const reads=[];
    const repo=new ArtifactRepository({selectOne:(sql,args)=>{reads.push(sql);return db.prepare(sql).get(...args);}});
    assert.equal(repo.getArtifact('a','logical:one').artifactId,'a');
    assert.equal(reads.length,1);
    db.exec('ALTER TABLE logical_sessions ADD COLUMN routing_version INTEGER DEFAULT 2; ALTER TABLE logical_sessions ADD COLUMN ownership_revision INTEGER DEFAULT 3');
    assert.equal(repo.getArtifact('a','logical:one',{routingVersion:2,ownershipRevision:3}).artifactId,'a');
    assert.equal(repo.getArtifact('a','logical:one',{routingVersion:1,ownershipRevision:3}),null);
    assert.equal(repo.getArtifact('a','logical:one',{routingVersion:2,ownershipRevision:2}),null);
    assert.equal(repo.getArtifact('a','logical:other'),null);
    db.exec("UPDATE sessions SET archived=1");
    assert.equal(repo.getArtifact('a','logical:one'),null);
    db.exec("UPDATE sessions SET archived=0; INSERT INTO coordination_shadow_sessions VALUES('logical:one')");
    assert.equal(repo.getArtifact('a','logical:one'),null);
    db.exec("DELETE FROM coordination_shadow_sessions; UPDATE logical_sessions SET project_id='other' WHERE logical_session_id='logical:one'");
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
    assert.equal(repo.getArtifactWorkerPublishOperation('local-user','key','logical:other'), undefined);
    const plan=db.prepare(`EXPLAIN QUERY PLAN SELECT * FROM artifact_session_publish_operations
      WHERE actor_scope_id=? AND idempotency_key=? AND logical_session_id=?`).all('local-user','key','logical:one');
    assert.match(plan.map(row=>row.detail).join('\n'), /SEARCH.*INDEX/);
    assert.throws(()=>repo.createArtifactWorkerPublishOperation(input),/UNIQUE/);
  } finally { db.close(); }
});
