import test from "node:test";
import assert from "node:assert/strict";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { clientProjectionFixture } from "./helpers/clientProjectionFixture.mjs";
import { ProjectApplicationService } from "../src/application/projectApplicationService.mjs";
import { readTaskHierarchyPage } from "../src/application/taskHierarchyService.mjs";
import { validateWorkerSessionInput } from "../src/domain/projectTaskValidation.mjs";
import { handleEntityHttpRequest } from "../src/application/entityHttpApi.mjs";
import { ClientDeviceGateway } from "../src/application/clientDeviceGateway.mjs";
import { ChildDeliveryApprovalService } from "../src/application/childDeliveryApprovalService.mjs";
import { readChildOutlineActivity } from "../src/store/repositories/childOutlineActivity.mjs";
import { classifyWorkerSessionDeliveryParticipation, startupHasNoDeliveryResources } from "../src/store/repositories/taskHierarchyRepository.mjs";

test("only a compensated child failure before parent-base capture proves no allocation",()=>{
  const operation={state:"failed_compensated",error_stage:"worktree_preparation",compensation_state:"completed",
    compensation_result_json:JSON.stringify({status:"completed",completedSteps:["task_claim_released"],failedStep:null})};
  assert.equal(startupHasNoDeliveryResources(operation,true),true);
  assert.equal(startupHasNoDeliveryResources(operation,false),false);
  for(const field of ["worktree_id","allocation_json","logical_session_id","legacy_session_id","provider_binding_id",
    "binding_generation","worktree_prepared_at","session_bound_at","provider_bound_at","ready_at","worktree_base_context_json"])
    assert.equal(startupHasNoDeliveryResources({...operation,[field]:"evidence"},true),false,field);
  for(const patch of [{state:"allocated"},{state:"failed_manual_cleanup"},{error_stage:"session_creation"},
    {compensation_state:"manual_required"},{compensation_result_json:"invalid"},{initial_turn_state:"accepted"}])
    assert.equal(startupHasNoDeliveryResources({...operation,...patch},true),false);
});

test("delivery classification excludes only fully observed empty failures",()=>{
  const empty={creation_state:"failed",evidence_complete:true};
  assert.equal(classifyWorkerSessionDeliveryParticipation(empty),"ignored_failed");
  assert.equal(classifyWorkerSessionDeliveryParticipation({creation_state:"failed"}),"pending");
  for(const field of ["has_delivery","has_session","has_startup_binding","has_receipt","has_allocation","legacy_session_id"])
    assert.equal(classifyWorkerSessionDeliveryParticipation({...empty,[field]:1}),"required",field);
  for(const field of ["has_startup","has_workspace_request"])
    assert.equal(classifyWorkerSessionDeliveryParticipation({...empty,[field]:1}),"uncertain",field);
  assert.equal(classifyWorkerSessionDeliveryParticipation({...empty,creation_state:"ready"}),"required");
  assert.equal(classifyWorkerSessionDeliveryParticipation({...empty,creation_state:"pending"}),"pending");
  assert.equal(classifyWorkerSessionDeliveryParticipation({...empty,deletion_status:"deleted",has_delivery:1}),"excluded_deleted");
});

test("repository counts keep a failed worker with a bound runtime projection",async t=>{
  const f=await fixture(t),child=f.child();
  f.store.db.run("UPDATE logical_sessions SET creation_state='failed' WHERE logical_session_id=?",[child.id]);
  const read=()=>f.store.readWorkerSessionDeliveryParticipation({workerSessionIds:[child.id],parentWorkerSessionIds:[f.root.id]});
  assert.equal(read().byWorkerSessionId.get(child.id).participation,"ignored_failed");
  assert.equal(read().byParentWorkerSessionId.get(f.root.id).length,1);
  assert.equal(f.store.hasWorkerSessionChildren(f.root.id),false);
  assert.equal(f.store.hierarchySummaries([f.root.id]).get(f.root.id).childCount,0);
  const projection={id:child.id,title:"History",provider:"provider:test",
    status:"complete",projectId:f.project.id,workerSessionId:child.id};
  assert.throws(()=>f.store.upsertSession(projection),{code:"SESSION_BINDING_CHANGED"});
  f.store.setWorkerSessionCreationState(child.id,"pending");
  f.store.upsertSession(projection);
  f.store.setWorkerSessionCreationState(child.id,"failed","START_FAILED");
  assert.equal(read().byWorkerSessionId.get(child.id).participation,"required");
  assert.equal(f.store.hasWorkerSessionChildren(f.root.id),true);
  assert.equal(f.store.hierarchySummaries([f.root.id]).get(f.root.id).childCount,1);
  assert.equal(f.store.getWorkerSession(child.id).creation_state,"failed");
});

