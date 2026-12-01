import {testWorkerAt} from "./helpers/testWorkerAt.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { closeCodexStateWorkers, runCodexStateOperation } from "../src/runtime/codexStateWorkerRunner.mjs";
import { repairRelocatedRollouts } from "../src/runtime/codexStateWorkerOperations.mjs";
import { repairRelocatedCodexRolloutPaths } from "../src/runtime/codexRolloutPathRepair.mjs";
import { repairMigratedRolloutPaths } from "../src/runtime/corptieCodexRuntime.mjs";

const faultWorker = new URL("./fixtures/codexStateFaultWorker.mjs",import.meta.url);

async function fixture(t,name="state_5.sqlite") {
  const root = await mkdtemp(join(tmpdir(),"corptie-codex-state-worker-"));
  const runtimeHome = join(root,"new","runtimes","codex");
  const statePath = join(runtimeHome,name);
  await mkdir(runtimeHome,{recursive:true});
  const originals = {};
  const targets = {};
  const database = new DatabaseSync(statePath);
  database.exec("PRAGMA journal_mode=WAL; CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT NOT NULL)");
  for (const id of ["thread-a","thread-b"]) {
    const suffix = join("sessions","2026","11",`rollout-${id}.jsonl`);
    originals[id] = join(root,"old","runtimes","codex",suffix);
    targets[id] = join(runtimeHome,suffix);
    await mkdir(dirname(targets[id]),{recursive:true});
    await writeFile(targets[id],"{}\n");
    database.prepare("INSERT INTO threads VALUES(?,?)").run(id,originals[id]);
  }
  t.after(async () => {database.close();await rm(root,{recursive:true,force:true});});
  const paths = () => Object.fromEntries(database.prepare("SELECT id,rollout_path FROM threads ORDER BY id").all().map(row => [row.id,row.rollout_path]));
  return {root,runtimeHome,statePath,database,originals,targets,paths};
}

test("capacity retry is scoped to the native thread, turn and pending retry time", async t => {
  const f = await fixture(t, "logs_2.sqlite");
  f.database.exec("CREATE TABLE logs(id INTEGER PRIMARY KEY, ts INTEGER, ts_nanos INTEGER, thread_id TEXT, target TEXT, level TEXT, feedback_log_body TEXT)");
  const ts = Math.floor(Date.now()/1000);
  const insert = f.database.prepare("INSERT INTO logs(ts,ts_nanos,thread_id,target,level,feedback_log_body) VALUES(?,0,'thread','codex_core::responses_retry','WARN',?)");
  const read = turnId => runCodexStateOperation({ operation: "readCapacityRetry", statePath: f.statePath,
    runtimeHome: f.runtimeHome, threadId: "thread", turnId });
  const detail = "retrying sampling request (2/5 in 364.993s)... turn_id=turn retries=2 max_retries=5 sampling_error=Selected model is at capacity.";
  insert.run(ts-400, detail);
  assert.equal(await read("turn"), null);
  insert.run(ts, detail);
  assert.deepEqual(await read("turn"), {attempt:2, maximum:5, retryAt:new Date(ts*1000+364993).toISOString()});
  assert.equal(await read("other"), null);
  const readPrompt = dispatchedAt => runCodexStateOperation({ operation: "readCapacityRetry",
    statePath: f.statePath, runtimeHome: f.runtimeHome, threadId: "thread", dispatchedAt });
  f.database.prepare("INSERT INTO logs(ts,ts_nanos,thread_id,target,level,feedback_log_body) VALUES(?,1000000,'thread','codex_core::session::handlers','DEBUG',?)")
    .run(ts, 'Submission thread_id=thread submission_id=native operation="turn_input"');
  insert.run(ts, "retrying sampling request (1/5 in 473s)... turn_id=native sampling_error=exceeded retry limit, last status: 429 Too Many Requests");
  assert.deepEqual(await readPrompt(ts*1000), {code:"MODEL_RATE_LIMITED", attempt:1, maximum:5,
    retryAt:new Date((ts+473)*1000).toISOString()});
  assert.equal(await readPrompt(ts*1000+2), null);

});

test("Codex maintenance rejects main-thread execution and unsupported commands",async () => {
  await assert.rejects(repairRelocatedRollouts({statePath:"unused",runtimeHome:"unused"}),{code:"DATABASE_WORKER_REQUIRED"});
  await assert.rejects(runCodexStateOperation({operation:"exec",statePath:"unused",runtimeHome:"unused"}),
    {code:"CODEX_STATE_OPERATION_INVALID",outcome:"not_submitted"});
});

