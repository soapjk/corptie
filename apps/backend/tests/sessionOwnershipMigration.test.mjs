import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { canonicalJson, verifyStartupReceipt } from "../src/contracts/projectSessionStartupReceipt.mjs";
import { buildProjectSessionContext } from "../src/application/projectSessionContext.mjs";
import { startupAllocationSql } from "../src/store/startupAllocationSql.mjs";
import { EXPECTED_SCHEMA_VERSION } from "../src/store/schemaVersion.mjs";
import { loadMigrationSteps } from "../src/store/migrations/runVersionedMigrations.mjs";
import { inspectSessionOwnershipCutover } from "../src/store/sessionOwnershipCutover.mjs";
import { SessionMutationRepository } from "../src/store/repositories/sessionMutationRepository.mjs";
import { eraseSessionRowsPage } from "../src/store/sessionErasure.mjs";
import { snapshotSchema, schemaDifferences } from "../../../scripts/database-upgrades/schema.mjs";
import { baselineSql } from "../../../scripts/database-upgrades/baselines.mjs";
import { addWorker, emptyDatabase, projectSeed, upgrade, v48 } from "./helpers/sessionIdentityFixture.mjs";

function assertFinalSchema(db) {
  assert.equal(db.get("PRAGMA user_version").user_version,EXPECTED_SCHEMA_VERSION);
  assert.equal(db.get("PRAGMA foreign_keys").foreign_keys,1);
  assert.equal(db.get("PRAGMA integrity_check").integrity_check,"ok");
  assert.deepEqual(db.all("PRAGMA foreign_key_check"),[]);
  assert.deepEqual(db.all(`SELECT s.name, f.[table] FROM sqlite_schema s, pragma_foreign_key_list(s.name) f
    WHERE s.type='table' AND (f.[table] IN ('tasks','child_task_delivery_operations','legacy_session_resolution')
      OR f.[table] GLOB 'task_*' OR f.[table] GLOB 'v48_*')`), []);
  assert.deepEqual(db.all(`SELECT name FROM sqlite_schema WHERE type IN ('trigger','view')
    AND (sql GLOB '*v48_*' OR sql GLOB '*child_task_delivery_operations*' OR sql GLOB '*legacy_session_resolution*')`), []);
  assert.deepEqual(db.all(`SELECT name FROM sqlite_schema WHERE name IN
    ('tasks','task_presentation','legacy_session_resolution','session_ownership_migration','session_ownership_state',
     'scheduled_session_tasks','project_task_association_audit','quarantined_task_memories','child_task_delivery_operations')
     OR name GLOB 'task_*' OR sql GLOB '*task_id*' OR sql GLOB '*REFERENCES tasks(*'`),[]);
  assert.deepEqual(db.all("SELECT name FROM sqlite_temp_schema WHERE name GLOB 'v49_*'"),[]);
  const columns = table => db.all(`PRAGMA table_info(${table})`).map(row=>row.name);
  assert.ok(!columns("logical_sessions").includes("resource_id"));
  assert.ok(!columns("logical_sessions").includes("priority"));
  assert.ok(columns("logical_sessions").includes("source_worker_session_id"));
  assert.ok(columns("sessions").includes("id"));
  assert.ok(!columns("sessions").includes("worker_session_id"));
  assert.ok(columns("agent_operations").includes("operation_id"));
  assert.ok(columns("session_automations").includes("automation_id"));
  assert.ok(columns("scheduled_session_runs").includes("agent_operation_id"));
  assert.ok(columns("session_fork_operations").includes("target_session_id"));
  assert.deepEqual(db.get(`SELECT type, [notnull] AS required, hidden
    FROM pragma_table_xinfo('project_session_startup_operations') WHERE name='worker_session_id'`),
    { type: "TEXT", required: 1, hidden: 0 });
  assert.deepEqual(db.get(`SELECT [table], [to] FROM pragma_foreign_key_list('project_session_startup_operations')
    WHERE [from]='worker_session_id'`), { table: "logical_sessions", to: "logical_session_id" });
  assert.equal(db.get("SELECT 1 FROM sqlite_schema WHERE name='schema_migration_history'"),null);
}