async function fixture(t) {
  const {seed:store,store:port,agent,project,task:root}=await clientProjectionFixture(t);
  const service = new ProjectApplicationService({store:port});
  const child = (title="Child", parent=root) => store.createWorkerSession({projectId:project.id,title,parentWorkerSessionId:parent.id}, {}, {expectedParentResourceVersion:store.getWorkerSession(parent.id).ownership_revision});
  return {store,service,project,root,child};
}

test("creation is atomic and one-level, historical deeper trees remain readable", async t => {
  const f=await fixture(t);
  const child=f.store.createWorkerSession({projectId:f.project.id,title:"No_version",parentWorkerSessionId:f.root.id});
  assert.equal(child.parent_logical_session_id,f.root.id);
  assert.equal(f.store.getWorkerSession(f.root.id).hierarchy_revision,2);
  assert.equal(f.store.getWorkerSession(f.root.id).ownership_revision,f.root.ownership_revision);
  assert.throws(()=>f.child("Grandchild",child), {code:"CHILD_TASK_MANAGEMENT_FORBIDDEN"});
  assert.equal(f.store.hierarchySummaries([child.id]).get(child.id).actions.createChild.available,false);
  const old=f.child("Historical");
  f.store.db.run("UPDATE logical_sessions SET parent_logical_session_id=? WHERE logical_session_id=?",[child.id,old.id]);
  const grandchild=f.store.getWorkerSession(old.id);
  assert.equal(grandchild.parent_logical_session_id,child.id);
  const summary=f.store.hierarchySummaries([grandchild.id]).get(grandchild.id);
  assert.equal(summary.depth,2);assert.equal(summary.rootWorkerSessionId,f.root.id);
  const page=readTaskHierarchyPage(f.store,f.project.id,new URLSearchParams({parentWorkerSessionId:child.id}));
  assert.equal(page.tasks[0].id,grandchild.id);
  assert.equal(page.taskHierarchyCapabilities.maxDepth,1);
  assert.deepEqual(f.store.workerSessionHierarchyAncestors([grandchild]).map(workerSession=>workerSession.id),[child.id,f.root.id]);
  const other=await f.service.createProject({name:"Other"});
  assert.throws(()=>f.store.createWorkerSession({projectId:other.id,title:"Wrong",parentWorkerSessionId:f.root.id},{},{expectedParentResourceVersion:1}),{code:"TASK_PARENT_UNAVAILABLE"});
  const before=f.store.listWorkerSessions().length, revision=f.store.getWorkerSession(f.root.id).hierarchy_revision;
  const run=f.store.db.run;
  f.store.db.run=function(sql,...args){if(sql.includes("INSERT INTO session_creation_origins")) throw new Error("rollback");return run.call(this,sql,...args);};
  try { assert.throws(()=>f.child("Failure"),/rollback/); } finally { f.store.db.run=run; }
  assert.equal(f.store.listWorkerSessions().length,before);
  assert.equal(f.store.getWorkerSession(f.root.id).hierarchy_revision,revision);
  assert.deepEqual(f.store.selectAll("PRAGMA foreign_key_check"),[]);
});

test("commands reject reparenting and deletion dependencies, and SQL rejects parent cycles", async t=>{
  const f=await fixture(t);
  const child=f.child();
  assert.throws(()=>validateWorkerSessionInput({parentWorkerSessionId:f.root.id},"update"),{code:"TASK_REPARENT_UNSUPPORTED"});
  assert.throws(()=>f.store.db.run("UPDATE logical_sessions SET parent_logical_session_id=? WHERE logical_session_id=?",[child.id,f.root.id]),/SESSION_PARENT_CYCLE/);
  assert.throws(()=>f.store.setWorkerSessionArchived(f.root.id,true),{code:"TASK_HAS_CHILDREN"});
  await assert.rejects(f.service.deleteWorkerSession(f.root.id),{code:"TASK_HIERARCHY_DEPENDENCY"});
  await assert.rejects(f.service.deleteWorkerSession(child.id),{code:"TASK_HIERARCHY_DEPENDENCY"});
  assert.throws(()=>f.store.deleteWorkerSession(f.root.id),{code:"TASK_HAS_CHILDREN"});
  assert.throws(()=>f.store.finalizeWorkerSessionDeletion(f.root.id),{code:"TASK_HAS_CHILDREN"});
  f.store.updateWorkerSession(f.root.id,{});
  assert.equal(f.store.createWorkerSession({projectId:f.project.id,title:"Stale_legacy",parentWorkerSessionId:f.root.id},{},{expectedParentResourceVersion:1}).parent_logical_session_id,f.root.id);
});