test("a locked Codex writer never blocks the parent event loop",{timeout:10000},async t => {
  const f=await fixture(t);
  f.database.exec("BEGIN IMMEDIATE");
  let locked=true,beats=0;
  const heartbeat=setInterval(() => beats++,5);
  const release=setTimeout(() => {f.database.exec("COMMIT");locked=false;},300);
  try {
    const result=await repairRelocatedCodexRolloutPaths(f.runtimeHome);
    assert.equal(result.repairedCount,2);
    assert.deepEqual(f.paths(),f.targets);
    assert.ok(beats>=10,"SQLite busy waiting must run only in the Worker");
  } finally {
    clearInterval(heartbeat);clearTimeout(release);
    if(locked)f.database.exec("ROLLBACK");
  }
});

test("a late statement failure rolls back the entire rollout repair",async t => {
  const f=await fixture(t);
  f.database.exec("CREATE TRIGGER fail_second BEFORE UPDATE ON threads WHEN old.id='thread-b' BEGIN SELECT RAISE(ABORT,'injected failure'); END");
  await assert.rejects(repairRelocatedCodexRolloutPaths(f.runtimeHome),{code:"CODEX_ROLLOUT_PATH_REPAIR_FAILED",outcome:"not_committed"});
  assert.deepEqual(f.paths(),f.originals);
});

for(const operation of ["repairRelocatedRollouts","repairMigratedRollouts"]) {
  test(`${operation} revalidates paths inside the transaction and preserves a concurrent Provider update`,async t => {
    const f=await fixture(t,"cas-conflict.sqlite");
    await assert.rejects(runCodexStateOperation({operation,statePath:f.statePath,runtimeHome:f.runtimeHome},{createWorker: testWorkerAt(faultWorker)}),
      {code:"CODEX_ROLLOUT_PATH_REPAIR_CONFLICT",outcome:"not_committed"});
    assert.deepEqual(f.paths(),{...f.originals,"thread-b":"provider-changed"});
    if(operation==="repairMigratedRollouts") {
      const names=(await readdir(f.runtimeHome)).filter(name=>name.endsWith(".bak"));
      assert.equal(names.length,1);
      const before=new DatabaseSync(join(f.runtimeHome,names[0]),{readOnly:true});
      try {assert.equal(before.prepare("SELECT rollout_path FROM threads WHERE id='thread-b'").get().rollout_path,f.originals["thread-b"]);}
      finally {before.close();}
    }
  });
}

test("migrated repair creates a complete backup before an atomic update and a second run is a no-op",async t => {
  const f=await fixture(t);
  const result=await repairMigratedRolloutPaths(f.runtimeHome);
  assert.equal(result.repairedCount,2);
  assert.equal(result.backups.length,1);
  const saved=new DatabaseSync(result.backups[0],{readOnly:true});
  try {
    assert.equal(saved.prepare("PRAGMA quick_check").get().quick_check,"ok");
    assert.equal(saved.prepare("SELECT rollout_path FROM threads WHERE id='thread-a'").get().rollout_path,f.originals["thread-a"]);
  } finally {saved.close();}
  assert.deepEqual(f.paths(),f.targets);
  assert.deepEqual(await repairMigratedRolloutPaths(f.runtimeHome),{repairedCount:0,backups:[]});
});

test("a crash after COMMIT reports unknown and does not replay the repair",async t => {
  const f=await fixture(t,"crash-after-commit.sqlite");
  await assert.rejects(runCodexStateOperation({operation:"repairRelocatedRollouts",statePath:f.statePath,runtimeHome:f.runtimeHome},{createWorker: testWorkerAt(faultWorker)}),
    {code:"CODEX_STATE_OPERATION_OUTCOME_UNKNOWN",outcome:"unknown"});
  assert.deepEqual(f.paths(),f.targets);
  assert.equal(await readFile(`${f.statePath}.runs`,"utf8"),"1");
});