test("empty installation creates only final schema and reserves a single worker identity", t => {
  const db = emptyDatabase(t);
  const sql = [], run = db.run.bind(db);
  db.run = (s, ...args) => { sql.push(s); return run(s,...args); };
  assert.equal(upgrade(db),true);
  assert.doesNotMatch(sql.join("\n"),/CREATE (?:TABLE|VIEW) (?:IF NOT EXISTS )?"?(?:tasks|task_\w+|scheduled_session_tasks|schema_migration_history)\b/i);
  assertFinalSchema(db);
  db.run(projectSeed);
  const project = `INSERT INTO sessions(id,title,agent,agent_id,provider,status,project_id,session_kind,created_at,updated_at)
    VALUES('session:one','Reserved','One','agent:1','test','idle','p','worker','now','now')`;
  assert.throws(()=>db.run(project),/WORKER_SESSION_ASSOCIATION_REQUIRED/);
  assert.throws(()=>db.run(`INSERT INTO logical_sessions(logical_session_id,legacy_session_id,project_id,
    session_kind,role_id,created_at,updated_at) VALUES('session:wrong','session:one','p','worker','agent:1','now','now')`),
    /PROJECTION_IMMUTABLE/);
  db.run(`INSERT INTO logical_sessions(logical_session_id,project_id,title,session_kind,role_id,created_at,updated_at)
    VALUES('session:one','p','Reserved','worker','agent:1','now','now')`);
  assert.equal(db.get("SELECT legacy_session_id FROM logical_sessions").legacy_session_id,null);
  assert.throws(()=>db.run("UPDATE logical_sessions SET legacy_session_id='someone-else'"),/PROJECTION_IMMUTABLE/);
  assert.throws(()=>db.run(project.replace("'agent:1'","'agent:2'")),/WORKER_SESSION_ASSOCIATION_REQUIRED/);
  db.run(project);
  assert.deepEqual(db.all("SELECT logical_session_id,legacy_session_id FROM logical_sessions"),
    [{logical_session_id:"session:one",legacy_session_id:"session:one"}]);
  assert.throws(()=>db.run("UPDATE logical_sessions SET legacy_session_id='other'"),/PROJECTION_IMMUTABLE/);
  assert.throws(()=>db.run("UPDATE logical_sessions SET legacy_session_id=NULL"),/PROJECTION_IMMUTABLE/);
  assert.throws(()=>db.run("UPDATE sessions SET id='session:wrong'"),/PROJECTION_IMMUTABLE/);
  assert.throws(()=>db.run("UPDATE sessions SET agent_id='agent:2'"),/WORKER_SESSION_ASSOCIATION_REQUIRED/);
  db.run("UPDATE logical_sessions SET title='Edited' WHERE logical_session_id='session:one'");
  assert.equal(db.get("SELECT title FROM sessions").title,"Edited");
  assert.throws(()=>db.run("UPDATE logical_sessions SET lifecycle_state='done'"),/COMPLETION_INTENT_REQUIRED/);
  assert.throws(()=>db.run("UPDATE logical_sessions SET logical_session_id='replacement'"),/IMMUTABLE/);
  assert.throws(()=>db.run("UPDATE logical_sessions SET parent_logical_session_id=logical_session_id"),/CYCLE/);
  const before = db.get("PRAGMA schema_version");
  assert.equal(upgrade(db),false);
  assert.deepEqual(db.get("PRAGMA schema_version"),before);
});

test("v51 removes session priority atomically and preserves replay, messages and sync", t => {
  const db = emptyDatabase(t);
  const steps = loadMigrationSteps();
  upgrade(db, steps.filter(step => step.version <= 50));
  db.run(projectSeed);
  const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const definition = { projectId: "p", title: "Original", mainAgentId: "agent:1", parentWorkerSessionId: null,
    providerId: null, referenceFingerprint: null };
  const intent = { version: 1, request: { ...definition, eventId: "event" }, runtime: { serviceTier: "priority" } };
  db.run(`INSERT INTO logical_sessions(logical_session_id,session_kind,project_id,title,role_id,priority,
      creation_intent_json,creation_intent_fingerprint,created_at,updated_at)
    VALUES('session:root','worker','p','Renamed','agent:1','urgent',?,?,'then','now')`,
    [JSON.stringify({ ...intent, request: { ...intent.request, priority: "urgent" } }), "old"]);
  db.run(`INSERT INTO sessions(id,title,agent,agent_id,provider,status,project_id,session_kind,created_at,updated_at)
      VALUES('session:root','Renamed','One','agent:1','test','idle','p','worker','then','now');
    INSERT INTO session_items(session_id,id,turn_id,turn_status,type,title,text,created_at)
      VALUES('session:root','answer','turn','completed','agentMessage','','Keep priority: high','then');
    INSERT INTO logical_sessions(logical_session_id,session_kind,project_id,title,role_id,
      parent_logical_session_id,priority,created_at,updated_at)
      VALUES('session:child','worker','p','Child','agent:1','session:root','low','then','now');
    INSERT INTO session_coordination_dispatches(dispatch_id,source_session_id,parent_worker_session_id,
      source_role_id,idempotency_key,request_json,runtime_json,mode_at_admission,created_at,updated_at)
      VALUES('d','session:root','session:root','agent:1','key',
        '{"creation":{"title":"Child","priority":"high","roleId":"agent:1"},"text":"priority","action":"create"}',
        '{}',0,'then','now')`);
  const fork = { requestId: "old_fork", itemId: "answer", sourceBindingId: "binding", title: "Fork", actorId: "user:local-macos" };
  db.run(`INSERT INTO session_fork_operations(request_id,fingerprint,source_session_id,source_binding_id,source_item_id,
    state,input_json,created_at) VALUES('old_fork','old','session:root','binding','answer','creating',?,'then')`,
    [JSON.stringify({ ...fork, priority: "high" })]);
  const before = db.get("SELECT * FROM logical_sessions WHERE logical_session_id='session:root'");
  const broken = steps.map(step => step.version === 51 ? { ...step, verify: () => false } : step);
  assert.throws(() => upgrade(db, broken), /Migration v51/);
  assert.equal(db.get("PRAGMA user_version").user_version, 50);
  assert.deepEqual(db.get("SELECT * FROM logical_sessions WHERE logical_session_id='session:root'"), before);
  assert.equal(upgrade(db), true);
  assertFinalSchema(db);
  const { priority, creation_intent_json, creation_intent_fingerprint, ...rest } = before;
  assert.deepEqual(db.get("SELECT * FROM logical_sessions WHERE logical_session_id='session:root'"),
    { ...rest, creation_intent_json: JSON.stringify(intent), creation_intent_fingerprint: hash(definition) });
  assert.equal(db.get("SELECT parent_logical_session_id FROM logical_sessions WHERE title='Child'").parent_logical_session_id, "session:root");
  assert.equal(db.get("SELECT text FROM session_items").text, "Keep priority: high");
  assert.deepEqual(JSON.parse(db.get("SELECT request_json FROM session_coordination_dispatches").request_json),
    { creation: { title: "Child", roleId: "agent:1" }, text: "priority", action: "create" });
  assert.deepEqual(db.get("SELECT input_json,fingerprint FROM session_fork_operations"),
    { input_json: JSON.stringify(fork), fingerprint: hash(["session:root","old_fork","answer","binding","Fork"]) });
  const revision = db.get("SELECT revision FROM state_sync_clock").revision;
  db.run("UPDATE logical_sessions SET title='Changed' WHERE logical_session_id='session:root'");
  assert.ok(db.get("SELECT 1 FROM state_change_log WHERE revision>? AND entity_type='workerSession' AND entity_id='session:root'", [revision]));
  assert.equal(upgrade(db), false);
});

test("a failed fresh install rolls back the schema and user_version together before retry", t => {
  const db = emptyDatabase(t);
  const run = db.run.bind(db);
  db.run = (sql, ...args) => {
    const result = run(sql, ...args);
    if (sql === "PRAGMA user_version = 49") throw new Error("interrupted after setting v49");
    return result;
  };
  assert.throws(() => upgrade(db), /interrupted after setting v49/);
  db.run = run;
  assert.equal(db.get("PRAGMA user_version").user_version, 0);
  assert.equal(db.get("SELECT 1 FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' LIMIT 1"), null);
  assert.equal(upgrade(db), true);
  assertFinalSchema(db);
});

test("v48 signed sandbox receipt survives cutover and only its logical owner can allocate startup", async t => {
  const db = await v48(t);
  db.run(`INSERT INTO tasks(id,project_id,main_agent_id,created_at,updated_at) VALUES('old','p','agent:1','then','now');
    INSERT INTO git_repositories(repository_id,workspace_id,common_git_dir,discovered_at,last_validated_at)
      VALUES('repo','ws','/repo/.git','then','now')`);
  addWorker(db, "old", "public:one", "logical:one");
  const sign = body => ({ ...body, receiptHash: createHash("sha256").update(canonicalJson(body)).digest("hex") });
  const body = { schemaVersion: 2, status: "ready", executionStrategy: "managedSandbox",
    executionSpaceId: "sandbox", startupOperationId: "sandbox", projectId: "p", taskId: "old",
    logicalSessionId: "logical:one", canonicalWorkingDirectory: "/sandbox" };
  db.run(`INSERT INTO execution_spaces(execution_space_id,project_id,task_id,session_id,logical_session_id,
    workspace_id,strategy,status,root_path,idempotency_key,request_fingerprint,receipt_json,created_at,updated_at)
    VALUES('sandbox','p','old','public:one','logical:one','ws','managedSandbox','ready','/sandbox',
      'key','fingerprint',?,'then','now')`, [JSON.stringify(sign({ ...body, taskId: "foreign" }))]);
  assert.throws(() => upgrade(db), /STARTUP_SCOPE/);
  assert.equal(db.get("PRAGMA user_version").user_version,48);
  const bytes = JSON.stringify(sign(body));
  db.run("UPDATE execution_spaces SET receipt_json=?", [bytes]);
  upgrade(db);
  assertFinalSchema(db);
  const row = db.get("SELECT worker_session_id,session_id,receipt_json FROM execution_spaces");
  assert.deepEqual(row, { worker_session_id: "logical:one", session_id: "public:one", receipt_json: bytes });
  const task = db.get("SELECT *,logical_session_id AS id FROM logical_sessions WHERE logical_session_id='logical:one'");
  const session = { id: row.session_id, sessionKind: "worker", projectId: "p",
    workerSessionId: task.id, logicalSessionId: task.id, external: { cwd: "/sandbox" } };
  const context = startupReceipt => buildProjectSessionContext({ task, session, startupReceipt });
  const receipt = JSON.parse(row.receipt_json);
  assert.ok(verifyStartupReceipt(receipt));
  assert.match(context(receipt).prompt, /worker_session_id="logical:one"/);
  for (const invalid of [{ ...receipt, taskId: "tampered" }, sign({ ...body, workerSessionId: task.id }),
    sign({ ...body, logicalSessionId: row.session_id }), sign({ ...body, canonicalWorkingDirectory: "/foreign" })]) {
    assert.throws(() => context(invalid), { code: "PROJECT_SESSION_STARTUP_RECEIPT_MISMATCH" });
  }
  const allocate = id => db.run(startupAllocationSql, ["op", "p", id, "agent:1", "test", "repo",
    "user:local-macos", "startup", "hash", "Title", "model", "high", "priority", null, "prompt", 1,
    "lease", "later", "correlation", "then", "now"]);
  for (const wrong of ["old", row.session_id]) assert.throws(() => allocate(wrong), /FOREIGN KEY/i);
  allocate(task.id);
  assert.deepEqual(db.get(`SELECT worker_session_id,requested_service_tier,requested_permissions_json,source_session_id,initial_prompt,state
    FROM project_session_startup_operations`), { worker_session_id: task.id, requested_service_tier: "priority", requested_permissions_json: null,
    source_session_id: "user:local-macos", initial_prompt: "prompt", state: "allocated" });
  assert.equal(upgrade(db), false);
  assert.equal(db.get("SELECT receipt_json FROM execution_spaces").receipt_json, bytes);
});

test("v48 inventory preserves 342 owners, 283 reservations, three main/shadow pairs and unlinked history", async t => {
  const db = await v48(t);
  const prior = db.all("SELECT * FROM data_migrations ORDER BY migration_id");
  db.run(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<342)
    INSERT INTO tasks(id,project_id,main_agent_id,created_at,updated_at,current_session_id,resource_version,
      parent_task_id,source_task_id,archived,priority,auto_reclaim_on_completion)
    SELECT 't'||n,'p','agent:1','then','now',CASE WHEN n<=59 THEN 's'||n END,9,
      CASE WHEN n IN (2,60) THEN 't1' END,CASE WHEN n=60 THEN 't2' END,n=61,'high',n=60
      FROM seq ORDER BY n;
    INSERT INTO task_start_title_inputs SELECT id,'Reserved '||id FROM tasks WHERE current_session_id IS NULL`);
  for (let i=1;i<=59;i++) addWorker(db,"t"+i,"s"+i,"l"+i);
  for (let i=1;i<=3;i++) {
    addWorker(db,"t"+i,"shadow"+i,"delegate"+i);
    if (i===3) db.run(`INSERT INTO coordination_requests(request_id,main_session_id,parent_task_id,message_id,
      shadow_session_id,created_at,updated_at) VALUES('r','l3','t3','msg','delegate3','then','now')`);
    else db.run(`INSERT INTO coordination_shadow_sessions(main_session_id,parent_task_id,shadow_session_id,
      scope_json,created_at,updated_at) VALUES(?,?,?,'{}','then','now')`, ["l"+i,"t"+i,"delegate"+i]);
  }
  db.run(`UPDATE logical_sessions SET title='Owner title',role_id='agent:2',priority='low',archived=1,
      ownership_revision=12 WHERE logical_session_id='l1';
    UPDATE logical_sessions SET parent_logical_session_id='l1' WHERE logical_session_id='l2';
    INSERT INTO sessions(id,title,agent,provider,status,session_kind,project_id,created_at,updated_at)
      VALUES('history','Retained','One','test','idle','legacy','removed-project','then','now');
    INSERT INTO logical_sessions(logical_session_id,legacy_session_id,created_at,updated_at)
      VALUES('lh','history','then','now');
    INSERT INTO provider_thread_bindings(provider_thread_id,binding_id,provider_id,provider_session_id,
      logical_session_id,bound_cwd,state,created_at,updated_at)
      VALUES('thread','binding','test','native','l1','/old','active','then','now');
    UPDATE logical_sessions SET active_thread_id='thread' WHERE logical_session_id='l1';
    INSERT INTO session_items(rowid,id,session_id,turn_id,turn_status,type,title,text,created_at)
      VALUES(17,'same','s1','turn','completed','userMessage','','original','then'),
      (20001,'same','shadow1','turn','completed','userMessage','','private','then'),
      (32005,'answer','s1','turn','completed','agentMessage','','response','then');
    INSERT INTO session_events(id,event_id,session_id,sequence,type,payload_json,created_at)
      VALUES(37,'event','s1',11,'test','{"taskId":"unchanged"}','then'),
      (92,'orphan','removed',1,'test','{}','then');
    INSERT INTO task_dependencies VALUES('t60','t2','requires');
    INSERT INTO task_file_references(reference_id,project_id,task_id,canonical_path,workspace_root,display_name,
      relation,byte_length,modified_at,authorized_by_actor_id,authorized_by_session_id,authorized_at)
      VALUES('file','p','t60','/ws/src','/ws','src','handoff',123,'then','user','s1','then');
    INSERT INTO memories(id,owner_type,owner_id,task_id,kind,content,created_at,updated_at)
      VALUES('memory','task','t60','t60','fact','retained','then','now');
    INSERT INTO execution_spaces(execution_space_id,project_id,task_id,workspace_id,strategy,status,
      idempotency_key,request_fingerprint,created_at,updated_at)
      VALUES('space','p','t60','ws','managedSandbox','prepareFailed','key','original','then','now');
    INSERT INTO task_delivery_worktrees(task_id,repository_id,worktree_id,startup_operation_id,binding_revision,
      base_worktree_id,base_commit_oid,base_tree_oid,created_at,updated_at)
      VALUES('t62','repo','occupied','allocation',7,'main','commit','tree','then','now');
    INSERT INTO coordination_progress_batches(batch_id,parent_task_id,source_session_id,source_turn_id,created_at,snapshot_json)
      VALUES('batch','t1','l1','turn','now','{"children":[{"taskId":"t60"}]}');
    INSERT INTO task_creation_origins(task_id,origin_type,creator_session_id,creation_context_task_id,created_at)
      VALUES('t60','session','l1','t1','then');
    INSERT INTO task_summary_jobs(task_id,requested_at) VALUES('t60','then');
    INSERT INTO task_summary_versions(task_id,generation,operation_id,basis_hash,content_hash,content_json,created_at)
      VALUES('t60',1,'op','basis','digest','{}','then');
    INSERT INTO session_fork_operations(request_id,fingerprint,source_session_id,source_binding_id,source_item_id,
      target_task_id,state,input_json,created_at) VALUES('fork','hash','s1','binding','same','t60','creating','{}','then');
    INSERT INTO execution_checklist_plans VALUES('plan','t1','l1','instruction',
      '{"taskId":"t1","steps":[{"assignment":{"taskId":"t60"}}]}','now');
    INSERT INTO execution_checklists VALUES('t1','l1','plan','now');
    INSERT INTO verification_budgets(instruction_id,task_id,session_id,limit_count,created_at)
      VALUES('instruction','t1','l1',3,'then');
    INSERT INTO verification_budget_charges(instruction_id,execution_id,status,created_at,executor_task_id)
      VALUES('instruction','run','completed','then','t60');`);
  const sessions = () => db.all("SELECT id FROM sessions ORDER BY id");
  const existingIds = sessions();
  const revisions = db.all("SELECT * FROM session_timeline_revisions ORDER BY session_id");
  assert.equal(upgrade(db),true);
  assertFinalSchema(db);
  assert.deepEqual(sessions(), existingIds);
  assert.deepEqual(db.all("SELECT * FROM data_migrations ORDER BY migration_id"),prior);
  assert.equal(db.get("SELECT count(*) n FROM logical_sessions WHERE session_kind='worker'").n,345);
  assert.equal(db.get("SELECT count(*) n FROM logical_sessions WHERE legacy_session_id IS NULL").n,283);
  const root = db.get("SELECT * FROM logical_sessions WHERE logical_session_id='l1'");
  assert.deepEqual([root.legacy_session_id,root.title,root.role_id,root.ownership_revision,root.archived,
    root.active_thread_id],["s1","Owner title","agent:2",12,1,"thread"]);
  assert.equal(db.get("SELECT provider_session_id FROM provider_thread_bindings").provider_session_id,"native");
  assert.deepEqual(db.get("SELECT project_id,legacy_session_id,session_kind FROM logical_sessions WHERE logical_session_id='lh'"),
    {project_id:"removed-project",legacy_session_id:"history",session_kind:"legacy"});
  assert.equal(db.get("SELECT 1 FROM projects WHERE id='removed-project'"), null);
  assert.throws(() => db.run("UPDATE sessions SET project_id='p' WHERE id='history'"), /SESSION_OWNER_CHANGED/);
  assert.equal(db.get("SELECT parent_logical_session_id FROM logical_sessions WHERE logical_session_id='l2'").parent_logical_session_id,"l1");
  assert.equal(db.get("SELECT count(*) n FROM logical_sessions WHERE logical_session_id GLOB 'delegate*' AND parent_logical_session_id IS NOT NULL").n,0);
  assert.equal(db.get("SELECT parent_worker_session_id FROM coordination_shadow_sessions WHERE shadow_session_id='delegate1'").parent_worker_session_id,"l1");
  assert.equal(db.get("SELECT parent_worker_session_id FROM coordination_requests").parent_worker_session_id,"l3");
  assert.throws(()=>db.run("UPDATE logical_sessions SET parent_logical_session_id='delegate1' WHERE logical_session_id='l2'"),
    /SESSION_PARENT_PROJECT_MISMATCH/);
  const reserved = db.get("SELECT * FROM logical_sessions WHERE title='Reserved t60'");
  assert.match(reserved.logical_session_id,/^session:[a-f0-9-]{36}$/);
  assert.deepEqual([reserved.parent_logical_session_id,reserved.source_worker_session_id,reserved.ownership_revision,
    reserved.role_id,reserved.auto_reclaim_on_completion],["l1","l2",9,"agent:1",1]);
  assert.equal(db.get("SELECT archived FROM logical_sessions WHERE title='Reserved t61'").archived,1);
  const occupied = () => db.get(`SELECT w.*,l.title,l.legacy_session_id FROM session_delivery_worktrees w
    JOIN logical_sessions l ON l.logical_session_id=w.worker_session_id WHERE w.worktree_id='occupied'`);
  const allocation = occupied();
  assert.match(allocation.worker_session_id, /^session:/);
  assert.deepEqual(allocation, {worker_session_id:allocation.worker_session_id, title:"Reserved t62", legacy_session_id:null,
    repository_id:"repo",worktree_id:"occupied",startup_operation_id:"allocation",binding_revision:7,
    base_worktree_id:"main",base_commit_oid:"commit",base_tree_oid:"tree",created_at:"then",updated_at:"now"});
  assert.throws(() => db.run(`INSERT INTO session_delivery_worktrees
    (worker_session_id,repository_id,worktree_id,startup_operation_id,created_at,updated_at)
    VALUES('l2','repo','occupied','other','now','now')`), /UNIQUE constraint failed.*worktree_id/);
  const id = reserved.logical_session_id;
  assert.deepEqual(db.get("SELECT worker_session_id,target_worker_session_id FROM session_dependencies"),
    {worker_session_id:id,target_worker_session_id:"l2"});
  assert.equal(db.get("SELECT creation_context_worker_session_id FROM session_creation_origins").creation_context_worker_session_id,"l1");
  assert.equal(db.get("SELECT worker_session_id FROM session_file_references WHERE byte_length=123").worker_session_id,id);
  assert.deepEqual(db.get("SELECT worker_session_id,owner_id,owner_type FROM memories"),
    {worker_session_id:id,owner_id:id,owner_type:"workerSession"});
  assert.equal(db.get("SELECT worker_session_id FROM execution_spaces WHERE status='prepareFailed'").worker_session_id,id);
  assert.deepEqual(db.get(`SELECT parent_worker_session_id AS parent,
    json_extract(snapshot_json,'$.children[0].workerSessionId') AS child FROM coordination_progress_batches`),
    {parent:"l1",child:id});
  for (const name of ["session_summary_jobs","session_summary_versions"])
    assert.equal(db.get(`SELECT worker_session_id FROM ${name}`).worker_session_id,id);
  assert.equal(db.get("SELECT target_session_id FROM session_fork_operations").target_session_id,id);
  assert.equal(db.get("SELECT executor_worker_session_id FROM verification_budget_charges").executor_worker_session_id,id);
  assert.deepEqual(JSON.parse(db.get("SELECT body_json FROM execution_checklist_plans").body_json),
    {workerSessionId:"l1",steps:[{assignment:{workerSessionId:id}}]});
  assert.deepEqual(db.all("SELECT rowid,id,logical_session_id,text FROM session_items ORDER BY rowid"),[
    {rowid:17,id:"same",logical_session_id:"l1",text:"original"},
    {rowid:20001,id:"same",logical_session_id:"delegate1",text:"private"},
    {rowid:32005,id:"answer",logical_session_id:"l1",text:"response"}]);
  assert.deepEqual(db.all("SELECT id FROM session_items WHERE session_id='s1' AND rowid>? ORDER BY rowid", [17]), [{id:"answer"}]);
  assert.deepEqual(db.all("SELECT * FROM session_timeline_revisions ORDER BY session_id"),revisions);
  assert.deepEqual(db.all("SELECT id,sequence,logical_session_id,payload_json FROM session_events ORDER BY id"),[
    {id:37,sequence:11,logical_session_id:"l1",payload_json:'{"taskId":"unchanged"}'},
    {id:92,sequence:1,logical_session_id:null,payload_json:"{}"}]);
  assert.equal(inspectSessionOwnershipCutover(db.database).ready,true);
  const fresh = emptyDatabase(t);
  upgrade(fresh);
  assert.deepEqual(schemaDifferences(snapshotSchema(fresh.database),snapshotSchema(db.database)),[]);
  assert.equal(upgrade(db),false);
  assert.deepEqual(occupied(), allocation);
  assert.deepEqual(sessions(), existingIds);
});

test("v49 retires only empty legacy collaboration tables and preserves the operation queue", t => {
  const db = emptyDatabase(t);
  db.run(`CREATE TABLE collaboration_requests(task_id TEXT PRIMARY KEY, source_task_id TEXT REFERENCES tasks(id));
    CREATE TABLE collaboration_deliveries(delivery_id TEXT PRIMARY KEY, task_id TEXT REFERENCES collaboration_requests(task_id));
    CREATE TABLE task_summary_authorizations(task_id TEXT PRIMARY KEY REFERENCES tasks(id), confirmed_at TEXT NOT NULL)`);
  db.run(baselineSql().replace(
    "delivery_id TEXT,\n        channel_delivery_id TEXT,",
    "delivery_id TEXT REFERENCES collaboration_deliveries(delivery_id), channel_delivery_id TEXT,"));
  db.run("PRAGMA user_version=45");
  upgrade(db, loadMigrationSteps().filter(step => step.version <= 48));
  db.run(projectSeed);
  db.run(`INSERT INTO tasks(id,project_id,created_at,updated_at) VALUES('t','p','then','now');
    INSERT INTO task_summary_authorizations VALUES('t','then');
    INSERT INTO collaboration_requests VALUES('request','t');
    INSERT INTO agent_operations(rowid,task_id,agent_id,session_id,kind,priority,text,created_at,updated_at)
      VALUES(51,'op','agent:1','s','user',5,'pending','then','now');
    INSERT INTO agent_operation_claims VALUES('op','claim','now')`);
  assert.throws(() => upgrade(db), /LEGACY_DATA: task_summary_authorizations/);
  assert.equal(db.get("SELECT confirmed_at FROM task_summary_authorizations").confirmed_at, "then");
  db.run("DELETE FROM task_summary_authorizations");
  assert.throws(() => upgrade(db), /LEGACY_DATA: collaboration_requests/);
  assert.equal(db.get("PRAGMA user_version").user_version, 48);
  db.run("DELETE FROM collaboration_requests");
  assert.equal(db.get("SELECT [table] FROM pragma_foreign_key_list('agent_operations') WHERE [from]='delivery_id'").table,
    "collaboration_deliveries");
  upgrade(db);
  assertFinalSchema(db);
  assert.equal(db.get("SELECT 1 FROM sqlite_schema WHERE name IN ('collaboration_deliveries','collaboration_requests')"), null);
  assert.equal(db.get("SELECT 1 FROM pragma_foreign_key_list('agent_operations') WHERE [from]='delivery_id'"), null);
  assert.deepEqual(db.get("SELECT rowid,operation_id,status,text FROM agent_operations"),
    {rowid:51,operation_id:"op",status:"queued",text:"pending"});
  assert.equal(db.get("SELECT operation_id FROM agent_operation_claims").operation_id, "op");
  const fresh = emptyDatabase(t);
  upgrade(fresh);
  assert.deepEqual(schemaDifferences(snapshotSchema(fresh.database),snapshotSchema(db.database)), []);
});

test("reservation, agent operations and automations retain distinct meanings even with identical old keys", async t => {
  const db = await v48(t);
  db.run("INSERT INTO tasks(id,project_id,created_at,updated_at) VALUES('shared','p','then','now')");
  addWorker(db,"shared","session:pending",null);
  db.run(`INSERT INTO task_start_sessions VALUES('shared','session:pending');
    INSERT INTO agent_operations(task_id,agent_id,session_id,kind,priority,text,created_at,updated_at,source_json)
      VALUES('shared','agent:1','session:pending','user',10,'pending','now','now',
        '{"type":"scheduled_session_task","taskId":"shared","scheduledTaskId":"shared"}');
    INSERT INTO agent_operation_claims VALUES('shared','claim','now');
    INSERT INTO event_outbox(outbox_id,topic,event_type,payload_json,created_at)
      VALUES('wake:shared','coordination-effects:v1','runtime.work_event',
        '{"phase":"pending","input":{"type":"AgentWorkCompleted","work":{"taskId":"shared","sessionId":"session:pending",
          "source":{"type":"scheduled_session_task","taskId":"shared"},"text":"taskId:shared"}}}','now');
    INSERT INTO session_items(id,session_id,turn_id,turn_status,type,title,text,created_at,queue_visibility)
      VALUES('shared','session:pending','turn','started','userMessage','','pending','now',1);
    INSERT INTO scheduled_session_tasks(task_id,logical_session_id,message_json,schedule_type,timezone,
      environment,created_at,updated_at) VALUES('shared','session:pending','{}','once','UTC','development','now','now');
    INSERT INTO scheduled_session_runs(run_id,task_id,run_key,scheduled_for,trigger_kind,trigger_reason,status,
      agent_task_id,created_at,updated_at) VALUES('run','shared','key','then','scheduled','due','queued','shared','now','now');
    INSERT INTO scheduled_session_events(event_id,task_id,run_id,sequence,type,environment,created_at)
      VALUES('event','shared','run',1,'queued','development','now');
    CREATE TABLE observation_turn_executions(turn_execution_id TEXT PRIMARY KEY,task_id TEXT);
    INSERT INTO observation_turn_executions VALUES('e','shared')`);
  upgrade(db);
  assertFinalSchema(db);
  assert.deepEqual(db.get("SELECT logical_session_id,legacy_session_id FROM logical_sessions"),
    {logical_session_id:"session:pending",legacy_session_id:"session:pending"});
  for (const table of ["agent_operations","agent_operation_claims","pending_user_messages"])
    assert.equal(db.get(`SELECT operation_id FROM ${table}`).operation_id,"shared");
  for (const table of ["session_automations","scheduled_session_runs","scheduled_session_events"])
    assert.equal(db.get(`SELECT automation_id FROM ${table}`).automation_id,"shared");
  assert.equal(db.get("SELECT agent_operation_id FROM scheduled_session_runs").agent_operation_id,"shared");
  assert.deepEqual(JSON.parse(db.get("SELECT source_json FROM agent_operations").source_json),
    {type:"scheduled_session_task",automationId:"shared"});
  const effect = db.get("SELECT payload_json FROM coordination_effect_queue WHERE outbox_id='wake:shared'");
  assert.deepEqual(JSON.parse(effect.payload_json).input.work, { operationId: "shared", sessionId: "session:pending",
    source: { type: "scheduled_session_task", automationId: "shared" }, text: "taskId:shared" });
  assert.equal(db.get("SELECT worker_session_id FROM observation_turn_executions").worker_session_id,"session:pending");
  db.run("UPDATE agent_operations SET status='failed' WHERE operation_id='shared'");
  assert.equal(db.get("SELECT * FROM pending_user_messages"),null);
});

async function deliveryFixture(t) {
  const db = await v48(t);
  db.run(`INSERT INTO tasks(id,project_id,parent_task_id,created_at,updated_at)
    VALUES('old:p','p',NULL,'then','now'),('old:c','p','old:p','then','now')`);
  addWorker(db,"old:p","public:p","logical:p");
  addWorker(db,"old:c","public:c","logical:c");
  const snapshot = { taskId:"old:c",parentTaskId:"old:p",projectId:"p",taskRevision:3,
    artifacts:[{artifactId:"file",boundTaskId:"old:c",boundSessionId:null,currentVersion:2}],
    git:{headOid:"head"},sessionIds:["public:c"] };
  function add(operation, approval, actor, state = "completed", purpose = "deliver_and_reclaim") {
    db.run(`INSERT INTO child_task_delivery_operations(operation_id,child_task_id,parent_task_id,project_id,
      approval_operation_id,snapshot_json,actor_json,progress_json,state,created_at,updated_at)
      VALUES(?,'old:c','old:p','p',?,?,?,?,?,'then','now')`,
      [operation, approval, JSON.stringify(snapshot), JSON.stringify(actor), JSON.stringify({purpose}), state]);
  }
  return {db,snapshot,add};
}

test("v49 retains delivery consent, exact approval keys and the distinct shadow actor", async t => {
  const {db,snapshot,add} = await deliveryFixture(t);
  const user = {type:"user",id:"user:local-macos"};
  addWorker(db,"old:p","public:shadow","logical:shadow");
  db.run(`INSERT INTO coordination_shadow_sessions(main_session_id,parent_task_id,shadow_session_id,scope_json,created_at,updated_at)
      VALUES('logical:p','old:p','logical:shadow','{}','then','now');
    INSERT INTO coordination_shadow_reports(report_id,main_session_id,shadow_session_id,source_turn_id,
      requirement_revision,body,created_at) VALUES('report:1','logical:p','logical:shadow','turn',3,'accepted','then');
    INSERT INTO coordination_shadow_reclamation(task_id,main_session_id,shadow_session_id,report_id,phase,
      recovery_json,created_at,updated_at) VALUES('old:c','logical:p','logical:shadow','report:1','delivery','{}','then','now')`);
  const details = { purpose:"child_delivery",actor:user,childDelivery:snapshot };
  db.run(`INSERT INTO task_completion_intents(receipt_id,token_hash,task_id,project_id,source_type,
    request_id,nonce,issued_at,expires_at,consumed_operation_id,consumed_at,metadata_json)
    VALUES('intent','hash','old:c','p','direct_macos_ui_action','request','nonce','then','later','approval','now',?)`,
    [JSON.stringify({...details,displayedTaskId:"old:c"})]);
  db.run(`INSERT INTO task_completion_operations(operation_id,task_id,project_id,result,source_type,
    ui_receipt_id,call_surface,request_id,idempotency_key,nonce,details_json,created_at)
    VALUES('approval','old:c','p','succeeded','direct_macos_ui_action','intent','ui','request','key:old:c','nonce',?,'now')`,
    [JSON.stringify(details)]);
  add("user","approval",user);
  add("native","native-reclamation:old:c:after:prior:old:c",user);
  add("dispatch","dispatch:old:c",user);
  add("self","child-deliver:logical:c:old:c:key:old:c",{type:"child_session",id:"logical:c"},"completed","deliver_only");
  add("shadow","report:1:old:c",{type:"shadow_session",id:"logical:shadow"},"running");
  upgrade(db);
  assertFinalSchema(db);
  const rows = db.all("SELECT operation_id,approval_operation_id FROM child_session_delivery_operations ORDER BY rowid");
  assert.deepEqual(rows.map(row=>[row.operation_id,row.approval_operation_id]),[
    ["user","approval"],["native","native-reclamation:logical:c:after:prior:old:c"],["dispatch","dispatch:old:c"],
    ["self","child-deliver:logical:c:logical:c:key:old:c"],["shadow","report:1:logical:c"]
  ]);
  const approval = db.get(`SELECT o.details_json,i.metadata_json,i.token_hash,i.nonce,o.idempotency_key,o.result
    FROM child_session_delivery_operations d JOIN session_completion_operations o
      ON d.approval_operation_id=o.operation_id AND d.child_worker_session_id=o.worker_session_id
    JOIN session_completion_intents i ON o.ui_receipt_id=i.receipt_id AND i.consumed_operation_id=o.operation_id
      AND i.worker_session_id=o.worker_session_id WHERE d.operation_id='user'`);
  assert.deepEqual([approval.token_hash,approval.nonce,approval.idempotency_key,approval.result],["hash","nonce","key:old:c","succeeded"]);
  const updated = JSON.parse(approval.details_json).childDelivery;
  assert.deepEqual(updated,{workerSessionId:"logical:c",parentWorkerSessionId:"logical:p",projectId:"p",taskRevision:3,
    artifacts:[{artifactId:"file",boundSessionId:"public:c",currentVersion:2}],git:snapshot.git,sessionIds:snapshot.sessionIds});
  assert.deepEqual(JSON.parse(approval.metadata_json).childDelivery,updated);
  assert.equal(JSON.parse(approval.metadata_json).displayedWorkerSessionId,"logical:c");
  assert.throws(()=>db.run("UPDATE session_completion_operations SET details_json='{}'"),/AUDIT_IMMUTABLE/);
  assert.deepEqual(db.get(`SELECT r.shadow_session_id,r.main_session_id FROM coordination_shadow_reclamation r
    JOIN child_session_delivery_operations d ON d.child_worker_session_id=r.worker_session_id
      AND d.approval_operation_id=r.report_id||':'||r.worker_session_id
      AND json_extract(d.actor_json,'$.id')=r.shadow_session_id WHERE d.operation_id='shadow'`),
    {shadow_session_id:"logical:shadow",main_session_id:"logical:p"});
});

test("duplicate approval after identity conversion rolls back delivery, claims and trigger targets", async t => {
  const {db,add} = await deliveryFixture(t);
  add("pending","child-deliver:logical:p:old:c:key",{type:"parent_session",id:"logical:p"},"waiting","deliver_only");
  add("existing","child-deliver:logical:p:logical:c:key",{type:"user",id:"user:local-macos"});
  db.run("INSERT INTO worktree_cleanup_claims VALUES('repo','tree','pending')");
  assert.throws(()=>upgrade(db),/UNIQUE.*approval_operation_id/);
  assert.equal(db.get("PRAGMA user_version").user_version,48);
  assert.equal(db.get("PRAGMA foreign_keys").foreign_keys,1);
  assert.equal(db.get("SELECT approval_operation_id FROM child_task_delivery_operations WHERE operation_id='pending'").approval_operation_id,
    "child-deliver:logical:p:old:c:key");
  assert.equal(db.get("SELECT tbl_name FROM sqlite_schema WHERE name='cleanup_claim_release'").tbl_name,"child_task_delivery_operations");
  assert.equal(db.get("SELECT operation_id FROM worktree_cleanup_claims").operation_id,"pending");
  assert.equal(db.get("SELECT 1 FROM sqlite_schema WHERE name='child_session_delivery_operations'"),null);
  assert.deepEqual(db.all("PRAGMA foreign_key_check"),[]);
});

test("a current pointer cannot disambiguate two ordinary owners, even when one has retired", async t => {
  const db = await v48(t);
  db.run("INSERT INTO tasks(id,project_id,created_at,updated_at,current_session_id) VALUES('t','p','then','now','s1')");
  addWorker(db,"t","s1","l1");
  addWorker(db,"t","s2","l2");
  db.run("UPDATE sessions SET deleted_at='then' WHERE id='s2'");
  assert.throws(()=>upgrade(db),/MULTIPLE_WORKERS/);
  assert.equal(db.get("PRAGMA user_version").user_version,48);
  assert.equal(db.get("SELECT count(*) n FROM sessions").n,2);
  assert.equal(db.get("PRAGMA foreign_keys").foreign_keys,1);
});

test("a missing historical project or conflicting owner cannot redirect a projection to the current project", async t => {
  const db = await v48(t);
  db.run(`INSERT INTO tasks(id,project_id,created_at,updated_at)
    VALUES('first','p','then','now'),('second','p','then','now')`);
  addWorker(db,"first","public:worker","logical:worker");
  for (const [project, owner, reason] of [["removed","first",/PROJECT_CONFLICT/], ["p","second",/OWNER_CONFLICT/]]) {
    db.run("UPDATE logical_sessions SET project_id=?,historical_task_id=? WHERE logical_session_id='logical:worker'",[project,owner]);
    assert.throws(() => upgrade(db),reason);
    assert.equal(db.get("PRAGMA user_version").user_version,48);
    assert.deepEqual(db.get("SELECT project_id,task_id FROM sessions WHERE id='public:worker'"),
      {project_id:"p",task_id:"first"});
    assert.deepEqual(db.get("SELECT project_id,historical_task_id FROM logical_sessions WHERE logical_session_id='logical:worker'"),
      {project_id:project,historical_task_id:owner});
    assert.equal(db.get("SELECT 1 FROM projects WHERE id='removed'"),null);
  }
});

test("an inconsistent item claim rolls back DDL, temporary maps and connection settings", async t => {
  const db = await v48(t);
  db.run("INSERT INTO tasks(id,project_id,created_at,updated_at) VALUES('t','p','then','now')");
  addWorker(db,"t","s","logical:s");
  db.run(`INSERT INTO session_items(rowid,id,session_id,turn_id,turn_status,type,title,text,created_at,logical_session_id)
    VALUES(45,'item','s','turn','completed','userMessage','','keep','now','wrong');
    INSERT INTO task_summary_jobs(task_id,requested_at) VALUES('t','now');
    PRAGMA legacy_alter_table=OFF`);
  const before = snapshotSchema(db.database);
  assert.throws(()=>upgrade(db),/TIMELINE_CONFLICT/);
  assert.equal(db.get("PRAGMA user_version").user_version,48);
  assert.equal(db.get("PRAGMA foreign_keys").foreign_keys,1);
  assert.equal(db.get("PRAGMA legacy_alter_table").legacy_alter_table,0);
  assert.deepEqual(schemaDifferences(before,snapshotSchema(db.database)),[]);
  assert.equal(db.get("SELECT task_id FROM task_summary_jobs").task_id,"t");
  assert.equal(db.get("SELECT rowid FROM session_items WHERE logical_session_id='wrong'").rowid,45);
  assert.deepEqual(db.all("SELECT name FROM sqlite_temp_schema WHERE name GLOB 'v49_*'"),[]);
  db.run("UPDATE session_items SET logical_session_id=NULL");
  assert.equal(upgrade(db),true);
  assertFinalSchema(db);
});

test("v49 retires legacy history atomically and retries from user_version after a late foreign key failure", async t => {
  const db = await v48(t);
  // Even incomplete bookkeeping left by older builds is irrelevant to the upgrade.
  db.run(`CREATE TABLE schema_migration_history(
    version INTEGER PRIMARY KEY, migration_id TEXT NOT NULL UNIQUE, sha256 TEXT NOT NULL, applied_at TEXT NOT NULL);
    INSERT INTO schema_migration_history VALUES(48,'session-cleanup','legacy','then')`);
  const entries = loadMigrationSteps().map(step => step.version !== 49 ? step : {
    ...step, apply(connection, progress) {
      step.apply(connection, progress);
      connection.run("INSERT INTO session_summary_jobs(worker_session_id,requested_at) VALUES('missing','now')");
    }
  });
  assert.throws(()=>upgrade(db,entries),/FOREIGN_KEY/);
  assert.equal(db.get("PRAGMA user_version").user_version,48);
  assert.equal(db.get("PRAGMA foreign_keys").foreign_keys,1);
  assert.deepEqual(db.all("SELECT * FROM schema_migration_history"),
    [{version:48,migration_id:"session-cleanup",sha256:"legacy",applied_at:"then"}]);
  assert.ok(db.get("SELECT 1 FROM sqlite_schema WHERE name='tasks'"));
  assert.equal(upgrade(db),true);
  assertFinalSchema(db);
});

test("a retired startup placeholder preserves its failed deletion and the worktree needed for retry",async t=>{
  const db = await v48(t);
  db.run(`INSERT INTO tasks(id,project_id,main_agent_id,created_at,updated_at,creation_state,deletion_status,deletion_error)
    VALUES('pending','p','agent:1','then','now','failed','delete_failed','busy')`);
  addWorker(db,"pending","session:stopped",null,"Blocked");
  db.run(`INSERT INTO task_start_sessions VALUES('pending','session:stopped');
    UPDATE sessions SET status='failed',raw_json='{"awaitingStartupBinding":true}',deleted_at='then';
    INSERT INTO task_delivery_worktrees(task_id,repository_id,worktree_id,startup_operation_id,created_at,updated_at)
      VALUES('pending','repository','unremoved','startup','then','now');
    INSERT INTO task_deletion_operations(operation_id,task_id,idempotency_key,state,stage,input_json,created_at,updated_at)
      VALUES('delete','pending','retry','failed','worktree_removed',
        '{"reservation":{"taskId":"pending","sessionId":"session:stopped"}}','then','now')`);
  upgrade(db);
  assert.deepEqual(db.get(`SELECT l.logical_session_id,l.legacy_session_id,l.deletion_error,l.deletion_status,
      l.creation_state,s.deleted_at,d.worktree_id,o.state,o.idempotency_key
    FROM logical_sessions l JOIN sessions s ON s.id=l.legacy_session_id
    JOIN session_delivery_worktrees d ON d.worker_session_id=l.logical_session_id
    JOIN session_deletion_operations o ON o.worker_session_id=l.logical_session_id`),
    {logical_session_id:"session:stopped",legacy_session_id:"session:stopped",deletion_error:"busy",
      deletion_status:"delete_failed",creation_state:"failed",deleted_at:"then",worktree_id:"unremoved",
      state:"failed",idempotency_key:"retry"});
  assert.deepEqual(JSON.parse(db.get("SELECT input_json FROM session_deletion_operations").input_json).reservation,
    {workerSessionId:"session:stopped",sessionId:"session:stopped"});
  assertFinalSchema(db);
});

test("an established logical parent cannot be silently replaced by a different task edge",async t=>{
  const db = await v48(t);
  db.run(`INSERT INTO tasks(id,project_id,created_at,updated_at,parent_task_id)
    VALUES('one','p','then','now',NULL),('two','p','then','now',NULL),('child','p','then','now','one')`);
  for (const key of ["one","two","child"]) addWorker(db,key,"s:"+key,"l:"+key);
  db.run("UPDATE logical_sessions SET parent_logical_session_id='l:two' WHERE logical_session_id='l:child'");
  assert.throws(()=>upgrade(db),/PARENT_CONFLICT/);
  assert.equal(db.get("SELECT parent_task_id FROM tasks WHERE id='child'").parent_task_id,"one");
  assert.equal(db.get("SELECT parent_logical_session_id FROM logical_sessions WHERE logical_session_id='l:child'").parent_logical_session_id,"l:two");
  assert.equal(db.get("PRAGMA user_version").user_version,48);
});

for (const [migrated,reclaiming] of [[false,false],[true,false],[false,true]]) test(`worker erasure retires only the bound projection (${migrated ? "v48 alias" : reclaiming ? "workspace reclamation" : "new store"})`, async t=>{
  const db = migrated ? await v48(t) : emptyDatabase(t);
  const id = "session:owner", publicId = migrated ? "public:old" : id;
  if (migrated) {
    db.run("INSERT INTO tasks(id,project_id,created_at,updated_at) VALUES('t','p','then','now')");
    addWorker(db,"t",publicId,id);
    upgrade(db);
  } else {
    upgrade(db);
    db.run(projectSeed);
    db.run(`INSERT INTO logical_sessions(logical_session_id,session_kind,project_id,role_id,created_at,updated_at)
      VALUES(?,'worker','p','agent:1','then','now')`,[id]);
    db.run(`INSERT INTO sessions(id,session_kind,project_id,agent_id,agent,title,provider,status,created_at,updated_at)
      VALUES(?,'worker','p','agent:1','One','Test','test','idle','then','now')`,[id]);
  }
  db.run(`INSERT INTO logical_sessions(logical_session_id,session_kind,project_id,created_at,updated_at)
      VALUES('reserved','worker','p','then','now');
    INSERT INTO provider_thread_bindings(provider_thread_id,logical_session_id,binding_id,provider_id,provider_session_id,
      bound_cwd,state,created_at,updated_at) VALUES('thread','session:owner','binding','provider','native','/tmp','active','then','now');
    UPDATE logical_sessions SET active_thread_id='thread' WHERE logical_session_id='session:owner';
    INSERT INTO session_delivery_worktrees(worker_session_id,repository_id,worktree_id,startup_operation_id,created_at,updated_at)
      VALUES('session:owner','repo','worktree','startup','then','now')`);
  const transaction = fn => {
    db.run("BEGIN IMMEDIATE");
    try { const result=fn(); db.run("COMMIT"); return result; }
    catch (error) { db.run("ROLLBACK"); throw error; }
  };
  const store = {db, getDatabase:()=>db,selectOne:db.get.bind(db),runInTransaction:transaction,scheduleSave(){}};
  const repository = new SessionMutationRepository(store);
  const detach = "UPDATE logical_sessions SET deleted_at='now',active_thread_id=NULL,legacy_session_id=NULL WHERE logical_session_id='session:owner'";
  assert.throws(()=>db.run(detach),/PROJECTION_IMMUTABLE/);
  assert.throws(()=>transaction(()=>{
    db.run("UPDATE sessions SET deleted_at='now' WHERE id=?",[publicId]);
    db.run(detach);
  }),/PROJECTION_IMMUTABLE/);
  assert.equal(db.get("SELECT deleted_at FROM sessions").deleted_at,null);
  db.run(`CREATE TRIGGER abort_projection_release BEFORE UPDATE OF legacy_session_id ON logical_sessions
    WHEN NEW.legacy_session_id IS NULL BEGIN SELECT RAISE(ABORT,'injected release failure'); END`);
  assert.throws(()=>repository.deleteSession(publicId),/injected release failure/);
  assert.equal(db.get("SELECT state FROM provider_thread_bindings").state,"active");
  assert.equal(db.get("SELECT deleted_at FROM sessions").deleted_at,null);
  db.run("DROP TRIGGER abort_projection_release");
  if (reclaiming) db.run("UPDATE logical_sessions SET deletion_status='deleting' WHERE logical_session_id=?",[id]);
  assert.equal(repository.deleteSession(publicId,{deferItems:true}),true);
  assert.equal(repository.deleteSession(publicId),false);
  const owner = db.get("SELECT * FROM logical_sessions WHERE logical_session_id=?",[id]);
  if (reclaiming) {
    assert.equal(owner.legacy_session_id,publicId);
    assert.equal(owner.deleted_at,null);
  } else {
    assert.ok(owner.deleted_at);
    assert.equal(owner.legacy_session_id,null);
    assert.equal(owner.active_thread_id,null);
  }
  assert.equal(db.get("SELECT state FROM provider_thread_bindings").state,"invalid");
  if (!reclaiming) assert.throws(()=>db.run("UPDATE logical_sessions SET legacy_session_id=logical_session_id WHERE logical_session_id=?",[id]),
    /PROJECTION_IMMUTABLE/);
  const job = { sessionId:publicId, logicalSessionId:id, workerSessionId:id };
  let complete=false;
  for (let i=0;i<100 && !complete;i++) complete=transaction(()=>eraseSessionRowsPage(store,job));
  assert.equal(complete,true);
  assert.equal(db.get("SELECT * FROM sessions"),null);
  assert.equal(db.get("SELECT * FROM provider_thread_bindings"),null);
  const retired = db.get("SELECT * FROM logical_sessions WHERE logical_session_id=?",[id]);
  assert.ok(retired.deleted_at);
  assert.equal(retired.legacy_session_id,null);
  assert.equal(retired.archived,1);
  assert.equal(db.get("SELECT worker_session_id FROM session_delivery_worktrees").worker_session_id,id);
  assert.deepEqual(db.get("SELECT legacy_session_id,deleted_at FROM logical_sessions WHERE logical_session_id='reserved'"),
    {legacy_session_id:null,deleted_at:null});
  assert.deepEqual(db.all("PRAGMA foreign_key_check"),[]);
});
