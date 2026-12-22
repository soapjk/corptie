import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { RunIsolationStore } from "../src/runIsolation/runIsolationStore.mjs";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(),"corptie-isolation-schema-"));
  const path = join(root,"isolation.sqlite");
  const store = new RunIsolationStore(path);
  t.after(async()=>{
    await store.close();
    await rm(root,{recursive:true,force:true,maxRetries:3});
  });
  const backups = async()=> (await readdir(root)).filter(name=>name.startsWith("isolation.sqlite.before-session-identity-") && name.endsWith(".sqlite"))
    .map(name=>join(root,name));
  return {store,path,backups};
}

function inspect(path, fn) {
  const db = new DatabaseSync(path,{readOnly:true});
  try { return fn(db); } finally { db.close(); }
}

const columns = db => db.prepare("PRAGMA table_info(isolation_runs)").all().map(c=>c.name);
const receipt = '{"receiptId":"historical","taskId":"task:old","receiptHash":"original"}';

// Use the previous Worker schema, independent of the main Store's version.
function seed(path, extra = "") {
  const db = new DatabaseSync(path);
  try {
    db.exec(`CREATE TABLE isolation_runs(
      run_id TEXT PRIMARY KEY,mode TEXT NOT NULL,logical_session_id TEXT NOT NULL,task_id TEXT NOT NULL,
      repository_id TEXT,worktree_id TEXT,state TEXT NOT NULL,outcome TEXT,generation INTEGER NOT NULL,
      root_relative_path TEXT NOT NULL,owner_nonce TEXT NOT NULL,quota_bytes INTEGER NOT NULL,
      observed_bytes INTEGER NOT NULL,fencing_token INTEGER NOT NULL,resource_version INTEGER NOT NULL,
      created_at TEXT NOT NULL,updated_at TEXT NOT NULL,retention_policy_version TEXT NOT NULL,
      retain_until TEXT,pinned INTEGER NOT NULL,heartbeat_at TEXT NOT NULL,run_context_json TEXT,
      phase_timestamps_json TEXT NOT NULL,startup_ref_json TEXT NOT NULL,snapshot_ref_json TEXT,
      toolset_ref_json TEXT,source_fingerprint TEXT,observation_id TEXT,error_json TEXT);
      INSERT INTO isolation_runs VALUES('run:one','test','logical:one','task:old','repo','worktree',
        'recoverable',NULL,3,'runs/one','nonce',100,32,8,19,'then','now','run-retention-v1',NULL,0,'now',
        '{"logicalSessionId":"logical:one","taskId":"task:old","logDir":"logs"}','{}','{}',NULL,NULL,NULL,NULL,NULL);
      CREATE TABLE run_receipts(receipt_id TEXT PRIMARY KEY,run_id TEXT NOT NULL REFERENCES isolation_runs(run_id),
        resource_version INTEGER NOT NULL,receipt_hash TEXT NOT NULL,receipt_json TEXT NOT NULL,created_at TEXT NOT NULL);
      INSERT INTO run_receipts VALUES('historical','run:one',19,'original','${receipt}','then');
      ${extra}`);
  } finally { db.close(); }
}

const input = {
  runId:"run:new",mode:"test",logicalSessionId:"logical:new",workerSessionId:"logical:new",
  repositoryId:null,worktreeId:null,generation:1,rootRelativePath:"runs/new",ownerNonce:"nonce",
  quotaBytes:100,retentionPolicyVersion:"run-retention-v1",startupBindingReceiptRef:{},
  repositorySourceSnapshotReceiptRef:null,toolsetValidationReceiptPointer:null,sourceFingerprint:null,
  idempotencyKey:"prepare",requestHash:"original",now:"2026-01-01T00:00:00.000Z"
};

for (const old of [true,false]) test(`independent isolation database ${old ? "upgrades" : "installs"} once and reopens`,async t=>{
  const {store,path,backups} = await fixture(t);
  if (old) seed(path);
  await store.initialize();
  const created = await store.createRun(input);
  assert.equal(created.run.workerSessionId,input.workerSessionId);
  assert.equal(Object.hasOwn(created.run,"taskId"),false);
  await store.close();
  const version = inspect(path,db=>{
    assert.ok(columns(db).includes("worker_session_id"));
    assert.ok(!columns(db).includes("task_id"));
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);
    if (old) assert.equal(db.prepare("SELECT receipt_json FROM run_receipts").get().receipt_json,receipt);
    return db.prepare("PRAGMA schema_version").get().schema_version;
  });
  const snapshots = await backups();
  assert.equal(snapshots.length,old ? 1 : 0);
  if (old) {
    assert.equal((await stat(snapshots[0])).mode & 0o777,0o600);
    assert.equal(inspect(snapshots[0],db=>db.prepare("SELECT task_id FROM isolation_runs").get().task_id),"task:old");
  }
  await store.initialize();
  if (old) {
    const run = await store.getRun("run:one");
    assert.equal(run.workerSessionId,"logical:one");
    assert.deepEqual(run.runContext,{logicalSessionId:"logical:one",workerSessionId:"logical:one",logDir:"logs"});
    assert.deepEqual([run.fencingToken,run.resourceVersion,run.generation,run.worktreeId],[8,19,3,"worktree"]);
  }
  assert.equal((await store.createRun(input)).replay,true);
  await assert.rejects(store.createRun({...input,workerSessionId:"other"}),{code:"RUN_UNAUTHORIZED"});
  await store.close();
  assert.equal(inspect(path,db=>db.prepare("PRAGMA schema_version").get().schema_version),version);
  assert.deepEqual(await backups(),snapshots);
});

test("isolation upgrade preserves incomplete preparation without fabricating a ready context",async t=>{
  const {store,path} = await fixture(t);
  seed(path,`UPDATE isolation_runs SET state='allocated',run_context_json=NULL`);
  await store.initialize();
  const run = await store.getRun("run:one");
  assert.equal(run.workerSessionId,"logical:one");
  assert.equal(run.runContext,null);
  assert.equal(run.state,"allocated");
});

for (const [reason,sql] of [
  ["contradictory context",`UPDATE isolation_runs SET run_context_json='{"logicalSessionId":"other","taskId":"task:old"}'`],
  ["contradictory owner",`UPDATE isolation_runs SET run_context_json='{"logicalSessionId":"logical:one","taskId":"task:other"}'`],
  ["ambiguous delegation",`CREATE TEMP TABLE other AS SELECT * FROM isolation_runs;
    UPDATE other SET run_id='run:other',logical_session_id='logical:shadow',run_context_json=NULL;
    INSERT INTO isolation_runs SELECT * FROM other`],
  ["failed owner rewrite",`CREATE TRIGGER fail_upgrade BEFORE UPDATE ON isolation_runs
    BEGIN SELECT RAISE(ABORT,'injected upgrade failure'); END`],
  ["two owner columns","ALTER TABLE isolation_runs ADD COLUMN worker_session_id TEXT"]
]) test(`independent isolation upgrade rejects ${reason} without a partial schema`,async t=>{
  const {store,path} = await fixture(t);
  seed(path,sql);
  const before = inspect(path,columns);
  await assert.rejects(store.initialize(),/resolve the authenticated owner|injected upgrade failure|owner columns are ambiguous/);
  inspect(path,db=>{
    assert.deepEqual(columns(db),before);
    assert.equal(db.prepare("SELECT task_id FROM isolation_runs").get().task_id,"task:old");
    assert.equal(db.prepare("SELECT receipt_json FROM run_receipts").get().receipt_json,receipt);
    assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name='run_execution_evidence'").get(),undefined);
  });
});