test("hierarchy pages preserve root/child/search scope and return hidden ancestors",async t=>{
  const f=await fixture(t);
  f.child("Match_one"); f.child("Match_two");
  const query = value=>new URLSearchParams(value);
  const roots=readTaskHierarchyPage(f.store,f.project.id,query("limit=1"));
  assert.deepEqual(roots.tasks.map(t=>t.id),[f.root.id]);
  assert.equal(roots.tasks[0].hierarchy.childCount,2);
  const children=readTaskHierarchyPage(f.store,f.project.id,query(`parentWorkerSessionId=${f.root.id}&limit=1`));
  assert.equal(children.hasMore,true);
  assert.equal(children.ancestors[0].id,f.root.id);
  const next=readTaskHierarchyPage(f.store,f.project.id,query(`parentWorkerSessionId=${f.root.id}&limit=1&cursor=${children.nextCursor}`));
  assert.notEqual(next.tasks[0].id,children.tasks[0].id);
  assert.equal(next.hasMore,false);
  assert.throws(()=>readTaskHierarchyPage(f.store,f.project.id,query(`cursor=${children.nextCursor}`)),{code:"INVALID_CURSOR"});
  const search=readTaskHierarchyPage(f.store,f.project.id,query("q=Match"));
  assert.equal(search.tasks.length,2);
  assert.deepEqual(search.ancestors.map(t=>t.id),[f.root.id]);
  assert.throws(()=>readTaskHierarchyPage(f.store,f.project.id,query("limit=101")),{code:"INVALID_QUERY"});
  assert.throws(()=>readTaskHierarchyPage(f.store,f.project.id,query("q=x&q=y")),{code:"INVALID_QUERY"});
  assert.equal(roots.taskHierarchyCapabilities.worktreeOperations,true);
});

test("creation replay compares null parent as well as child parent",async t=>{
  const f=await fixture(t); const child=f.child();
  await assert.rejects(f.service.createWorkerSession({id:child.id,projectId:f.project.id,title:child.title}),{code:"ENTITY_CREATION_CONFLICT"});
  const summary=f.store.hierarchySummaries([f.root.id,child.id]);
  assert.deepEqual(summary.get(child.id).actions.createChild,{available:false,reason:"CHILD_TASK_MANAGEMENT_FORBIDDEN"});
  assert.equal(summary.get(f.root.id).childCount,1);
});

test("local and authenticated device hierarchy routes share pagination and reject writes",async t=>{
  const f=await fixture(t); f.child();
  const local=await new Promise(resolve=>{
    const response={headersSent:false,writeHead(status){this.status=status;},end(text){resolve({status:this.status,body:JSON.parse(text)});}};
    handleEntityHttpRequest({request:{method:"GET",headers:{}},response,
      url:new URL(`http://localhost/projects/${encodeURIComponent(f.project.id)}/worker-session-hierarchy?parentWorkerSessionId=${f.root.id}`),projectService:f.service});
  });
  assert.equal(local.status,200);
  assert.equal(local.body.tasks[0].parentWorkerSessionId,f.root.id);
  const authority={authenticate(token){if(token!=="a".repeat(43)) throw Object.assign(new Error("denied"),{code:"DEVICE_AUTH_REQUIRED",status:401});return {deviceId:"device:test"};}};
  const gateway=new ClientDeviceGateway(authority,{readAPI:{store:f.service.store}});
  const device=async (method,token="a".repeat(43))=>{
    let output;
    const response={writeHead(status){this.status=status;},end(text){output={status:this.status,body:JSON.parse(text)};}};
    await gateway.handle({method,url:`/client/v1/projects/${encodeURIComponent(f.project.id)}/worker-session-hierarchy?parentWorkerSessionId=${f.root.id}`,
      headers:{authorization:`Bearer ${token}`},socket:{encrypted:true,remoteAddress:"127.0.0.1"}},response);
    return output;
  };
  assert.deepEqual((await device("GET")).body,local.body);
  assert.equal((await device("POST")).status,405);
  assert.equal((await device("GET","b".repeat(43))).status,401);
});