test("a lost completion receipt retains the in-flight writer and never silently retries",{timeout:10000},async t => {
  const f=await fixture(t,"lost-receipt.sqlite");
  const command={operation:"repairRelocatedRollouts",statePath:f.statePath,runtimeHome:f.runtimeHome};
  const settings={createWorker: testWorkerAt(faultWorker),timeoutMs:10};
  const first=runCodexStateOperation(command,settings);
  await assert.rejects(first,{code:"CODEX_STATE_OPERATION_OUTCOME_UNKNOWN",outcome:"unknown"});
  assert.equal(runCodexStateOperation(command,settings),first,"unknown writer cannot be resubmitted while still running");
  for(let attempt=0;attempt<100;attempt++) {
    if(await readFile(`${f.statePath}.committed`,"utf8").catch(()=>null)) break;
    await delay(20);
  }
  assert.deepEqual(f.paths(),f.targets);
  assert.equal(await readFile(`${f.statePath}.runs`,"utf8"),"1");
  // Let the deliberately delayed receipt close the Worker before fixture cleanup.
  await delay(200);
});

test("queued maintenance expires before opening another connection to the busy database",async t => {
  const f=await fixture(t,"lost-receipt.sqlite");
  const first=runCodexStateOperation({operation:"repairRelocatedRollouts",statePath:f.statePath,runtimeHome:f.runtimeHome},{createWorker: testWorkerAt(faultWorker)});
  const queued=runCodexStateOperation({operation:"repairMigratedRollouts",statePath:f.statePath,runtimeHome:f.runtimeHome},
    {createWorker: testWorkerAt(faultWorker),queueTimeoutMs:5});
  await assert.rejects(queued,{code:"CODEX_STATE_QUEUE_TIMEOUT",outcome:"not_submitted"});
  await first;
  assert.equal(await readFile(`${f.statePath}.runs`,"utf8"),"1");
});

test("missing databases and legacy schemas retain explicit skip results",async t => {
  const root=await mkdtemp(join(tmpdir(),"corptie-codex-state-missing-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  assert.equal((await repairRelocatedCodexRolloutPaths(root)).skippedReason,"state_database_missing");
  const path=join(root,"state_5.sqlite"),database=new DatabaseSync(path);
  try {
    assert.equal((await repairRelocatedCodexRolloutPaths(root)).skippedReason,"threads_table_missing");
    database.exec("CREATE TABLE threads(id TEXT PRIMARY KEY)");
    assert.equal((await repairRelocatedCodexRolloutPaths(root)).skippedReason,"rollout_columns_missing");
    assert.deepEqual(await repairMigratedRolloutPaths(root),{repairedCount:0,backups:[]});
  } finally {database.close();}
});

const delayedWorker=new URL(`data:text/javascript,${encodeURIComponent(`
  import {parentPort} from 'node:worker_threads';
  setTimeout(()=>parentPort.postMessage({ok:true,result:{repairedCount:0,backups:[]}}),250);
`)}`);

test("maintenance queue saturation rejects unscheduled work without starting another writer",async () => {
  const command={operation:"repairRelocatedRollouts",statePath:join(tmpdir(),"codex-queue-bound.sqlite"),runtimeHome:tmpdir()};
  const first=runCodexStateOperation(command,{createWorker: testWorkerAt(delayedWorker)});
  const queued=Array.from({length:32},(_,index)=>assert.rejects(runCodexStateOperation({
    ...command,runtimeHome:join(tmpdir(),`codex-queue-${index}`)
  },{createWorker: testWorkerAt(delayedWorker),queueTimeoutMs:10}),{code:"CODEX_STATE_QUEUE_TIMEOUT",outcome:"not_submitted"}));
  await assert.rejects(runCodexStateOperation({...command,runtimeHome:join(tmpdir(),"codex-overflow")},{createWorker: testWorkerAt(delayedWorker)}),
    {code:"CODEX_STATE_QUEUE_FULL",outcome:"not_submitted"});
  await Promise.all(queued);
  await first;
});

test("shutdown rejects queued work and marks interrupted active writes unknown",async () => {
  const command={operation:"repairRelocatedRollouts",statePath:join(tmpdir(),"codex-shutdown.sqlite"),runtimeHome:tmpdir()};
  const active=assert.rejects(runCodexStateOperation(command,{createWorker: testWorkerAt(delayedWorker)}),
    {code:"CODEX_STATE_OPERATION_OUTCOME_UNKNOWN",outcome:"unknown"});
  const queued=assert.rejects(runCodexStateOperation({...command,operation:"repairMigratedRollouts"},{createWorker: testWorkerAt(delayedWorker)}),
    {code:"CODEX_STATE_WORKER_CLOSED",outcome:"not_submitted"});
  await closeCodexStateWorkers({graceMs:5});
  await Promise.all([active,queued]);
  await assert.rejects(runCodexStateOperation(command),{code:"CODEX_STATE_WORKER_CLOSED",outcome:"not_submitted"});
});
