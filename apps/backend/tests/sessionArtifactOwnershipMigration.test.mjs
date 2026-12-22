import assert from "node:assert/strict";
import test from "node:test";
import { addWorker, installV48, upgrade, v48 } from "./helpers/sessionIdentityFixture.mjs";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { ArtifactService } from "../src/application/artifactService.mjs";
import { inspectSessionOwnershipCutover } from "../src/store/sessionOwnershipCutover.mjs";

function artifact(db, owner, id) {
  db.run(`INSERT INTO artifacts(artifact_id,project_id,title,visibility,scope,bound_task_id,current_version,
      created_by_actor_id,created_at,updated_at,resource_version)
    VALUES(?,'p',?,'task_private','task',?,1,'user','then','now',7)`, [id,id,owner]);
  db.run(`INSERT INTO artifact_versions(artifact_id,version,byte_length,storage_key,created_by_actor_id,created_at)
    VALUES(?,1,1024,?,'user','then')`, [id,"original/" + id]);
  db.run(`INSERT INTO artifact_references(reference_id,artifact_id,project_id,task_id,relation,required,
      version_policy,pinned_version,authorized_by_actor_id,authorized_at,revoked_at,revoked_by_actor_id,
      revocation_reason,resource_version)
    VALUES(?,?,'p',?,'handoff',1,'fixed',1,'user','then','later','admin','withdrawn',5)`, ["ref:"+id,id,owner]);
}

test("erased owners leave revoked private artifacts unbound even with a surviving recipient", async t => {
  const db = await v48(t);
  db.run("INSERT INTO tasks(id,project_id,created_at,updated_at) VALUES('peer','p','then','now')");
  addWorker(db, "peer", "s:peer", "l:peer");
  artifact(db, "peer", "withdrawn");
  db.run(`UPDATE artifacts SET bound_task_id=NULL, status='revoked';
    UPDATE artifact_references SET revoked_at=NULL, revoked_by_actor_id=NULL, revocation_reason=NULL`);
  const version = db.get("SELECT * FROM artifact_versions");
  upgrade(db);
  assert.deepEqual(db.get("SELECT visibility,scope,status,bound_session_id FROM artifacts"), {
    visibility: "session_private", scope: "session", status: "revoked", bound_session_id: null
  });
  assert.equal(db.get("SELECT session_id FROM artifact_references").session_id, "s:peer");
  assert.deepEqual(db.get("SELECT * FROM artifact_versions"), version);
  assert.equal(inspectSessionOwnershipCutover(db.database).ready, true);
});

test("unbound private artifacts still block migration unless revoked", async t => {
  const db = await v48(t);
  artifact(db, null, "unbound");
  for (const status of ["active", "superseded"]) {
    db.run("UPDATE artifacts SET status=?", [status]);
    assert.throws(() => upgrade(db), /UNBOUND_PRIVATE_ARTIFACT/);
    assert.equal(db.get("PRAGMA user_version").user_version, 48);
  }
});

test("session directories take precedence over redundant v48 parent directories without moving files", async t => {
  const db = await v48(t);
  db.run(`INSERT INTO tasks(id,project_id,main_agent_id,created_at,updated_at) VALUES
    ('first','p','agent:1','then','now'),('second','p','agent:1','then','now')`);
  addWorker(db, "first", "session:public", "logical:first");
  addWorker(db, "second", "session:another", "logical:second");
  artifact(db, "first", "one");
  artifact(db, "second", "two");
  db.run(`INSERT INTO artifact_storage_directories VALUES
    ('task','first','abcd','First--t_abcd'),
    ('task','second','same','Second--t_same'),
    ('session','session:public','same','Public--s_same')`);
  const versions = db.all("SELECT * FROM artifact_versions ORDER BY artifact_id");
  upgrade(db);
  assert.deepEqual(db.all("SELECT * FROM artifact_storage_directories"), [
    { entity_kind: "session", entity_id: "session:public", directory_key: "same", directory_name: "Public--s_same" }
  ]);
  assert.deepEqual(db.all("SELECT * FROM artifact_versions ORDER BY artifact_id"), versions);
  assert.deepEqual(db.all("SELECT bound_session_id FROM artifacts ORDER BY artifact_id").map(r => r.bound_session_id),
    ["session:public", "session:another"]);
  assert.deepEqual(db.all("PRAGMA foreign_key_check"), []);
});