test("Git parent completion checks user intent independently of integration and preserves audit",async t=>{
  const f=await fixture(t);
  f.store.createWorkspace({workspaceId:"workspace:hierarchy",kind:"linkedLocal",ownership:"userManaged",rootPath:"/unused-hierarchy-repo"});
  const now=new Date().toISOString();
  f.store.db.run("INSERT INTO git_repositories (repository_id,workspace_id,common_git_dir,discovered_at,last_validated_at) VALUES ('repository:hierarchy','workspace:hierarchy','/unused-hierarchy-repo/.git',?,?)",[now,now]);
  const project=await f.service.createProject({name:"Code",workspaceId:"workspace:hierarchy"});
  const root=f.store.createWorkerSession({projectId:project.id,title:"Code_parent"});
  f.store.createWorkerSession({projectId:project.id,title:"Code_child",parentWorkerSessionId:root.id},{},{expectedParentResourceVersion:root.ownership_revision});
  const completion=new ChildDeliveryApprovalService({store:f.service.store});
  assert.deepEqual(await completion.listAudit(root.id),[]);
  const input={requestId:"test:hierarchy",interactionId:"interaction:hierarchy",uiSurface:"task_completion_confirmation",displayedWorkerSessionId:root.id,displayedWorkerSessionTitle:root.title};

  await assert.rejects(completion.issueMacOSIntent(root.id,input,{type:"user",id:"user:local-macos"}),
    {code:"CHILD_DELIVERY_REQUIRED"});
  assert.equal(completion.completeFromSession,undefined);
  assert.notEqual(f.store.getWorkerSession(root.id).lifecycle_state,"done");
  assert.deepEqual(await completion.listAudit(root.id),[]);
});

test("Worktree inventory finds active and paused jobs despite a newer unrelated job",async t=>{
 const store = new CorptieStore({dbPath:":memory:",configPath:"/unused-worktree-inventory",manageProcessEnvironment:false});
 await store.initialize({resolveDataPath:false});
 t.after(()=>store.close());
 store.createWorkspace({workspaceId:"workspace:queue",kind:"linkedLocal",ownership:"userManaged",rootPath:"/queue-test"});
 const now=new Date().toISOString();store.db.run("INSERT INTO git_repositories(repository_id,workspace_id,common_git_dir,discovered_at,last_validated_at) VALUES (?,?,?,?,?)",["repository:queue","workspace:queue","/queue-test/.git",now,now]);
 const create=(id,tree)=>store.createWorktreeIntegrationJob({id,repositoryId:"repository:queue",status:"running",planFingerprint:id,details:{plan:{items:[{worktreeId:tree,isMain:false}],reservedWorktreeIds:[tree],taskScope:{version:1}},dispatchRevision:1}});
 const older=create("job:older","wt:x");
 // Historical records may coexist. Seeding a newer completed job must not
 // require bypassing the one-active-integration admission policy.
 const later = new Date(Date.now()+1000).toISOString();
 store.db.run(`INSERT INTO worktree_integration_jobs
   (id,repository_id,status,phase,plan_fingerprint,details_json,created_at,updated_at)
   VALUES ('job:new-unrelated','repository:queue','completed','completed','new','{"plan":{"reservedWorktreeIds":["wt:y"]}}',?,?)`,
   [later,later]);
 assert.deepEqual(store.listWorktreeIntegrationJobsForWorktree("repository:queue","wt:x").map(job=>job.id),[older.id]);
 const old=store.getWorktreeIntegrationJob(older.id);
 store.updateWorktreeIntegrationJob(older.id,{status:"paused",details:{...old.details,dispatchSafety:{verifiedRevision:1,safeWorktrees:[{worktreeId:"wt:x"}],blockedWorktreeIds:[]}}});
 assert.throws(()=>create("job:same-tree","wt:x"),{code:"INTEGRATION_JOB_ACTIVE"});
 assert.deepEqual(store.listWorktreeIntegrationJobsForWorktree("repository:queue","wt:x").map(job=>job.id),[older.id]);
});

test("completed receipts override stale delivery rows in the existing batched outline read", async t => {
  const {store, root, child, project} = await fixture(t);
  const layout = child("Layout"), logo = child("Logo");
  store.db.run(`INSERT INTO coordination_progress_batches(batch_id,parent_worker_session_id,source_session_id,source_turn_id,created_at)
    VALUES ('batch',?,'owner','turn','01')`, [root.id]);
  const cache = (workerSession, state) => store.db.run(`INSERT INTO coordination_progress_assignments
    (batch_id,assignment_id,worker_session_id,created_at,state_json) VALUES ('batch',?,?,'01',?)
    ON CONFLICT(batch_id,assignment_id) DO UPDATE SET state_json=excluded.state_json`,
    [workerSession.id,workerSession.id,JSON.stringify({phase:"delivery",reason:"old wait",updatedAt:"03",...state})]);
  for (const [id, workerSession, created] of [["layout-1",layout,"01"],["layout-2",layout,"02"],["logo",logo,"02"]]) {
    store.db.run(`INSERT INTO child_session_delivery_operations
      (operation_id,child_worker_session_id,parent_worker_session_id,project_id,approval_operation_id,snapshot_json,actor_json,state,phase,created_at,updated_at)
      VALUES (?,?,?,?,?,'{}','{}','completed','completed',?,'04')`, [id,workerSession.id,root.id,project.id,id,created]);
  }
  cache(layout,{state:"waiting_dependency"}); // Existing progress without an operation ID.
  cache(logo,{state:"running",deliveryOperationId:"logo"});
  const revision = store.stateRevision();
  let queries = 0;
  const outline = readChildOutlineActivity((sql,args) => {
    queries++;
    return store.selectAll(sql,args);
  },[root.id,layout.id,logo.id]);
  assert.equal(queries,2);
  for (const workerSession of [layout,logo])
    assert.deepEqual(outline.byWorkerSession.get(workerSession.id),{phase:"delivery",state:"delivered",reason:""});
  const summary = id => store.hierarchySummaries([id]).get(id);
  assert.equal(summary(root.id).runningChildCount,0);
  assert.equal(store.stateRevision(),revision);

  cache(layout,{state:"running",deliveryOperationId:"another-operation"});
  assert.equal(summary(layout.id).activity.state,"running");
  assert.equal(summary(root.id).runningChildCount,1);
  cache(layout,{state:"waiting_dependency",updatedAt:"05"});
  assert.equal(summary(layout.id).activity.state,"waiting_dependency");
  cache(layout,{state:"blocked",reason:"real error"});
  assert.equal(summary(layout.id).activity.reason,"real error");
  cache(layout,{state:"running",phase:"verification"});
  assert.equal(summary(layout.id).activity.phase,"verification");
  cache(layout,{state:"running",reclamationRequested:true});
  assert.equal(summary(layout.id).activity.state,"running");
});