test("private artifacts stay private for unstarted, deleted, delegated and failed-delete workers", async t => {
  const db = await v48(t);
  db.run(`INSERT INTO tasks(id,project_id,created_at,updated_at,deletion_status,deletion_error)
    VALUES('new','p','then','now',NULL,NULL),('gone','p','then','now','deleted',NULL),
          ('retry','p','then','now','delete_failed','worktree in use'),('main','p','then','now',NULL,NULL);
    INSERT INTO task_start_title_inputs SELECT id,id FROM tasks;
    INSERT INTO task_deletion_operations(operation_id,task_id,idempotency_key,state,stage,input_json,created_at,updated_at)
      VALUES('op','retry','request','failed','worktree_removed','{"reservation":{"taskId":"retry"}}','then','now');
    INSERT INTO task_delivery_worktrees(task_id,repository_id,worktree_id,startup_operation_id,created_at,updated_at)
      VALUES('retry','repo','worktree','startup','then','now');
    INSERT INTO session_cleanup_items(actor_id,request_id,project_id,task_id,logical_id,stamp,operation_id)
      VALUES('user','batch','p','retry','historical','stamp','op');`);
  addWorker(db,"main","s:main","l:main");
  addWorker(db,"main","s:shadow","l:shadow");
  db.run(`INSERT INTO coordination_shadow_sessions(main_session_id,parent_task_id,shadow_session_id,
      scope_json,created_at,updated_at) VALUES('l:main','main','l:shadow','{}','then','now')`);
  for (const id of ["new","gone","retry","main"]) artifact(db,id,id);
  db.run(`INSERT INTO artifact_storage_directories VALUES('task','new','directory','Name');
    INSERT INTO child_artifact_lifecycle(artifact_id,origin_task_id,retired_task_id) VALUES('gone','gone','gone');
    INSERT INTO artifact_worker_publish_operations(actor_scope_id,project_id,task_id,idempotency_key,
      request_fingerprint,artifact_id,reference_id,version,created_at)
      VALUES('actor','p','main','publish','original','main','ref:main',1,'then');
    INSERT INTO artifact_worker_create_operations VALUES('s:main','p','main','create','hash','main','ref:main','then');
    INSERT INTO artifact_ownership_operations VALUES('artifact-publish:actor','publish','original',
      '{"logical_session_id":"l:main","legacy_task_id":"main","project_id":"p","version":1}');
    INSERT INTO artifact_audit_events(audit_id,artifact_id,project_id,action,actor_id,task_id,created_at)
      VALUES('event','gone','p','retired','user','gone','then');
    UPDATE artifacts SET source_session_id='s:shadow' WHERE artifact_id='main';
    UPDATE artifact_references SET session_id='l:main' WHERE reference_id='ref:main'`);
  const before = db.all("SELECT * FROM artifact_versions ORDER BY artifact_id");
  upgrade(db);
  const reserved = id => db.get("SELECT * FROM logical_sessions WHERE title=?",[id]);
  const ids = { new:reserved("new").logical_session_id, gone:reserved("gone").logical_session_id,
    retry:reserved("retry").logical_session_id, main:"s:main" };
  assert.equal(new Set(Object.values(ids)).size,4);
  for (const [name,key] of Object.entries(ids)) {
    assert.deepEqual(db.get("SELECT scope,visibility,bound_session_id,resource_version FROM artifacts WHERE artifact_id=?",[name]),
      {scope:"session",visibility:"session_private",bound_session_id:key,resource_version:7});
    assert.deepEqual(db.get(`SELECT session_id,pinned_version,required,revoked_at,revoked_by_actor_id,revocation_reason,
      resource_version FROM artifact_references WHERE artifact_id=?`, [name]), {
      session_id:key,pinned_version:1,required:1,revoked_at:"later",revoked_by_actor_id:"admin",
      revocation_reason:"withdrawn",resource_version:5
    });
  }
  assert.equal(db.get("SELECT source_session_id FROM artifacts WHERE artifact_id='main'").source_session_id,"s:shadow");
  assert.equal(reserved("gone").deleted_at,"now");
  assert.equal(reserved("retry").deletion_status,"delete_failed");
  assert.equal(reserved("retry").deletion_error,"worktree in use");
  assert.equal(db.get("SELECT worker_session_id FROM session_cleanup_items").worker_session_id,ids.retry);
  assert.deepEqual(db.get("SELECT worker_session_id,worktree_id FROM session_delivery_worktrees"),
    {worker_session_id:ids.retry,worktree_id:"worktree"});
  assert.equal(db.get("SELECT worker_session_id FROM session_deletion_operations").worker_session_id,ids.retry);
  assert.equal(JSON.parse(db.get("SELECT input_json FROM session_deletion_operations").input_json).reservation.workerSessionId,ids.retry);
  assert.equal(db.get("SELECT worker_session_id FROM artifact_worker_create_operations").worker_session_id,"l:main");
  assert.deepEqual(db.get("SELECT worker_session_id,request_fingerprint FROM artifact_worker_publish_operations"),
    {worker_session_id:"l:main",request_fingerprint:"original"});
  const receipt = db.get("SELECT request_hash,receipt_json FROM artifact_ownership_operations");
  assert.equal(receipt.request_hash,"original");
  assert.deepEqual(JSON.parse(receipt.receipt_json),
    {logical_session_id:"l:main",worker_session_id:"l:main",project_id:"p",version:1});
  assert.equal(db.get("SELECT worker_session_id FROM artifact_audit_events").worker_session_id,ids.gone);
  assert.deepEqual(db.get("SELECT origin_worker_session_id,retired_worker_session_id FROM child_artifact_lifecycle"),
    {origin_worker_session_id:ids.gone,retired_worker_session_id:ids.gone});
  assert.deepEqual(db.get("SELECT entity_kind,entity_id,directory_key FROM artifact_storage_directories"),
    {entity_kind:"session",entity_id:ids.new,directory_key:"directory"});
  assert.deepEqual(db.all("SELECT * FROM artifact_versions ORDER BY artifact_id"),before);
  assert.equal(inspectSessionOwnershipCutover(db.database).ready,true);
  assert.throws(()=>db.run("DELETE FROM logical_sessions WHERE logical_session_id=?",[ids.new]),/ARTIFACT_DEPENDENCY/);
  assert.deepEqual(db.all("PRAGMA foreign_key_check"),[]);
});