test("sidebar follows creation before allocation, blocked recovery and purge through workerSession deltas",async t=>{
  const store=new CorptieStore({dbPath:":memory:",configPath:"/unused-outline",manageProcessEnvironment:false});
  await store.initialize({resolveDataPath:false});
  t.after(()=>store.close());
  const agent=store.createAgent({name:"Outline",role:"independentContributor"});
  const project=store.createProject({name:"Outline"});
  const root=store.createWorkerSession({projectId:project.id,title:"Parent"});
  const createChild=title=>store.createWorkerSession({projectId:project.id,title,parentWorkerSessionId:root.id});
  const summary=id=>store.hierarchySummaries([id]).get(id);
  store.db.run(`INSERT INTO session_coordination_dispatches
    (dispatch_id,source_session_id,parent_worker_session_id,source_role_id,idempotency_key,request_json,runtime_json,mode_at_admission,status,created_at,updated_at)
    VALUES ('dispatch:create','source',?,'role','key','{"action":"create","creation":{"title":"New child"}}','{}',1,'accepted','now','now')`,[root.id]);
  assert.equal(summary(root.id).pendingChildren[0].title,"New child");
  const child=createChild("New_child");
  store.db.run("UPDATE session_coordination_dispatches SET target_worker_session_id=? WHERE dispatch_id='dispatch:create'",[child.id]);
  assert.equal(summary(root.id).pendingChildren,undefined);
  store.db.run("UPDATE logical_sessions SET creation_state='failed',creation_error_code='WORKTREE_BUSY' WHERE logical_session_id=?",[child.id]);
  assert.equal(summary(root.id).pendingChildren[0].activity.reason,"WORKTREE_BUSY");
  store.db.run("UPDATE logical_sessions SET creation_state='ready',creation_error_code=NULL WHERE logical_session_id=?",[child.id]);
  const plans=[];
  readChildOutlineActivity((sql,args)=>{
    plans.push(...store.selectAll("EXPLAIN QUERY PLAN "+sql,args).map(row=>row.detail));
    return store.selectAll(sql,args);
  },[root.id,child.id]);
  // Inspect the lookup actually used, independent of migration-specific index names.
  for (const table of ["coordination_progress_assignments","child_session_delivery_operations","session_coordination_dispatches"]) {
    const indexes = store.selectAll("SELECT name FROM pragma_index_list(?) WHERE origin='c'",[table]);
    assert.ok(indexes.some(({name})=>plans.some(line=>line.includes("SEARCH ") && line.includes("INDEX "+name+" "))),
      `Expected an indexed lookup on ${table}`);
  }
  store.db.run("INSERT INTO coordination_progress_batches(batch_id,parent_worker_session_id,source_session_id,source_turn_id,created_at) VALUES('batch',?,'session','turn','01')",[root.id]);
  for (const [id,createdAt,state,verificationAt] of [
    ["older","01","idle","04"], ["newer","02","blocked","03"]
  ]) {
    store.db.run("INSERT INTO coordination_progress_assignments(batch_id,assignment_id,worker_session_id,created_at,state_json) VALUES('batch',?,?,?,?)",
      [id,child.id,createdAt,JSON.stringify({phase:state==="idle"?"execution":"verification",state,verificationAt})]);
  }
  assert.equal(summary(child.id).activity.state,"idle");
  store.db.run("INSERT INTO verification_budgets(instruction_id,worker_session_id,session_id,limit_count,created_at) VALUES('instruction',?,'session',3,'01')",[child.id]);
  store.db.run("INSERT INTO verification_budget_charges(instruction_id,execution_id,status,created_at,executor_worker_session_id) VALUES('instruction','check','passed','05',?)",[child.id]);
  assert.deepEqual(summary(child.id).activity,{phase:"verification",state:"passed",reason:"",verificationAt:"05"});
  store.db.run(`INSERT INTO child_session_delivery_operations
    (operation_id,child_worker_session_id,parent_worker_session_id,project_id,approval_operation_id,snapshot_json,actor_json,state,phase,error_code,error_message,created_at,updated_at)
    VALUES ('delivery:pause',?,?,?,'approval','{}','{}','waiting','code','CHILD_PAUSED_BY_USER','恢复自动推进','now','now')`,[child.id,root.id,project.id]);
  assert.deepEqual(summary(child.id).activity,{phase:"code_delivery",state:"paused",reason:"恢复自动推进"});
  store.db.run("UPDATE child_session_delivery_operations SET error_code=NULL,error_message=NULL WHERE operation_id='delivery:pause'");
  assert.equal(summary(child.id).activity.state,"waiting_dependency");
  store.db.run("DELETE FROM child_session_delivery_operations WHERE operation_id='delivery:pause'");
  const revision=store.stateRevision();
  store.db.run(`INSERT INTO coordination_shadow_reclamation VALUES (?,'main','shadow','report','delivery','{}','REPOSITORY_BUSY','now','now')`,[child.id]);
  assert.deepEqual(summary(child.id).activity,{phase:"delivery",state:"blocked",reason:"REPOSITORY_BUSY"});
  assert.ok(store.selectOne("SELECT 1 FROM state_change_log WHERE entity_id=? AND revision>?",[child.id,revision]));
  store.db.run("UPDATE logical_sessions SET deletion_status='deleting' WHERE logical_session_id=?",[child.id]);
  store.db.run("UPDATE logical_sessions SET deletion_status='deleted' WHERE logical_session_id=?",[child.id]);
  store.db.run("UPDATE coordination_shadow_reclamation SET phase='purge',last_error=NULL WHERE worker_session_id=?",[child.id]);
  assert.equal(summary(root.id).pendingChildren[0].activity.phase,"reclamation");
  const beforePurge=store.stateRevision();
  store.db.run("DELETE FROM coordination_shadow_reclamation WHERE worker_session_id=?",[child.id]);
  assert.equal(summary(root.id).pendingChildren,undefined);
  assert.ok(store.selectOne("SELECT 1 FROM state_change_log WHERE entity_id=? AND revision>?",[root.id,beforePurge]));
});