test("a deleted v48 owner leaves only its explicit recipient authorized until that grant is revoked", async t => {
  const store = new CorptieStore({ dbPath:":memory:", configPath:"/unused-ownership-config", manageProcessEnvironment:false });
  t.after(() => store.close());
  await store.initialize({ resolveDataPath:false, performMigrations:false, initializeRuntimeIndexes:false });
  const db = store.db;
  installV48(db);
  db.run(`INSERT INTO tasks(id,project_id,main_agent_id,created_at,updated_at,deletion_status)
    VALUES ('gone','p','agent:1','then','now','deleted'),('peer','p','agent:1','then','now',NULL),
      ('sibling','p','agent:1','then','now',NULL)`);
  for (const name of ["peer","sibling"]) addWorker(db, name, "session:"+name, "logical:"+name);
  artifact(db,"gone","artifact:private");
  db.run(`INSERT INTO artifact_references(reference_id,artifact_id,project_id,task_id,relation,required,
      version_policy,pinned_version,authorized_by_actor_id,authorized_at,resource_version)
    VALUES ('artifact_reference:peer','artifact:private','p','peer','test_plan',1,'fixed',1,'user','then',3)`);
  store.migrate();
  const service = new ArtifactService({store});
  function actor(name) {
    const sessionId = "session:"+name, logicalSessionId = "logical:"+name;
    const route = store.createLogicalSessionRoute({logicalSessionId,legacySessionId:sessionId,providerId:"test",
      providerThreadId:"thread:"+name,sessionKind:"worker",projectId:"p",boundCwd:"/fixture"});
    return {sessionId,logicalSessionId,providerBindingId:route.activeBinding.bindingId};
  }
  const peer = actor("peer"), sibling = actor("sibling");
  const retired = db.get("SELECT logical_session_id FROM logical_sessions WHERE deletion_status='deleted'").logical_session_id;
  const pin = {referenceId:"artifact_reference:peer",version:1,turnExecutionId:"turn:read"};
  const read = (context, changes) => service.prepareReadDatabase(context,"artifact:private",{...pin,...changes});
  const original = store.getArtifact("artifact:private");
  assert.equal(original.boundSessionId,retired);
  assert.equal(original.visibility,"session_private");
  assert.equal(store.getWorkerSession(retired),null);
  assert.equal(read(peer).authorized.reference.sessionId,peer.sessionId);
  assert.throws(() => read(peer,{version:2}), {code:"ARTIFACT_VERSION_NOT_PINNED"});
  assert.throws(() => read(sibling), {code:"ARTIFACT_NOT_FOUND_OR_FORBIDDEN"});
  assert.throws(() => read({logicalSessionId:retired}), {code:"ARTIFACT_SESSION_BINDING_INVALID"});
  assert.throws(() => service.revokeReference(sibling,pin.referenceId,"forged"), {code:"ARTIFACT_REFERENCE_READ_ONLY"});
  const grant = service.revokeReference({kind:"local_user",actorId:"admin",projectId:"p"},pin.referenceId,"withdrawn");
  assert.equal(grant.pinnedVersion,1);
  assert.equal(grant.revokedByActorId,"admin");
  assert.throws(() => read(peer), {code:"ARTIFACT_NOT_FOUND_OR_FORBIDDEN"});
  assert.deepEqual(store.getArtifact(original.artifactId),original);
  assert.equal(store.getArtifactReference("ref:artifact:private").revokedAt,"later");
  assert.equal(upgrade(db),false);
  assert.deepEqual(store.getArtifactReference(pin.referenceId), grant);
});

for (const [table,column] of [["artifacts","bound_session_id"],["artifact_references","session_id"]]) {
  test(`conflicting ${table} ownership refuses upgrade even if a grant was already revoked`,async t=>{
    const db = await v48(t);
    db.run("INSERT INTO tasks(id,project_id,created_at,updated_at) VALUES('a','p','then','now'),('b','p','then','now')");
    addWorker(db,"a","s:a","l:a");
    addWorker(db,"b","s:b","l:b");
    artifact(db,"a","private");
    db.run(`UPDATE ${table} SET ${column}='s:b'`);
    assert.throws(()=>upgrade(db),/ARTIFACT_SCOPE/);
    assert.equal(db.get("PRAGMA user_version").user_version,48);
    assert.equal(db.get("SELECT bound_task_id FROM artifacts").bound_task_id,"a");
    assert.equal(db.get("SELECT revoked_at FROM artifact_references").revoked_at,"later");
    assert.equal(db.get("SELECT storage_key FROM artifact_versions").storage_key,"original/private");
  });
}
