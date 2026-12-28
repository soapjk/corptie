import {drainChildEffects} from "./helpers/drainChildEffects.mjs";
import {projectWorkspaceTestStore} from "./helpers/projectWorkspaceTestStore.mjs";
import {CoordinationEffectDispatcher} from "../src/application/coordinationEffectDispatcher.mjs";
import { CoordinationProgressService } from "../src/application/coordinationProgressService.mjs";
import { ClientResourceAPI } from "../src/application/clientResourceAPI.mjs";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rename, rmdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CorptieStore } from "../src/store/corptieStore.mjs";
import { eraseSessionRowsPage, logicalSessionCleanupStage } from "../src/store/sessionErasure.mjs";
import { AsyncArtifactService as ArtifactService } from "../src/application/asyncArtifactService.mjs";
import { ChildTaskDeliveryRepository } from "../src/store/repositories/childTaskDeliveryRepository.mjs";
import { ChildTaskDeliveryService } from "../src/application/childTaskDeliveryService.mjs";
import { ChildDeliveryApprovalService } from "../src/application/childDeliveryApprovalService.mjs";
import { TaskDeletionService } from "../src/application/taskDeletionService.mjs";
import { worktreeDispatchBlocker } from "../src/application/worktreeExecutionBarrier.mjs";
import { handleChildTaskDeliveryHttp } from "../src/application/childTaskDeliveryHttp.mjs";
import { ClientDeviceGateway } from "../src/application/clientDeviceGateway.mjs";

const override=(object,name,value)=>Object.defineProperty(object,name,{value,writable:true,configurable:true});
const actor={type:"user",id:"user:local-macos"};
async function fixture(t,provider="codex-app-server",nested=false) {
  const directory=await mkdtemp(join(tmpdir(),"corptie-child-closeout-"));
  const options={dataRoot:directory,dbPath:join(directory,"db.sqlite"),configPath:join(directory,"config.json"),manageProcessEnvironment:false};
  const store=new CorptieStore(options);await store.initialize({initializeRuntimeIndexes:false});
  t.after(async()=>{await artifacts.close();await store.close();await rm(directory,{recursive:true,force:true});});
  const agent=store.createAgent({name:"Delivery",provider});
  const project=store.createProject({name:"Delivery"});
  const grandparent=nested ? store.createWorkerSession({id:"session:root",projectId:project.id,title:"Grandparent",mainAgentId:agent.agentId}) : null;
  let parent=store.createWorkerSession({id:"session:parent",projectId:project.id,title:"Parent",mainAgentId:agent.agentId});
  const child=store.createWorkerSession({id:"session:child",projectId:project.id,title:"Child",parentWorkerSessionId:parent.id,mainAgentId:agent.agentId},{},
    {expectedParentResourceVersion:store.getWorkerSession(parent.id).ownership_revision});
  if (nested) {
    // Simulate a pre-existing hierarchy without submitting a new grandchild.
    store.db.run("UPDATE logical_sessions SET parent_logical_session_id=? WHERE logical_session_id=?",[grandparent.id,parent.id]);
    parent=store.getWorkerSession(parent.id);
  }
  store.upsertSession({id:"session:parent",title:"Parent",provider,status:"idle",sessionKind:"worker",projectId:project.id,logicalSessionId:parent.id,workerSessionId:parent.id,agentId:agent.agentId});
  store.bindSessionToWorkerSession("session:parent",parent.id,project.id);
  store.upsertSession({id:"session:child",title:"Child",provider,status:"idle",sessionKind:"worker",projectId:project.id,logicalSessionId:child.id,workerSessionId:child.id,agentId:agent.agentId});
  store.bindSessionToWorkerSession("session:child",child.id,project.id);
  const artifacts=new ArtifactService({store:projectWorkspaceTestStore(store),contentRoot:store.layout.artifactsDirectory});await artifacts.initialize({performMaintenance:false});
  let service;
  const deletion=new TaskDeletionService({store:projectWorkspaceTestStore(store),
    authorize:async ({actor,task})=>actor?.type==="child_delivery" && (await service.authorizesCleanup(task.id,actor.id)),
    stopSession:async()=>{},
    inspectWorktree:async()=>({status:"none",worktree:null,blocker:null}),
    removeWorktree:async()=>assert.fail("Gitless child must not remove a Worktree"),
    deleteSession:async id=>store.deleteSession(id),
    handleArtifacts:async({artifacts,disposition})=>{assert.equal(disposition,"retain");return {artifactIds:(await artifacts.map(a=>a.artifactId))};}});
  service=new ChildTaskDeliveryService({readChildArtifacts:input=>store.getChildArtifactReadPool().readChildArtifacts(input),store:projectWorkspaceTestStore(store),gitWorkspaces:{},jobs:{},artifactService:artifacts,deletionService:deletion});
  const requestShadow=service.requestShadowDelivery.bind(service);
  override(service,"requestShadowDelivery",async workerSessionId=>{await requestShadow(workerSessionId);await drainChildEffects(service);const row=store.selectOne("SELECT operation_id FROM child_session_delivery_operations WHERE child_worker_session_id=? ORDER BY rowid DESC LIMIT 1",[workerSessionId]);return row?(await service.repository.getOperation(row.operation_id)):null;});
  const completion=new ChildDeliveryApprovalService({store:projectWorkspaceTestStore(store)});completion.childDelivery=service;
  const context={kind:"local_user",actorId:actor.id,projectId:project.id};
  const issue=async(suffix="one",user=actor)=>(await completion.issueUserIntent(child.id,{requestId:`request:${suffix}`,interactionId:`click:${suffix}`,
    uiSurface:"child_delivery_confirmation",displayedWorkerSessionId:child.id,displayedTaskTitle:store.getWorkerSession(child.id).title},user));
  const accept=async(receipt,user=actor)=>(await completion.approveFromUser(child.id,{requestId:receipt.requestId,intentToken:receipt.intentToken,idempotencyKey:`accept:${receipt.requestId}`},user));
  return {store,options,directory,grandparent,parent,child,agent,project,artifacts,service,deletion,completion,context,issue,accept};
}
async function settled(f,id) {
  await drainChildEffects(f.service);
  await f.service.inFlight.get(id);
  return (await f.service.repository.getOperation(id));
}

for (const policyVersion of [1, 2]) {
  test(`artifact inspection accepts a task revision change after reading (policy ${policyVersion})`, async t => {
    const f = await fixture(t);
    const pool = f.store.getChildArtifactReadPool();
    const read = pool.readChildArtifacts.bind(pool);
    pool.readChildArtifacts = async input => {
      const result = await read(input);
      f.store.db.run("UPDATE logical_sessions SET ownership_revision=ownership_revision+1 WHERE session_kind='worker' AND logical_session_id=?", [f.child.id]);
      return result;
    };
    const snapshot = await f.service.captureVersion(f.child.id, policyVersion);
    assert.equal(snapshot.workerSessionId, f.child.id);
    assert.deepEqual(snapshot.sessionIds, ["session:child"]);
    assert.equal((await f.service.listParentDeliveries(f.parent.id)).items.length, 0);
  });
}

async function workingFile(f, title, content = title, extra = {}) {
  if (!f.store.getLogicalSession(f.child.id)?.activeBinding) {
    f.store.createLogicalSessionRoute({ logicalSessionId:f.child.id, legacySessionId:"session:child",
      providerId:f.store.getSession("session:child").external.provider, providerThreadId:"thread:child", boundCwd:f.directory });
  }
  return (await f.artifacts.create({actorId:f.agent.agentId, sessionId:"session:child"},
    {title,content,idempotencyKey:`working:${title}`, ...extra}));
}

function fileLink(f, file) {
  assert.ok(f.store.getArtifact(file.artifactId));
  return `[${file.title}](${file.artifactId})`;
}

function reply(f, text, id = "final", sessionId = "session:child") {
  f.store.upsertTimelineItemProjection(sessionId, { id, type:"agentMessage", presentationRole:"final_answer",
    status:"completed", text, createdAt:new Date().toISOString() });
}

function reviewedDispatch(f, text="Completed child work") {
  const now=new Date().toISOString();
  const operation=f.store.enqueueAgentTask({operationId:"operation:reviewed",sessionId:"session:child",
    agentId:f.agent.agentId,kind:"user",priority:50,text:"Implement"});
  f.store.updateAgentTask(operation.operationId,{status:"completed",targetTurnId:"turn:reviewed"});
  f.store.upsertTimelineItemProjection("session:child",{id:"final",turnId:"turn:reviewed",type:"agentMessage",
    presentationRole:"final_answer",status:"completed",text,createdAt:now});
  f.store.db.run(`INSERT INTO session_coordination_dispatches
    (dispatch_id,source_session_id,parent_worker_session_id,source_role_id,idempotency_key,request_json,runtime_json,mode_at_admission,
     target_worker_session_id,operation_id,status,created_at,updated_at)
    VALUES('dispatch:reviewed','session:parent',?,?,'reviewed',?,'{}',1,?,?,'completed',?,?)`,
    [f.parent.id,f.agent.agentId,JSON.stringify({action:"create",closeoutMode:"model_review",reviewCriteria:"Review child result"}),
      f.child.id,operation.operationId,now,now]);
  return JSON.stringify({latestDispatchId:"dispatch:reviewed",evidence:["final"]});
}

test("delivery authority expires if the reserved child no longer belongs to the approved parent", async t => {
  const f = await fixture(t);
  const repository = new ChildTaskDeliveryRepository(f.store);
  const snapshot = await f.service.captureVersion(f.child.id);
  const admitted = repository.createFromApproval({operationId:"exact-parent"}, snapshot,
    {type:"child_session",id:f.child.id}, "deliver_only");
  const running = repository.claimOperation(admitted);
  assert.equal((await f.service.assertAuthority(running.operationId)).parentWorkerSessionId, f.parent.id);
  const other = f.store.createWorkerSession({projectId:f.project.id, title:"Other", mainAgentId:f.agent.agentId});
  f.store.db.run("UPDATE logical_sessions SET parent_logical_session_id=? WHERE logical_session_id=?", [other.id, f.child.id]);
  await assert.rejects(f.service.assertAuthority(running.operationId), {code:"CHILD_DELIVERY_APPROVAL_INVALID"});
  assert.equal(repository.getOperation(running.operationId).parentWorkerSessionId, f.parent.id);
});

test("self delivery resumes after the child turn finishes and preserves its session", async t => {
  const f = await fixture(t);
  const session = f.store.getSession("session:child");
  const snapshot = await f.service.captureVersion(f.child.id);
  const op = new ChildTaskDeliveryRepository(f.store).createFromApproval({operationId:"self-queue"},
    snapshot,{type:"child_session",id:f.child.id},"deliver_only");
  f.store.upsertSession({...session,status:"running"});
  await f.service.wake(op.operationId);
  const waiting = await settled(f,op.operationId);
  assert.equal(waiting.state,"waiting");
  assert.equal(f.store.selectOne("SELECT subject FROM coordination_waits WHERE owner=? AND condition='session_idle'",[op.operationId])?.subject,session.id);
  f.store.upsertSession({...session,status:"idle"});
  const final = await settled(f,op.operationId);
  assert.equal(final.state,"completed",final.errorMessage);
  assert.ok(f.store.getSession(session.id));
  assert.ok(f.store.getWorkerSession(f.child.id));
});

test("self delivery finishes before a queued child instruction without consuming it", async t => {
  const f = await fixture(t);
  const sessionId = "session:child", messageId = "mailbox-event:next", deliveryId = "mailbox:" + messageId;
  const session = f.store.getSession(sessionId);
  const op = new ChildTaskDeliveryRepository(f.store).createFromApproval({operationId:"self-with-followup"},
    await f.service.captureVersion(f.child.id), {type:"child_session",id:f.child.id}, "deliver_only");
  const binding = {bindingId:"b",providerId:"test",providerSessionId:"child",routingVersion:1};
  f.store.createUserMessageDelivery({messageId,deliveryId,sessionId,binding,agentId:f.agent.agentId,text:"Next step",
    source:{type:"mailbox_event",sourceId:"next",coordinationPurpose:"child_instruction",mailboxMessageId:deliveryId,
      dispatchBlock:{kind:"waiting",code:"CHILD_DELIVERY_IN_PROGRESS"}}});
  f.store.createLogicalSessionRoute({logicalSessionId:f.child.id,legacySessionId:sessionId,providerId:"test",
    providerThreadId:"thread:child",bindingId:"b",boundCwd:"/repo",sessionName:"Child"});
  const now = new Date().toISOString();
  f.store.records.sessionMailbox.insertMessage({messageId:deliveryId,recipientSessionId:f.child.id,sourceType:"background",
    sourceId:"next",body:"Continue",priority:50,intent:"action_required",createdAt:now,updatedAt:now,
    authorizationJson:JSON.stringify({ownerLogicalSessionId:f.child.id,sourceId:"next",purpose:"child_instruction"})});
  f.store.records.sessionMailbox.setOperation(messageId,deliveryId);
  const before = f.store.getMessageDelivery(deliveryId);
  assert.equal(worktreeDispatchBlocker(f.store,{sessionId})?.reason,"CHILD_DELIVERY_IN_PROGRESS");
  // Queue exclusion is local to self delivery. Approval and cleanup must still wait.
  await assert.rejects(f.service.assertChildIdle(f.child.id), {code:"TASK_HIERARCHY_BUSY"});
  await assert.rejects(f.service.assertDeliveryIdle({...op,actor:{type:"parent_session"}}), {code:"TASK_HIERARCHY_BUSY"});
  f.store.upsertSession({...session,status:"running"});
  await f.service.wake(op.operationId);
  assert.equal((await settled(f,op.operationId)).state,"waiting");
  f.store.upsertSession({...session,status:"idle"});
  const final = await settled(f,op.operationId);
  assert.equal(final.state,"completed",final.errorMessage);
  assert.equal(final.progress.codeDelivered,true);
  assert.equal(f.store.getAgentTask(messageId).status,"queued");
  assert.deepEqual(f.store.getMessageDelivery(deliveryId),before);
  assert.equal(worktreeDispatchBlocker(f.store,{sessionId}),null);
  assert.equal(f.store.selectOne("SELECT 1 FROM coordination_waits WHERE owner=?",[op.operationId]),null);
});

test("recovering independent deliveries pins successive Artifact versions and retains the child", async t => {
  const f = await fixture(t);
  const file = await workingFile(f,"Report");
  for (const version of [1,2]) {
    if (version === 2) await f.artifacts.publishVersion(f.context,file.artifactId,{content:"revised"});
    f.store.upsertTimelineItemProjection("session:child", {
      id:`final-${version}`, type:"agentMessage", presentationRole:"final_answer", status:"completed",
      text:file.title, createdAt:new Date().toISOString(),
      rawMetadataJSON:JSON.stringify({artifacts:[{artifactId:file.artifactId,version}]})
    });
    const repository = new ChildTaskDeliveryRepository(f.store);
    const snapshot = await f.service.captureVersion(f.child.id);
    assert.equal(snapshot.artifacts[0]?.deliveryVersions[0]?.version,version);
    const op = repository.createFromApproval({operationId:`test:${version}`},snapshot,
      {type:"child_session",id:f.child.id},"deliver_only");
    await f.service.recover();
    const final = await settled(f,op.operationId);
    assert.equal(final.state,"completed",final.errorMessage);
    assert.ok(f.store.getWorkerSession(f.child.id));
    assert.ok(f.store.getSession("session:child"));
    assert.equal(f.store.getArtifact(file.artifactId).boundSessionId,"session:child");
    const references = f.store.listArtifactReferences({artifactId:file.artifactId});
    assert.ok(references.some(ref=>ref.sessionId==="session:parent" && ref.pinnedVersion===version));
  }
});

test("a reclamation admitted during independent delivery gets its own cleanup operation", async t => {
  const f = await fixture(t);
  const repository = new ChildTaskDeliveryRepository(f.store);
  const op = repository.createFromApproval({operationId:"deliver-first"},
    await f.service.captureVersion(f.child.id),actor,"deliver_only");
  await projectWorkspaceTestStore(f.store).command("requestNativeChildReclamation",[f.child.id,actor]);
  await f.service.executeDeliveryEffect({operationId:op.operationId});
  const standalone = await f.service.getOperation(op.operationId);
  assert.equal(standalone.state,"completed",standalone.errorMessage);
  assert.ok(f.store.getWorkerSession(f.child.id));
  const receipt = f.store.selectOne("SELECT operation_id FROM child_reclamation_receipts WHERE worker_session_id=?",[f.child.id]);
  assert.notEqual(receipt.operation_id,op.operationId);
  const cleanup = await settled(f,receipt.operation_id);
  assert.equal(cleanup.progress.purpose,"deliver_and_reclaim");
  assert.equal(cleanup.state,"completed",cleanup.errorMessage);
});

test("read-only preview selects the fixed version from the result and leaves interim files in place", async t => {
  const f = await fixture(t);
  const report = await f.artifacts.create(f.context, { scope: "session", boundSessionId: "session:child", title: "Report", content: "first" });
  const draft = await f.artifacts.create(f.context, { scope: "session", boundSessionId: "session:child", title: "Scratch", content: "draft" });
  await f.artifacts.publishVersion(f.context, report.artifactId, { content: "later draft" });
  const first = f.store.getArtifactVersion(report.artifactId, 1);
  const message = (id, text, time, artifacts = []) => f.store.upsertTimelineItemProjection("session:child", {
    id, type: "agentMessage", presentationRole: "final_answer", status: "completed", text, createdAt: time,
    rawMetadataJSON:JSON.stringify({artifacts})
  });
  message("old", `[scratch](${draft.artifactId})`, "2026-01-01T01:00:00Z");
  message("result", "Report", "2026-01-01T02:00:00Z", [{artifactId:report.artifactId,version:first.version}]);
  const preview = await f.service.previewArtifacts(f.store.getWorkerSession(f.child.id));
  assert.deepEqual(preview.deliverables, [{ artifactId: report.artifactId, title: "Report", version: 1 }]);
  assert.equal(f.store.getArtifact(draft.artifactId).boundSessionId, "session:child");
  assert.equal((await f.service.listParentDeliveries(f.parent.id)).items.length, 0);
});

for(const provider of ["codex-app-server","claude-code"]) {
  test(`native acceptance preserves legacy Artifact versions and retires only its child (${provider})`,async t=>{
    const f=await fixture(t,provider);
    const owned=await f.artifacts.create(f.context,{scope:"session",boundSessionId:"session:child",title:"Delivery",content:"v1"});
    await f.artifacts.publishVersion(f.context,owned.artifactId,{content:"v2"});
    const privateFile=await f.artifacts.create(f.context,{scope:"session",visibility:"session_private",boundSessionId:"session:child",title:"Private",content:"private"});
    // Pre-rollout rows have no trustworthy ownership provenance.
    f.store.db.run("DELETE FROM child_artifact_lifecycle WHERE artifact_id IN (?,?)", [owned.artifactId, privateFile.artifactId]);
    const shared=await f.artifacts.create(f.context,{scope:"project",title:"Shared",content:"shared"});
    const before=f.store.listArtifactVersions(owned.artifactId).map(v=>[v.version,v.contentHash]);
    (await f.artifacts.createReference(f.context,owned.artifactId,{sessionId:"session:parent",relation:"research_evidence",versionPolicy:"fixed",version:1}));
    const receipt=await f.issue(); const result=await f.accept(receipt);
    const final=await settled(f,result.childDelivery.operationId);
    assert.equal(final.state,"completed",final.errorMessage);
    assert.equal(f.store.getWorkerSession(f.child.id),null);
    assert.ok(f.store.getWorkerSession(f.parent.id));
    assert.equal(f.store.getArtifact(owned.artifactId).boundSessionId,"session:parent");
    assert.equal(f.store.getArtifact(privateFile.artifactId).boundSessionId,"session:parent");
    assert.equal(f.store.getArtifact(shared.artifactId).scope,"project");
    assert.deepEqual(f.store.listArtifactVersions(owned.artifactId).map(v=>[v.version,v.contentHash]),before);
    const parentRefs=f.store.listArtifactReferences({artifactId:owned.artifactId}).filter(r=>r.sessionId==="session:parent");
    assert.ok(parentRefs.some(r=>r.pinnedVersion===1 && r.relation==="research_evidence"));
    assert.ok(parentRefs.some(r=>r.pinnedVersion===2 && r.versionPolicy==="fixed" && r.relation==="handoff"));
    assert.equal((await f.service.listParentDeliveries(f.parent.id)).items[0].state,"completed");
    assert.equal(f.store.listWorkerSessionCompletionOperations(f.child.id).filter(op=>op.result==="succeeded").length,1);
    const replay=await f.accept(receipt);
    assert.equal(replay.idempotentReplay,true);
    assert.equal(replay.childDelivery.operationId,final.operationId);
    assert.deepEqual(f.store.selectAll("PRAGMA foreign_key_check"),[]);
  });
}
test("empty child can be retired without a Git Job or Artifact",async t=>{
  const f=await fixture(t);const result=await f.accept(await f.issue());
  assert.equal((await settled(f,result.childDelivery.operationId)).state,"completed");
});

test("child acceptance waits for the active turn and replays the same delivery without archiving", async t => {
  const f = await fixture(t);
  const sessionId = "session:child", logicalSessionId = f.child.id;
  const file = await workingFile(f, "Result");
  reply(f, fileLink(f, file));
  assert.ok(f.store.getLogicalSession(logicalSessionId).activeBinding);
  f.store.upsertSession({ ...f.store.getSession(sessionId), status: "running" });
  const receipt = await f.issue("finish");
  const complete = () => f.accept(receipt);
  const result = await complete();
  const id = result.childDelivery.operationId;
  const waiting = await settled(f, id);
  assert.equal(waiting.state, "waiting");
  assert.deepEqual(waiting.actor, actor);
  assert.equal(f.store.getSession(sessionId).archived, false);
  assert.equal(waiting.approvalOperationId, result.operation.operationId);
  assert.equal((await complete()).childDelivery.operationId, id);
  const reopen = key => f.completion.approveFromUser(f.child.id, {
    requestId:receipt.requestId, intentToken:receipt.intentToken, idempotencyKey:key
  }, actor);
  assert.equal((await reopen("reopen-waiting")).childDelivery.operationId, id);
  f.store.upsertSession({ ...f.store.getSession(sessionId), status: "idle" });
  await f.service.onRuntimeEvent("AgentTurnCompleted", { sessionId });
  const final = await settled(f, id);
  assert.equal(final.state, "completed", final.errorMessage);
  assert.equal(f.store.getArtifact(file.artifactId).boundSessionId, "session:parent");
  assert.equal(f.store.getWorkerSession(f.child.id), null);
  assert.equal((await reopen("reopen-retired")).childDelivery.operationId, id);
  assert.equal(f.store.listWorkerSessionCompletionOperations(f.child.id).filter(op=>op.result==="succeeded").length, 1);
  assert.ok(f.store.getWorkerSession(f.parent.id));
});

function openSummary(f) {
  f.store.createOwnedSession({ logicalSessionId: "logical:shadow", title: "Summary", providerId: "codex-app-server",
    agentId: f.agent.agentId, sessionKind: "worker", projectId: f.project.id });
  f.store.createLogicalSessionRoute({ logicalSessionId: "logical:shadow", legacySessionId: "logical:shadow",
    sessionKind: "worker", projectId: f.project.id, providerId: "codex-app-server", providerThreadId: "shadow",
    providerSessionId: "session:shadow", boundCwd: "/tmp" });
}

test("shadow reclamation cleans working files without a user completion approval", async t => {
  const f = await fixture(t);
  const owned = await workingFile(f, "Result", "delivered result");
  const evidence=reviewedDispatch(f,fileLink(f,owned));
  const now = new Date().toISOString();
  f.store.createLogicalSessionRoute({ logicalSessionId: "session:parent", legacySessionId: "session:parent", providerId: "codex-app-server",
    providerThreadId: "main", providerSessionId: "session:parent", boundCwd: "/tmp", projectId:f.project.id, sessionKind:"worker" });
  openSummary(f);
  f.store.db.run(`INSERT INTO coordination_shadow_sessions(main_session_id,parent_worker_session_id,shadow_session_id,state,scope_json,created_at,updated_at)
    VALUES(?,?,?,'ready','["deliver_children"]',?,?)`, ["session:parent", f.parent.id, "logical:shadow", now, now]);
  f.store.db.run(`INSERT INTO coordination_shadow_reports(report_id,main_session_id,shadow_session_id,source_turn_id,requirement_revision,body,created_at)
    VALUES(?,?,?,?,0,?,?)`, ["review:one", "session:parent", "logical:shadow", "review-turn", "技术验收通过", now]);
  f.store.db.run(`INSERT INTO coordination_shadow_reclamation(worker_session_id,main_session_id,shadow_session_id,report_id,phase,recovery_json,created_at,updated_at)
    VALUES(?,?,?,?,'delivery',?,?,?)`, [f.child.id, "session:parent", "logical:shadow", "review:one", evidence, now, now]);
  const route = f.store.getLogicalSession(f.child.id);
  assert.equal(route.parentLogicalSessionId, 'session:parent');
  assert.equal(f.store.getSessionOwnership(route.logicalSessionId).parentLogicalSessionId, f.parent.id);
  const operation = await f.service.requestShadowDelivery(f.child.id);
  const result = await settled(f, operation.operationId);
  assert.equal(result.actor.id, "logical:shadow");
  assert.equal(result.approvalOperationId, `review:one:${f.child.id}`);
  assert.equal(result.state, "completed", result.errorMessage);
  assert.equal(f.store.getArtifact(owned.artifactId), null);
  assert.equal(f.store.listWorkerSessionCompletionOperations(f.child.id).length, 0);
  assert.equal(f.store.getWorkerSession(f.child.id), null);
  assert.deepEqual(f.store.selectAll("PRAGMA foreign_key_check"), []);
});
test("changed Artifact inventory is captured at the actual approval click and delivered",async t=>{
  const f=await fixture(t),receipt=await f.issue();
  const artifact=await workingFile(f,"New","new");
  reply(f, fileLink(f, artifact));
  const accepted=await f.accept(receipt);
  const final=await settled(f,accepted.childDelivery.operationId);
  assert.equal(final.state,"completed",final.errorMessage);
  assert.equal(f.store.getArtifact(artifact.artifactId).boundSessionId,"session:parent");
  assert.equal(f.store.getWorkerSession(f.child.id),null);
});
test("ownership write followed by a coordinator crash recovers without duplicating ownership or references",async t=>{
  const f=await fixture(t);
  const artifact=await workingFile(f,"File","data");
  reply(f, fileLink(f, artifact));
  const transfer=f.artifacts.transferChildDeliveryArtifact.bind(f.artifacts);let failOnce=true;
  f.artifacts.transferChildDeliveryArtifact=async(...args)=>{const result=await transfer(...args);if(failOnce){failOnce=false;throw new Error("simulated crash");}return result;};
  const accepted=await f.accept(await f.issue()),id=accepted.childDelivery.operationId;
  assert.equal((await settled(f,id)).state,"blocked");assert.ok(f.store.getWorkerSession(f.child.id));
  assert.equal(f.store.getArtifact(artifact.artifactId).boundSessionId,"session:parent");
  (await f.service.retry(id));
  assert.equal((await settled(f,id)).state,"completed");
  assert.equal(f.store.selectOne("SELECT COUNT(*) AS count FROM artifact_ownership_operations").count,1);
});
test("failed cleanup retries using the same approval and exact deletion target",async t=>{
  const f=await fixture(t);const original=f.deletion.deleteSession;let failOnce=true;
  f.deletion.deleteSession=async(...args)=>{if(failOnce){failOnce=false;throw new Error("temporary failure");}return original(...args);};
  const result=await f.accept(await f.issue()),id=result.childDelivery.operationId;
  assert.equal((await settled(f,id)).state,"blocked");
  (await f.service.retry(id));const final=await settled(f,id);
  assert.equal(final.state,"completed",final.errorMessage);
  assert.equal(f.store.listWorkerSessionCompletionOperations(f.child.id).filter(op=>op.result==="succeeded").length,1);
});
test("paired native acceptance is actor-bound and device revocation is revalidated",async t=>{
  const f=await fixture(t),paired={type:"user",id:"user:paired-device:phone"};
  const receipt=await f.issue("paired",paired);
  await assert.rejects(()=>f.accept(receipt,actor),{code:"COMPLETION_INTENT_TARGET_MISMATCH"});
  await assert.rejects(async ()=>(await f.completion.approveFromUser(f.child.id,{requestId:receipt.requestId,intentToken:receipt.intentToken,idempotencyKey:"revoked"},paired,
    {revalidate:()=>{throw Object.assign(new Error("revoked"),{code:"DEVICE_REVOKED"});}})),{code:"DEVICE_REVOKED"});
  const accepted=await f.completion.approveFromUser(f.child.id,{requestId:receipt.requestId,intentToken:receipt.intentToken,idempotencyKey:"paired:actual"},paired);
  assert.equal((await settled(f,accepted.childDelivery.operationId)).state,"completed");
});
test("machine assessment and historical done tasks never enqueue automatic retirement",async t=>{
  const f=await fixture(t);const completion=new ChildDeliveryApprovalService({store:projectWorkspaceTestStore(f.store)});
  await assert.rejects(completion.issueMacOSIntent(f.child.id,{requestId:"legacy",interactionId:"legacy",
    uiSurface:"task_completion_confirmation", displayedWorkerSessionId:f.child.id},actor),{code:"CHILD_DELIVERY_REQUIRED"});
  await f.service.recover();assert.equal(f.store.selectAll("SELECT operation_id FROM child_session_delivery_operations WHERE state IN ('queued','running','waiting')").length,0);assert.ok(f.store.getWorkerSession(f.child.id));
});
test("approval and durable enqueue roll back together",async t=>{
  const f=await fixture(t),receipt=await f.issue();
  f.store.db.run("CREATE TRIGGER reject_child_approval BEFORE INSERT ON child_session_delivery_operations BEGIN SELECT RAISE(ABORT, 'enqueue unavailable'); END");
  await assert.rejects(()=>f.accept(receipt),/enqueue unavailable/);
  assert.notEqual(f.store.getWorkerSession(f.child.id).lifecycle_state,"done");
  assert.equal(f.store.getWorkerSessionCompletionIntentByRequest("direct_macos_ui_action",receipt.requestId).consumedOperationId,null);
});
test("new Artifact writes into an approved child are frozen, but parent writes are not",async t=>{
  const f=await fixture(t);const wake=f.service.wake;override(f.service,"wake",()=>{});
  const accepted=await f.accept(await f.issue());
  await assert.rejects(async ()=>(await f.artifacts.create(f.context,{scope:"session",boundSessionId:"session:child",title:"Late",content:"late"})),{code:"CHILD_DELIVERY_IN_PROGRESS"});
  const parentArtifact=await f.artifacts.create(f.context,{scope:"session",boundSessionId:"session:parent",title:"Parent",content:"safe"});
  assert.equal(parentArtifact.boundSessionId,"session:parent");
  f.service.wake=wake;await f.service.wake(accepted.childDelivery.operationId);
});
test("native route rejects unknown approval fields and does not accept a caller-supplied actor",async t=>{
  const f=await fixture(t);
  await assert.rejects(()=>handleChildTaskDeliveryHttp({request:{method:"POST"},response:{},url:new URL(`http://local/client/v1/worker-sessions/${f.child.id}/child-acceptance-intents`),
    prefix:"/client/v1",service:f.service,completion:f.completion,actor,revalidate:()=>{},readJson:async()=>({actor:{type:"user"}}),sendJson:()=>{}}),{code:"INVALID_INPUT"});
  await assert.rejects(()=>handleChildTaskDeliveryHttp({request:{method:"POST"},response:{},url:new URL("http://local/child-deliveries/id/retry"),
    writesAllowed:false,service:f.service,completion:f.completion,actor,revalidate:()=>{},readJson:async()=>({}),sendJson:()=>{}}),{code:"DEVELOPMENT_PREVIEW_READ_ONLY"});
});

test("authenticated paired gateway exposes the same records and rejects unauthorized requests",async t=>{
  const f=await fixture(t);
  const authority={authenticate(token){if(token!=="a".repeat(43)) throw Object.assign(new Error("denied"),{code:"DEVICE_AUTH_REQUIRED",status:401});return {deviceId:"phone"};}};
  const gateway=new ClientDeviceGateway(authority,{readAPI:{store:f.store},sessionAPI:{entityCommands:{childDelivery:{service:()=>f.service,completion:()=>f.completion}}}});
  const call=async(token="a".repeat(43))=>{
    let result;
    await gateway.handle({method:"GET",url:`/client/v1/worker-sessions/${f.parent.id}/child-deliveries?limit=5`,headers:{authorization:`Bearer ${token}`},
      socket:{encrypted:true,remoteAddress:"127.0.0.1"}}, {writeHead(status){this.status=status;},end(text){result={status:this.status,body:JSON.parse(text)};}});
    return result;
  };
  assert.deepEqual((await call()).body,{items:[],nextCursor:null});
  assert.equal((await call("b".repeat(43))).status,401);
});

test("active child waits for a completion event without polling or another acceptance",async t=>{
  const f=await fixture(t);
  f.store.upsertSession({...f.store.getSession("session:child"),status:"running"});
  const accepted=await f.accept(await f.issue()),id=accepted.childDelivery.operationId;
  assert.equal((await settled(f,id)).state,"waiting");assert.ok(f.store.getWorkerSession(f.child.id));
  f.store.upsertSession({...f.store.getSession("session:child"),status:"idle"});
  (await f.service.onRuntimeEvent("AgentTurnCompleted",{sessionId:"session:child"}));
  assert.equal((await settled(f,id)).state,"completed");
});

test("persisted approval and records survive database reload and startup recovery",async t=>{
  const f=await fixture(t);override(f.service,"wake",()=>{});
  const accepted=await f.accept(await f.issue()),id=accepted.childDelivery.operationId;
  await f.store.save();
  const restored=new CorptieStore(f.options);await restored.initialize({initializeRuntimeIndexes:false});
  t.after(()=>restored.close());
  let resumed;
  const deletion=new TaskDeletionService({store:projectWorkspaceTestStore(restored),authorize:async ({actor,task})=>actor?.type==="child_delivery" && (await resumed.authorizesCleanup(task.id,actor.id)),
    inspectWorktree:async()=>({status:"none",worktree:null}),removeWorktree:async()=>assert.fail("no Git"),
    deleteSession:async sessionId=>restored.deleteSession(sessionId),handleArtifacts:async()=>({disposition:"retain"})});
  resumed=new ChildTaskDeliveryService({readChildArtifacts:input=>restored.getChildArtifactReadPool().readChildArtifacts(input),store:projectWorkspaceTestStore(restored),gitWorkspaces:{},jobs:{},artifactService:f.artifacts,deletionService:deletion});
  await resumed.recover();await drainChildEffects(resumed);await resumed.inFlight.get(id);
  assert.equal((await resumed.read(id)).state,"completed");
  assert.equal((await resumed.listParentDeliveries(f.parent.id)).items[0].operationId,id);
  assert.deepEqual(restored.selectAll("PRAGMA foreign_key_check"),[]);
});

test("an Artifact create already preparing bytes cannot land in a retired child",async t=>{
  const f=await fixture(t);
  const creating=workingFile(f,"Concurrent","data").then(value=>({value}),error=>({error}));
  const result=await f.accept(await f.issue());
  const created=await creating;const final=await settled(f,result.childDelivery.operationId);
  if(final.state==="completed") {
    assert.equal(f.store.selectOne("SELECT COUNT(*) AS count FROM artifacts WHERE bound_session_id=?",[f.child.id]).count,0);
  } else {
    assert.ok(f.store.getWorkerSession(f.child.id));
    assert.equal(final.state,"blocked");
  }
  if(created.error) assert.ok(["CHILD_DELIVERY_IN_PROGRESS","ARTIFACT_TASK_NOT_FOUND","ARTIFACT_SCOPE_INVALID","ARTIFACT_CROSS_PROJECT_FORBIDDEN","ARTIFACT_TASK_FORBIDDEN"].includes(created.error.code),created.error.message);
});


test("cleanup recovery delivers missing Artifacts before deleting, using the original approval", async t => {
  const f=await fixture(t);
  const artifact=await workingFile(f,"Pending","deliver me");
  reply(f, fileLink(f, artifact));
  const wake=f.service.wake.bind(f.service);
  override(f.service,"wake",()=>Promise.resolve());
  const accepted=await f.accept(await f.issue("incomplete"));
  const id=accepted.childDelivery.operationId;
  let operation=(await f.service.repository.getOperation(id));
  operation=(await f.service.advance(operation,{state:"running",phase:"cleanup",progress:{codeDelivered:true,artifactsDelivered:false}}));
  f.service.wake=wake;
  const result=await f.deletion.requestAfterChildDelivery(operation);
  assert.equal(result.accepted,true);
  assert.ok(result.operation);
  await f.deletion.resumeChildDeliveryDeletion(result.operation.operationId,id);
  assert.equal((await f.deletion.getOperation(result.operation.operationId)).state,"succeeded");
  assert.equal(f.store.getArtifact(artifact.artifactId).boundSessionId,"session:parent");
  assert.equal(f.store.getWorkerSession(f.child.id),null);
});

test("startup resumes original deletion after worktree removal and artifact cleanup phase rejection", async t => {
  const f = await fixture(t);
  const retained = await workingFile(f, "Retained");
  reply(f, fileLink(f, retained));
  let first = true;
  f.deletion.handleArtifacts = async ({task, disposition, actor: deletionActor}) => {
    if (first) {
      first = false;
      f.store.markWorkerSessionWorktreeRemoved(task.id);
      throw Object.assign(new Error("交付阶段已变化。"), {code:"CHILD_DELIVERY_PHASE_CHANGED"});
    }
    return f.artifacts.disposeBoundArtifactsForWorkerSessionDeletion({...f.context,
      childDeliveryOperationId:deletionActor.id, revalidateUser:()=>f.service.assertAuthority(deletionActor.id)
    }, task.id, disposition);
  };
  const accepted = await f.accept(await f.issue("phase-recovery"));
  const id = accepted.childDelivery.operationId;
  const blocked = await settled(f, id);
  assert.equal(blocked.errorCode, "CHILD_DELIVERY_CLEANUP_FAILED");
  const deletionId = blocked.progress.deletionOperationId;
  assert.equal((await f.deletion.getOperation(deletionId)).stage, "artifact_cleanup");
  await f.service.recover();
  const completed = await settled(f, id);
  assert.equal(completed.state, "completed", completed.errorMessage);
  assert.equal(completed.progress.deletionOperationId, deletionId);
  assert.equal((await f.deletion.getOperation(deletionId)).state, "succeeded");
  assert.equal(f.store.getArtifact(retained.artifactId)?.boundSessionId, "session:parent");
});

test("startup resumes the original delivery and deletion after integration occupancy clears", async t => {
  const f = await fixture(t);
  reply(f, "已交付");
  let occupied = true;
  f.deletion.inspectWorktree = async () => ({status:"available",repositoryId:"repo",
    worktree:{worktreeId:"child",branchName:"child",headOid:"original",mergedIntoMain:true}});
  f.deletion.removeWorktree = async ({force,target}) => {
    assert.equal(force,false);
    assert.equal(target.worktreeId,"child");
    if (occupied) throw Object.assign(new Error("旧集成作业占用工作树"), {code:"ACTIVE_WORKTREE_INTEGRATION_JOB"});
    return {worktreeRemoved:true};
  };
  const {childDelivery} = await f.accept(await f.issue("integration-cleanup-recovery"));
  const blocked = await settled(f, childDelivery.operationId);
  assert.equal(blocked.errorCode, "CHILD_DELIVERY_CLEANUP_FAILED");
  const deletion = await f.deletion.getOperation(blocked.progress.deletionOperationId);
  assert.equal(deletion.errorCode, "ACTIVE_WORKTREE_INTEGRATION_JOB");
  occupied = false;
  await f.service.recover();
  const completed = await settled(f, childDelivery.operationId);
  assert.equal(completed.state, "completed", completed.errorMessage);
  assert.equal(completed.progress.deletionOperationId, deletion.operationId);
  assert.equal((await f.deletion.getOperation(deletion.operationId)).state, "succeeded");
});

test("cleanup recovery starts pending code delivery and does not delete until its job finishes", async t => {
  const f=await fixture(t);
  const wake=f.service.wake.bind(f.service);
  override(f.service,"wake",()=>Promise.resolve());
  const accepted=await f.accept(await f.issue("pending-code"));
  const id=accepted.childDelivery.operationId;
  let operation=(await f.service.repository.getOperation(id));
  operation=(await f.service.advance(operation,{state:"running",phase:"cleanup",progress:{codeDelivered:false,artifactsDelivered:false}}));
  let attempts=0,ready=false;
  f.service.ensureCodeDelivered=async()=>{attempts++;return ready;};
  f.service.wake=wake;
  const pending=await f.deletion.requestAfterChildDelivery(operation);
  assert.equal(pending.pendingDelivery,true);
  assert.equal(pending.operation,null);
  assert.equal(attempts,1);
  assert.ok(f.store.getWorkerSession(f.child.id));
  assert.equal(f.store.selectOne("SELECT COUNT(*) AS n FROM session_deletion_operations").n,0);
  ready=true;
  (await f.service.onRuntimeEvent("SessionRunCompleted",{sessionId:"session:child"}));
  const final=await settled(f,id);
  assert.equal(final.state,"completed",final.errorMessage);
  assert.equal(f.store.getWorkerSession(f.child.id),null);
  assert.equal(attempts,2);
});

test('reviewed preparation is single-flight and resumes from the same record after child becomes idle',async t=>{
 const f=await shadowReviewFixture(t);
 const prepare=f.service.prepareVersion.bind(f.service);let calls=0,busy=true;
 f.service.prepareVersion=async(...args)=>{calls++;if(busy)throw Object.assign(new Error('child still running'),{code:'TASK_HIERARCHY_BUSY'});return prepare(...args);};
 const one=f.service.executeShadowDeliveryEffect({workerSessionId:f.child.id}),two=f.service.executeShadowDeliveryEffect({workerSessionId:f.child.id});assert.equal(one,two);
 await assert.rejects(one,{code:'TASK_HIERARCHY_BUSY'});assert.equal(calls,1);
 assert.equal(f.store.selectOne('SELECT last_error FROM coordination_shadow_reclamation WHERE worker_session_id=?',[f.child.id]).last_error,'TASK_HIERARCHY_BUSY');
 busy=false;
 await f.service.onRuntimeEvent('AgentWorkCompleted',{sessionId:'session:child'});
 await drainChildEffects(f.service);
 const row=f.store.selectOne('SELECT operation_id FROM child_session_delivery_operations WHERE child_worker_session_id=?',[f.child.id]);
 assert.ok(row.operation_id);
 assert.equal(f.store.selectOne('SELECT COUNT(*) n FROM child_session_delivery_operations WHERE child_worker_session_id=?',[f.child.id]).n,1);
 assert.equal(f.store.selectOne('SELECT last_error FROM coordination_shadow_reclamation WHERE worker_session_id=?',[f.child.id]).last_error,null);
});

async function shadowReviewFixture(t) {
 const f=await fixture(t),now=new Date().toISOString();
 f.store.createLogicalSessionRoute({logicalSessionId:'session:parent',legacySessionId:'session:parent',providerId:'codex-app-server',providerThreadId:'main',providerSessionId:'session:parent',boundCwd:'/tmp'});
 openSummary(f);
  f.store.db.run(`INSERT INTO coordination_shadow_sessions(main_session_id,parent_worker_session_id,shadow_session_id,state,scope_json,created_at,updated_at) VALUES(?,?,?,'ready','["deliver_children"]',?,?)`,['session:parent',f.parent.id,'logical:shadow',now,now]);
 f.store.db.run(`INSERT INTO coordination_shadow_reports(report_id,main_session_id,shadow_session_id,source_turn_id,requirement_revision,body,created_at) VALUES(?,?,?,?,0,?,?)`,['review:auto','session:parent','logical:shadow','auto-turn','结果已检查',now]);
 f.store.db.run(`INSERT INTO coordination_shadow_reclamation(worker_session_id,main_session_id,shadow_session_id,report_id,phase,recovery_json,created_at,updated_at) VALUES(?,?,?,?,'delivery',?,?,?)`,[f.child.id,'session:parent','logical:shadow','review:auto',reviewedDispatch(f),now,now]);
 return f;
}

test('post-delivery purge failure never changes completed delivery into blocked or replays delivery',async t=>{
 const f=await shadowReviewFixture(t);
 let purges=0;f.service.reclaimChild=async()=>{purges++;throw new Error('temporary purge failure');};
 const operation=await f.service.requestShadowDelivery(f.child.id),result=await settled(f,operation.operationId);
 assert.equal(result.state,'completed',result.errorMessage);
 const errors=[];const purge=new CoordinationEffectDispatcher({store:f.service.store,handlers:{'child.reclaim':({workerSessionId})=>f.service.reclaimChild(workerSessionId)},onError:e=>errors.push(e)});
 await purge.drain();await purge.close();assert.equal(purges,1);assert.equal(errors[0].message,'temporary purge failure');
 assert.equal((await f.service.repository.getOperation(operation.operationId)).state,'completed');
 assert.equal(f.store.getWorkerSession(f.child.id),null);
});

test('a confirmed cleanup refusal retries the existing delivery only on explicit retry',async t=>{
 const f=await shadowReviewFixture(t);
 const deletion=f.deletion.deleteSession;let fail=true,attempts=0;
 f.deletion.deleteSession=async(...args)=>{attempts++;if(fail){fail=false;throw Object.assign(new Error('cleanup refused before execution'),{dispatchState:'not_sent'});}return deletion(...args);};
 const operation=await f.service.requestShadowDelivery(f.child.id);
 assert.equal((await settled(f,operation.operationId)).state,'blocked');assert.equal(attempts,1);
 await drainChildEffects(f.service);assert.equal(attempts,1,'no automatic external cleanup replay');
 await f.service.retry(operation.operationId);
 assert.equal((await settled(f,operation.operationId)).state,'completed');
 assert.equal(f.store.getWorkerSession(f.child.id),null);
 assert.equal(f.store.selectOne('SELECT COUNT(*) n FROM child_session_delivery_operations').n,1);
});

test('unknown cleanup preserves its original receipt and never retries external deletion',async t=>{
 const f=await fixture(t);let attempts=0;
 f.deletion.deleteSession=async()=>{attempts++;throw Object.assign(new Error('lost external response'),{code:'WORKSPACE_EFFECT_OUTCOME_UNKNOWN',outcome:'unknown'});};
 const accepted=await f.accept(await f.issue('unknown-cleanup'));
 await assert.rejects(settled(f,accepted.childDelivery.operationId),{code:'CHILD_DELIVERY_RECEIPT_MISSING'});
 const current=await f.service.getOperation(accepted.childDelivery.operationId);
 assert.equal(current.state,'blocked');assert.match(current.errorMessage,/清理会话.*lost external response/);assert.equal(attempts,1);
 await f.service.recover();await drainChildEffects(f.service);assert.equal(attempts,1);
 await assert.rejects(f.service.retry(current.operationId),{code:'CHILD_DELIVERY_RECEIPT_MISSING'});
 assert.ok(f.store.getWorkerSession(f.child.id));
});

test("a competing commit releases only deliveries waiting for its repository", async t => {
  const f = await shadowReviewFixture(t);
  const snapshot = await f.service.captureVersion(f.child.id);
  f.store.db.run(`INSERT INTO session_delivery_worktrees (worker_session_id,repository_id,worktree_id,startup_operation_id,created_at,updated_at)
    VALUES (?,'repo:one','tree:child','startup', 'now','now')`, [f.child.id]);
  f.service.prepareVersion = async () => snapshot;
  let attempts = 0;
  f.service.ensureCodeDelivered = async () => {
    if (++attempts === 1) throw Object.assign(new Error("commit in progress"), {code:"REPOSITORY_BUSY",waitingForDirectCommit:true});
    return false;
  };
  f.service.onShadowBlocked = () => assert.fail("a commit wait must not wake the shadow for a decision");
  const { operationId } = await f.service.requestShadowDelivery(f.child.id);
  const first = await settled(f, operationId);
  assert.equal(first.state, "waiting");
  assert.equal(first.errorCode, "REPOSITORY_COMMIT_IN_PROGRESS");
  (await f.service.onRepositoryCommitReleased("repo:other"));
  (await f.service.onRuntimeEvent("SessionRunCompleted", {sessionId:"session:child"}));
  assert.equal(f.service.inFlight.size, 0);
  (await f.service.onRepositoryCommitReleased("repo:one"));
  assert.equal((await settled(f, operationId)).errorCode, null);
  assert.equal(attempts, 2);
  assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM child_session_delivery_operations").n, 1);
});

test("recovery revisits historical repository contention without a second delivery or approval", async t => {
  const f = await shadowReviewFixture(t);
  f.service.ensureCodeDelivered = async () => false;
  const { operationId } = await f.service.requestShadowDelivery(f.child.id);
  const waiting = await settled(f, operationId);
  (await f.service.advance(waiting, {state:"blocked",errorCode:"REPOSITORY_BUSY",errorMessage:"A standalone commit is running."}));
  await f.service.recover();
  const resumed = await settled(f, operationId);
  assert.equal(resumed.state, "waiting");
  assert.equal(resumed.errorCode, null);
  assert.equal(resumed.approvalOperationId, waiting.approvalOperationId);
});

test("a snapshot child merged independently can finish its paused delivery", async t => {
  const f = await fixture(t);
  const git = {repositoryId:"repo:one",worktreeId:"tree:child",parentWorktreeId:"tree:parent",headOid:"accepted"};
  const operation = {snapshot:{git},progress:{gitJobId:"job:original"}};
  f.service.store = {getGitWorktree:async id => {
    assert.equal(id, git.parentWorktreeId);
    return {path:f.directory, branchName:"task/parent"};
  }};
  let merged = false;
  f.service.gitWorkspaces = {gitOutput:async () => "changed-tree",runGit:async (path,args) => {
    assert.equal(path, f.directory);
    assert.deepEqual(args, ["merge-base","--is-ancestor",git.headOid,"HEAD"]);
    if (!merged) throw Object.assign(Error("not merged"),{code:1});
  }};
  f.service.jobs = {get:async () => ({status:"paused",phase:"conflict"})};
  await assert.rejects(f.service.ensureCodeDelivered(operation), {code:"CHILD_DELIVERY_GIT_PAUSED"});
  merged = true;
  assert.deepEqual(await f.service.ensureCodeDelivered(operation), {headOid:"accepted", targetBranch:"task/parent"});
});

test("only the accepted parent worktree change wakes the original paused delivery", async t => {
  const f = await shadowReviewFixture(t);
  f.service.ensureCodeDelivered = async () => false;
  const {operationId} = await f.service.requestShadowDelivery(f.child.id);
  const waiting = await settled(f, operationId);
  await f.service.advance(waiting, {state:"blocked",errorCode:"CHILD_DELIVERY_GIT_PAUSED",
    snapshot:{...waiting.snapshot,git:{parentWorktreeId:"tree:parent"}},progress:{gitJobId:"job:old"}});
  await f.service.onRuntimeEvent("GitWorktreeChanged", {worktreeId:"tree:other"});
  assert.equal((await f.service.getOperation(operationId)).state, "blocked");
  await f.service.onRuntimeEvent("GitWorktreeChanged", {worktreeId:"tree:parent"});
  const resumed = await f.service.getOperation(operationId);
  assert.equal(resumed.state, "queued");
  assert.equal(resumed.progress.gitJobId, "job:old");
  assert.equal(resumed.approvalOperationId, waiting.approvalOperationId);
});

test("resource release resumes only the bound Git job; queued child input survives until after Git", async t => {
  const f = await fixture(t);
  const git = {repositoryId:"repo:one",worktreeId:"tree:child",parentWorktreeId:"tree:parent",headOid:"accepted"};
  const job = {id:"job:original",repositoryId:git.repositoryId,status:"paused",phase:"awaiting_session_idle",
    plan:{sourceWorktreeIds:[git.worktreeId],targetWorktreeId:git.parentWorktreeId,
      items:[{worktreeId:git.worktreeId,sourceHeadBefore:git.headOid}]},waitingForSession:{code:"TASK_HIERARCHY_BUSY"}};
  const operation = {operationId:"delivery:original",workerSessionId:f.child.id,phase:"code",snapshot:{git},progress:{gitJobId:job.id}};
  const attempts = [];
  f.service.jobs = {get:() => job,retry:id => attempts.push(id),createAcceptedChildDelivery:() => assert.fail("duplicate Git job")};
  const actualPort=f.service.store;
  f.service.store=new Proxy(actualPort,{get(target,key){if(key==='getGitWorktree')return async()=>({path:f.directory});const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value;}});
  f.service.gitWorkspaces.runGit = async () => {throw Object.assign(Error("not merged"),{code:1});};
  override(f.service, "assertAuthority", id => assert.equal(id, operation.operationId));
  f.store.createWorkspace({workspaceId:"workspace:merge",kind:"linkedLocal",ownership:"userManaged",rootPath:f.directory});
  f.store.db.run("INSERT INTO git_repositories(repository_id,workspace_id,common_git_dir,discovered_at,last_validated_at) VALUES (?,?,?,?,?)",
    [git.repositoryId,"workspace:merge",join(f.directory,".git"),"now","now"]);
  const sibling = f.store.createWorktreeIntegrationJob({id:"job:sibling",repositoryId:git.repositoryId,
    status:"paused",phase:"conflict",planFingerprint:"pinned",details:{currentWorktreeId:"tree:sibling",
      plan:{targetWorktreeId:git.parentWorktreeId,reservedWorktreeIds:[git.parentWorktreeId,"tree:sibling"],
        items:[{worktreeId:"tree:sibling",mergeStatus:"conflict"}]}}});
  for (const progress of [operation.progress,{}]) {
    await assert.rejects((f.service.ensureCodeDelivered({...operation,progress})),
      error => error.code === "REPOSITORY_BUSY" && error.message.includes(sibling.id));
  }
  job.status="queued";
  await assert.rejects(f.service.ensureCodeDelivered(operation),
    error=>error.code==="REPOSITORY_BUSY" && error.message.includes(sibling.id));
  job.status="paused";
  assert.deepEqual(attempts, []);
  f.store.updateWorktreeIntegrationJob(sibling.id,{status:"completed"});
  f.service.hierarchy.assertIdle = () => { throw Object.assign(new Error("running"),{code:"TASK_HIERARCHY_BUSY"}); };
  await assert.rejects((f.service.ensureCodeDelivered(operation)), {code:"TASK_HIERARCHY_BUSY"});
  assert.deepEqual(attempts, []);
  f.service.hierarchy.assertIdle = (ids, includeQueued) => {
    assert.deepEqual(ids, [git.worktreeId]);
    assert.equal(includeQueued, false);
  };
  f.store.createWorktreeIntegrationJob({id:job.id,repositoryId:git.repositoryId,status:job.status,phase:job.phase,planFingerprint:'original',details:{plan:job.plan,waitingForSession:job.waitingForSession}});
  f.store.enqueueAgentTask({operationId:'operation:queued-during-delivery',sessionId:'session:child',agentId:f.agent.agentId,kind:'user',priority:10,text:'queued child input',source:{type:'desktop'}});
  (await f.service.assertDeliveryIdle(operation));
  (await assert.rejects(async () => (await f.service.assertDeliveryIdle({...operation, phase:"artifacts"})), {code:"TASK_HIERARCHY_BUSY"}));
  assert.equal(await f.service.ensureCodeDelivered(operation), false);
  job.phase = "awaiting_repository_commit";
  job.waitingForSession = null;
  f.service.gitWorkspaces.assertDirectCommitAvailable = () => { throw Object.assign(new Error("commit in progress"), {code:"REPOSITORY_BUSY",waitingForDirectCommit:true}); };
  await assert.rejects((f.service.ensureCodeDelivered(operation)), {code:"REPOSITORY_BUSY",waitingForDirectCommit:true});
  assert.deepEqual(attempts, [job.id]);
  f.service.gitWorkspaces.assertDirectCommitAvailable = () => {};
  assert.equal(await f.service.ensureCodeDelivered(operation), false);
  job.phase = "conflict"; job.error = "Resolve file.js";
  await assert.rejects((f.service.ensureCodeDelivered(operation)), error => error.code === "CHILD_DELIVERY_GIT_PAUSED" && error.message.includes("file.js"));
  job.failureDiagnostic = {code:"UNTRACKED_MERGE_DECISION_REQUIRED",message:"file.js 需要选择版本"};
  await assert.rejects(f.service.ensureCodeDelivered(operation), {code:"UNTRACKED_MERGE_DECISION_REQUIRED"});
  delete job.failureDiagnostic;
  Object.assign(job.plan.items[0],{mergeStatus:"conflict",conflictFiles:["file.js"]});
  let launches = 0;
  override(f.service,"advance",(_op, patch) => Object.assign(operation,patch));
  f.service.jobs.resolveConflictWithAgent = async id => {
    assert.equal(id, job.id);
    launches++;
    job.phase = "conflict_resolution_running";
    job.conflictResolution = {sessionId:"session:resolver",status:"running"};
    return job;
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(f.service.ensureCodeDelivered(operation),error =>
      error.code === "CHILD_DELIVERY_RESOLVING_CONFLICT" && error.message.includes("session:resolver"));
  }
  job.conflictAutomation = {status:"blocked",failureReason:"resolution timed out"};
  await assert.rejects(f.service.ensureCodeDelivered(operation),error =>
    error.code === "CHILD_DELIVERY_CONFLICT_FAILED" && error.message.includes("timed out"));
  assert.equal(launches,1);
  job.phase = "awaiting_session_idle";job.plan.targetWorktreeId = "tree:other";
  job.waitingForSession = {code:"TASK_HIERARCHY_BUSY"};
  await assert.rejects((f.service.ensureCodeDelivered(operation)), {code:"CHILD_DELIVERY_GIT_PAUSED"});
  job.plan.targetWorktreeId = git.parentWorktreeId;job.plan.items[0].sourceHeadBefore = "older";
  await assert.rejects((f.service.ensureCodeDelivered(operation)), {code:"CHILD_DELIVERY_GIT_PAUSED"});
  assert.deepEqual(attempts, [job.id, job.id]);
});

test("a renewed shadow review reuses its blocked delivery only after its evidence is current", async t => {
  const f = await shadowReviewFixture(t);
  const current = f.store.selectOne("SELECT recovery_json FROM coordination_shadow_reclamation WHERE worker_session_id=?",[f.child.id]);
  f.service.ensureCodeDelivered = async () => false;
  const { operationId } = await f.service.requestShadowDelivery(f.child.id);
  const waiting = await settled(f, operationId);
  (await f.service.advance(waiting, {state:"blocked",errorCode:"SHADOW_REVIEW_CHANGED"}));
  f.store.db.run("UPDATE coordination_shadow_reclamation SET recovery_json=? WHERE worker_session_id=?",
    [JSON.stringify({latestDispatchId:"dispatch:obsolete"}), f.child.id]);
  await f.service.requestShadowDelivery(f.child.id);
  assert.equal((await settled(f, operationId)).state, "blocked");
  f.store.db.run("UPDATE coordination_shadow_reclamation SET recovery_json=? WHERE worker_session_id=?",
    [JSON.stringify({latestDispatchId:"dispatch:reviewed",evidence:["stale"]}),f.child.id]);
  await f.service.requestShadowDelivery(f.child.id);
  assert.equal((await settled(f,operationId)).state,"blocked");
  f.store.db.run("UPDATE coordination_shadow_reclamation SET recovery_json=? WHERE worker_session_id=?", [current.recovery_json,f.child.id]);
  await f.service.requestShadowDelivery(f.child.id);
  assert.equal((await settled(f, operationId)).state, "waiting");
});

test("a preparation policy failure names the path and waits for changes to that worktree", async t => {
  const f = await shadowReviewFixture(t);
  const snapshot = await f.service.captureVersion(f.child.id);
  f.store.db.run(`INSERT INTO session_delivery_worktrees (worker_session_id,repository_id,worktree_id,startup_operation_id,created_at,updated_at)
    VALUES (?,'repo:one','tree:child','startup','now','now')`, [f.child.id]);
  let attempts = 0;
  f.service.prepareVersion = async () => {
    if (++attempts === 1) throw Object.assign(new Error("packages/server-auth/node_modules/better-sqlite3/README.md"), {code:"GIT_ARTIFACT_POLICY_REJECTED"});
    return snapshot;
  };
  override(f.service,"wake",() => Promise.resolve());
  await assert.rejects((f.service.requestShadowDelivery(f.child.id)), {code:"GIT_ARTIFACT_POLICY_REJECTED"});
  assert.match(f.store.selectOne("SELECT last_error FROM coordination_shadow_reclamation WHERE worker_session_id=?", [f.child.id]).last_error, /better-sqlite3\/README\.md/);
  (await f.service.onRuntimeEvent("SessionRunCompleted", {sessionId:"session:child"}));
  (await f.service.onRuntimeEvent("WorktreeIntegrationJobChanged", {job:{id:"job:sibling",repositoryId:"repo:one",status:"paused"}}));
  (await f.service.onRuntimeEvent("GitWorktreeChanged", {worktreeId:"tree:other"}));
  assert.equal(f.service.preparing.size, 0);
  (await f.service.onRepositoryCommitReleased("repo:one", "tree:child"));
  await drainChildEffects(f.service);
  const created=f.store.selectOne("SELECT child_worker_session_id FROM child_session_delivery_operations WHERE child_worker_session_id=?",[f.child.id]);
  assert.equal(created.child_worker_session_id, f.child.id);
  assert.equal(attempts, 2);
});

test("thirty child files deliver one fixed report, protect a screenshot and physically remove 28 drafts", async t => {
  const f = await fixture(t);
  const files = [];
  for (let i = 0; i < 30; i++) files.push(await workingFile(f, `File${i}`, `payload-${i}`));
  const paths = files.map(file => join(f.artifacts.contentRoot, f.store.getArtifactVersion(file.artifactId, 1).storageKey));
  const parentSession = "session:parent";
  reply(f, fileLink(f, files[1]), "original-link", parentSession);
  reply(f, fileLink(f, files[2]), "interim");
  reply(f, fileLink(f, files[0]));
  assert.deepEqual((await f.service.previewArtifacts(f.store.getWorkerSession(f.child.id))).counts, {deliver:1,retain:1,purge:28,legacy:0});
  const historyReads = [], readVersions = f.service.artifactVersions.bind(f.service);
  override(f.service, "artifactVersions", ids => { historyReads.push(...ids); return readVersions(ids); });
  await f.service.captureVersion(f.child.id, 1);
  assert.equal(historyReads.length, 30);
  historyReads.length = 0;
  const captured = await f.service.captureVersion(f.child.id);
  assert.equal(historyReads.length, 0);
  f.service.artifactVersions = readVersions;
  assert.deepEqual(captured.artifacts.map(pin => pin.artifactId), [files[0].artifactId]);
  const progress = new CoordinationProgressService(f.store);
  const batch = progress.ensure({parent:f.parent,logicalSessionId:f.parent.id},"acceptance-turn");
  f.store.db.run("INSERT INTO coordination_progress_assignments(batch_id,assignment_id,worker_session_id,created_at) VALUES(?,?,?,?)",
    [batch.batch_id,"selected",f.child.id,batch.created_at]);
  const receipt = await f.accept(await f.issue());
  const final = await settled(f, receipt.childDelivery.operationId);
  assert.deepEqual(progress.facts(batch)[0].deliverables.map(file=>file.artifactId), [files[0].artifactId]);
  assert.equal(final.state, "completed", final.errorMessage);
  const delivery = (await f.service.read(final.operationId));
  assert.deepEqual(delivery.artifacts.map(file => file.artifactId), [files[0].artifactId]);
  assert.equal(delivery.cleanupPending, false, JSON.stringify({
    artifacts: f.store.selectAll("SELECT artifact_id,last_error FROM child_artifact_sweep WHERE last_error IS NOT NULL"),
    files: f.store.selectAll("SELECT storage_key,last_error FROM child_artifact_cleanup_files WHERE worker_session_id=?", [f.child.id])
  }));
  const api = new ClientResourceAPI({store:projectWorkspaceTestStore(f.store),artifacts:f.artifacts});
  assert.deepEqual((await api.list(new URLSearchParams({status:"delivered"}))).items.map(item=>[item.id,item.matchedVersion]),
    [[files[0].artifactId,1]]);
  assert.equal(f.store.getArtifact(files[1].artifactId).boundSessionId, "session:child");
  assert.ok(!f.store.listArtifactReferences({artifactId:files[1].artifactId}).some(ref=>ref.relation==="handoff" && ref.sessionId==="session:parent"));
  const retained = f.store.getArtifactVersion(files[1].artifactId,1);
  assert.equal(await readFile(join(f.artifacts.contentRoot,retained.storageKey),"utf8"), "payload-1");
  for (const [index, file] of files.entries()) {
    await assert.rejects(access(paths[index]), {code:"ENOENT"});
    if (index < 2) continue;
    assert.equal(f.store.getArtifact(file.artifactId),null);
    assert.equal(f.store.selectOne("SELECT 1 FROM artifact_search_rows WHERE artifact_id=?", [file.artifactId]),null);
  }
  reply(f, "引用已移除", "original-link", parentSession);
  await f.artifacts.childCleanup.drain();
  assert.equal(f.store.getArtifact(files[1].artifactId),null);
  await assert.rejects(access(join(f.artifacts.contentRoot,retained.storageKey)), {code:"ENOENT"});
  assert.deepEqual(f.store.selectAll("PRAGMA foreign_key_check"), []);
});

test("keep a fixed older version across devices and reclaim a document cycle after the last keep is released", async t => {
  const f = await fixture(t), owner={deviceId:"device-one"}, peer={deviceId:"device-two"};
  const api = new ClientResourceAPI({store:projectWorkspaceTestStore(f.store),artifacts:f.artifacts});
  const first = await workingFile(f, "diagram");
  const second = await workingFile(f, "doc", fileLink(f, first));
  await f.artifacts.publishVersion(f.context, first.artifactId, {content:fileLink(f,second)});
  const pin = f.store.getArtifactVersion(first.artifactId,1);
  const keep = {action:"keep",version:pin.version,expectedRevision:f.store.getArtifact(first.artifactId).resourceVersion};
  await api.command(owner, first.artifactId, keep);
  const replay = await api.command(peer, first.artifactId, keep);
  assert.equal(replay.versions.find(v=>v.version===1).isKept,true);
  await assert.rejects(api.command(peer, first.artifactId, {...keep, version:3}), {code:"RESOURCE_VERSION_NOT_FOUND"});
  reply(f,"调查已完成");
  const received = await f.accept(await f.issue());
  const final = await settled(f,received.childDelivery.operationId);
  assert.equal(final.state,"completed",final.errorMessage);
  assert.deepEqual((await f.service.read(final.operationId)).artifacts,[]);
  const kept = (await api.list(new URLSearchParams({status:"kept"}))).items;
  assert.deepEqual(kept.map(item=>[item.id,item.matchedVersion]), [[first.artifactId,1]]);
  assert.ok(f.store.getArtifact(second.artifactId));
  await api.command(peer,first.artifactId,{...keep,action:"unkeep",expectedRevision:kept[0].revision});
  await f.artifacts.childCleanup.drain();
  assert.equal(f.store.getArtifact(first.artifactId),null);
  assert.equal(f.store.getArtifact(second.artifactId),null);
});

test("legacy required file types do not block acceptance; explicit acceptance can still deliver a pinned PDF", async t => {
  const f = await fixture(t);
  const original = await f.artifacts.create(f.context,{scope:"session",boundSessionId:"session:child",title:"Original",content:"source bytes"});
  const file = await workingFile(f,"Report","pdf body",{mimeType:"application/pdf"});
  const now = new Date().toISOString();
  f.store.db.run(`INSERT INTO session_coordination_dispatches(dispatch_id,source_session_id,parent_worker_session_id,source_role_id,idempotency_key,
    request_json,runtime_json,mode_at_admission,target_worker_session_id,status,created_at,updated_at) VALUES('dispatch:pdf','parent',?,'worker','pdf',?,'{}',0,?,'completed',?,?)`,
    [f.parent.id,JSON.stringify({requiredFileTypes:["application/pdf"]}),f.child.id,now,now]);
  reply(f,"只完成了调查");
  assert.ok(await f.issue());
  assert.ok(f.store.getWorkerSession(f.child.id));
  reply(f,fileLink(f,file));
  const accepted = await f.accept(await f.issue("ready"));
  const final = await settled(f,accepted.childDelivery.operationId);
  assert.equal(final.state,"completed",final.errorMessage);
  assert.deepEqual((await f.service.read(final.operationId)).artifacts.map(pin=>pin.artifactId),[file.artifactId]);
  assert.equal(f.store.getArtifact(original.artifactId).boundSessionId,"session:child");
  assert.equal(await readFile(join(f.artifacts.contentRoot,f.store.getArtifactVersion(original.artifactId,1).storageKey),"utf8"),"source bytes");
});

test("retirement purges detached drafts but leaves files reassigned after staging with their new owner", async t => {
  const f = await fixture(t);
  const detached = await workingFile(f, "Detached"), reassigned = await workingFile(f, "Reassigned");
  // A migrated publication holds a restrictive foreign key to the child's grant.
  f.store.db.run(`INSERT INTO artifact_worker_publish_operations
    (actor_scope_id,project_id,worker_session_id,idempotency_key,request_fingerprint,artifact_id,reference_id,version,created_at)
    SELECT 'worker',project_id,worker_session_id,'publish',request_fingerprint,artifact_id,reference_id,1,created_at
    FROM artifact_worker_create_operations WHERE artifact_id=?`, [detached.artifactId]);
  assert.equal(f.store.db.getRowsModified(), 1);
  const deletion = f.deletion.deleteSession;
  f.deletion.deleteSession = async (id, options) => {
    assert.equal(id, f.child.id);
    assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM child_artifact_lifecycle WHERE retired_worker_session_id=?", [id]).n, 2);
    f.store.db.run("UPDATE artifacts SET bound_session_id=? WHERE artifact_id=?", [f.parent.id, reassigned.artifactId]);
    await deletion(id, options);
    // Exercise the same projection retirement page that a resumed erasure runs.
    const job = { sessionId:id, logicalSessionId:id, workerSessionId:id, cleanupStage:logicalSessionCleanupStage };
    f.store.runInTransaction(() => eraseSessionRowsPage(f.store, job));
    assert.equal(f.store.getArtifact(detached.artifactId).boundSessionId, null);
    assert.equal(f.store.selectOne("SELECT 1 FROM artifact_worker_publish_operations WHERE worker_session_id=?", [id]), null);
  };
  const accepted = await f.accept(await f.issue());
  const final = await settled(f, accepted.childDelivery.operationId);
  assert.equal(final.state, "completed", final.errorMessage);
  assert.equal((await f.service.read(final.operationId)).cleanupPending, false);
  assert.equal(f.store.getArtifact(detached.artifactId), null);
  assert.equal(f.store.getArtifact(reassigned.artifactId).boundSessionId, f.parent.id);
  const version = f.store.getArtifactVersion(reassigned.artifactId, 1);
  assert.equal(await readFile(join(f.artifacts.contentRoot, version.storageKey), "utf8"), "Reassigned");
  assert.equal(f.store.selectOne("SELECT retired_worker_session_id FROM child_artifact_lifecycle WHERE artifact_id=?",
    [reassigned.artifactId]).retired_worker_session_id, null);
});

test("physical deletion failure survives a database reopen and retries only the outstanding stored file", async t => {
  const f=await fixture(t);
  const file=await workingFile(f,"temporary");
  const key=f.store.getArtifactVersion(file.artifactId,1).storageKey, path=join(f.artifacts.contentRoot,key);
  await rename(path, path+".held");
  await mkdir(path);
  const accepted=await f.accept(await f.issue());
  const final=await settled(f,accepted.childDelivery.operationId);
  assert.equal(final.state,"completed",final.errorMessage);
  assert.equal((await f.service.read(final.operationId)).cleanupPending,true);
  assert.equal(f.store.getArtifact(file.artifactId),null);
  assert.ok(f.store.selectOne("SELECT last_error FROM child_artifact_cleanup_files WHERE storage_key=?",[key]).last_error);
  await rmdir(path);
  await rename(path+".held",path);
  const reopened=new CorptieStore(f.options);
  await reopened.initialize({initializeRuntimeIndexes:false});
  t.after(()=>reopened.close());
  const resumed=new ArtifactService({store:projectWorkspaceTestStore(reopened),contentRoot:f.artifacts.contentRoot});
  await resumed.initialize({performMaintenance:false});
  const metrics=await resumed.childCleanup.drain(f.child.id);
  assert.deepEqual(metrics,{releasedFiles:1,releasedBytes:Buffer.byteLength("temporary")});
  assert.equal(await resumed.childCleanup.pending(f.child.id),false);
  assert.deepEqual(await resumed.childCleanup.drain(f.child.id),{releasedFiles:0,releasedBytes:0});
  await assert.rejects(access(path),{code:"ENOENT"});
});

test("the parent receives v3 while v1 and v4 remain distinct, and a legacy v1 operation recaptures all inputs", async t => {
  const f=await fixture(t);
  const file=await workingFile(f,"Versions","one");
  for (const content of ["two","three","four"]) await f.artifacts.publishVersion(f.context,file.artifactId,{content});
  await workingFile(f,"Scratch","only a draft");
  f.store.upsertTimelineItemProjection("session:child",{id:"final",type:"agentMessage",presentationRole:"final_answer",
    status:"completed",text:"Versions",createdAt:new Date().toISOString(),
    rawMetadataJSON:JSON.stringify({artifacts:[{artifactId:file.artifactId,version:3}]})});
  (await f.artifacts.createReference(f.context,file.artifactId,{sessionId:"session:parent",relation:"research_evidence",versionPolicy:"fixed",version:1}));
  const legacy=await f.service.captureVersion(f.child.id,1);
  assert.equal(legacy.version,1);
  assert.equal(legacy.artifacts.length,2);
  assert.ok(legacy.artifacts.every(pin=>!Object.hasOwn(pin,"disposition")));
  const accepted=await f.accept(await f.issue());
  const final=await settled(f,accepted.childDelivery.operationId);
  assert.equal(final.state,"completed",final.errorMessage);
  const [pinned]=(await f.service.read(final.operationId)).artifacts;
  assert.deepEqual([pinned.artifactId,pinned.version],[file.artifactId,3]);
  assert.deepEqual(f.store.listArtifactReferences({artifactId:file.artifactId}).filter(r=>r.sessionId==="session:parent").map(r=>r.pinnedVersion).sort(),[1,3]);
  assert.equal(f.store.getArtifact(file.artifactId).currentVersion,4);
});

test("a different delivery or a changed private version cannot reuse the original transfer receipt", async t => {
  const f = await fixture(t);
  const file = await workingFile(f, "Private", "one");
  for (const content of ["two", "three"]) await f.artifacts.publishVersion(f.context, file.artifactId, { content });
  const select = version => f.store.upsertTimelineItemProjection(f.child.id, {
    id:"final", type:"agentMessage", presentationRole:"final_answer", status:"completed",
    text:"Private", createdAt:new Date().toISOString(), rawMetadataJSON:JSON.stringify({artifacts:[{artifactId:file.artifactId,version}]})
  });
  select(2);
  override(f.service, "wake", async () => {});
  const accepted = await f.accept(await f.issue());
  const queued = await f.service.repository.getOperation(accepted.childDelivery.operationId);
  const operation = await f.service.advance(queued, {
    state:"running", phase:"artifacts", progress:{...queued.progress, codeDelivered:true}
  });
  await f.artifacts.transferChildDeliveryArtifact(operation, operation.snapshot.artifacts[0],
    () => f.service.assertAuthority(operation.operationId));
  const refresh = op => f.service.captureVersion(f.child.id, 2, null, op);
  await assert.rejects(refresh({...operation, operationId:"unrelated"}), {code:"CHILD_ARTIFACT_VERSION_UNAVAILABLE"});
  assert.equal((await refresh(operation)).artifacts[0].deliveryVersions[0].version, 2);
  select(3);
  await assert.rejects(refresh(operation), {code:"CHILD_ARTIFACT_VERSION_UNAVAILABLE"});
});

test("binary deliverable attachments keep nested drafts; wrong-Project and missing pins never become dependencies", async t => {
  const f=await fixture(t);
  const dependency=await workingFile(f,"Image","bytes");
  const target={artifactId:dependency.artifactId,version:1,contentHash:f.store.getArtifactVersion(dependency.artifactId,1).contentHash};
  const report=await workingFile(f,"Report","PDF",{mimeType:"application/pdf",attachments:[target]});
  const other=f.store.createProject({name:"Other"});
  await assert.rejects((f.artifacts.create({...f.context,projectId:other.id},{scope:"project",title:"Invalid",content:"PDF",mimeType:"application/pdf",attachments:[target]})),
    {code:"ARTIFACT_ATTACHMENT_INVALID"});
  reply(f,fileLink(f,report));
  const accepted=await f.accept(await f.issue());
  assert.equal((await settled(f,accepted.childDelivery.operationId)).state,"completed");
  assert.ok(f.store.getArtifact(dependency.artifactId));
  assert.equal(f.store.getArtifact(dependency.artifactId).boundSessionId,"session:child");
  assert.equal(f.store.selectOne("SELECT count(*) AS n FROM artifact_consumer_pins WHERE kind='delivery' AND artifact_id=?",[dependency.artifactId]).n,0);
  assert.equal(f.store.selectOne("SELECT count(*) AS n FROM artifact_consumer_pins WHERE kind='document' AND artifact_id=?",[dependency.artifactId]).n,1);
});

test("unversioned legacy links resolve at message write and retain that pin through an echo and later publication", async t => {
  const f=await fixture(t), file=await workingFile(f,"linked");
  const original=`[document](${file.artifactId})`;
  reply(f,original);
  await f.artifacts.publishVersion(f.context,file.artifactId,{content:"newer draft"});
  reply(f,original+"。");
  const selected=await f.service.captureVersion(f.child.id);
  assert.deepEqual(selected.artifacts[0].deliveryVersions,[{version:1}]);
  reply(f,"`"+original+"`");
  assert.deepEqual((await f.service.captureVersion(f.child.id)).artifacts,[]);
});

test("grandparent message survives two levels of reclamation without inheriting the other child's drafts", async t => {
  const f=await fixture(t,"codex-app-server",true);
  const saved=await workingFile(f,"Saved"), transient=await workingFile(f,"Disposable");
  for (const [sessionId,task] of [["session:root",f.grandparent]]) {
    f.store.upsertSession({id:sessionId,title:task.title,provider:"codex-app-server",status:"idle",sessionKind:"worker",projectId:f.project.id,workerSessionId:task.id,agentId:f.agent.agentId});
    f.store.bindSessionToWorkerSession(sessionId,task.id,f.project.id);
  }
  reply(f,fileLink(f,saved),"root-link","session:root");
  reply(f,[fileLink(f,saved),fileLink(f,transient)].join("\n"));
  const accepted=await f.accept(await f.issue("child"));
  assert.equal((await settled(f,accepted.childDelivery.operationId)).state,"completed");
  reply(f,"代码改动已交付。","middle-final","session:parent");
  const intent=await f.completion.issueUserIntent(f.parent.id,{requestId:"request:parent",interactionId:"click:parent",
    uiSurface:"child_delivery_confirmation",displayedWorkerSessionId:f.parent.id,displayedTaskTitle:f.parent.title},actor);
  const parent=await f.completion.approveFromUser(f.parent.id,{requestId:intent.requestId,intentToken:intent.intentToken,idempotencyKey:"accept-parent"},actor);
  const final=await settled(f,parent.childDelivery.operationId);
  assert.equal(final.state,"completed",final.errorMessage);
  assert.equal(f.store.getArtifact(transient.artifactId),null);
  const version=f.store.getArtifactVersion(saved.artifactId,1);
  assert.equal(await readFile(join(f.artifacts.contentRoot,version.storageKey),"utf8"),"Saved");
  assert.deepEqual((await f.service.read(final.operationId)).artifacts,[]);
});


test("accepted child messages use the compound key and cannot scan the message payload table", async t => {
  const f = await fixture(t);
  const { reviewedChildMessageSql } = await import('../src/store/repositories/business/childArtifactSelection.mjs');
  const plan = f.store.selectAll('EXPLAIN QUERY PLAN ' + reviewedChildMessageSql,
    [JSON.stringify(['result']), 'session:child']).map(row => row.detail).join('\n');
  assert.match(plan, /SEARCH i .*session_id=\? AND id=\?/);
  assert.doesNotMatch(plan, /SCAN i(?:\s|$)/);
});

test("child artifact inspection rejects direct main-thread database access", async () => {
  const { childResultArtifactPins, ownedChildArtifacts, selectChildArtifacts } =
    await import('../src/application/childArtifactSelection.mjs');
  const store = new Proxy({}, { get() { assert.fail('must reject before touching a Store'); } });
  for (const query of [childResultArtifactPins, ownedChildArtifacts, selectChildArtifacts]) {
    assert.throws(() => query(store, {}), { code: 'DATABASE_THREAD_BOUNDARY' });
  }
});

test('a replaced shadow cannot prepare a previously reviewed child delivery',async t=>{
  const f=await shadowReviewFixture(t);
  f.store.db.run("UPDATE coordination_shadow_sessions SET shadow_session_id='logical:replacement' WHERE main_session_id='session:parent'");
  let preparations=0;f.service.prepareVersion=async()=>{preparations++;throw new Error('must not reach Git or Artifact preparation');};
  await assert.rejects(f.service.requestShadowDelivery(f.child.id),{code:'SHADOW_REVIEW_CHANGED'});
  assert.equal(preparations,0);
  assert.equal(f.store.selectOne('SELECT COUNT(*) n FROM child_session_delivery_operations WHERE child_worker_session_id=?',[f.child.id]).n,0);
  assert.ok(f.store.getWorkerSession(f.child.id));
});

test('native reclamation skips file delivery and purges without a shadow or a completion approval', async t => {
  const f=await fixture(t);
  f.store.createLogicalSessionRoute({logicalSessionId:'session:parent',legacySessionId:'session:parent',
    providerId:'codex-app-server',providerThreadId:'main',providerSessionId:'session:parent',boundCwd:'/tmp'});
  f.store.upsertSession({ ...f.store.getSession(f.parent.id), status:"running" });
  await assert.rejects(f.service.store.command('requestNativeChildReclamation',[f.child.id,{type:'agent',id:f.agent.agentId}]),{code:'TASK_DELETE_FORBIDDEN'});
  const history=()=>f.service.store.query('previewChildReclamationHistory',[f.parent.id,""]);
  assert.equal((await history()).items[0].disposition,'no_reclamation_request');
  await assert.rejects(f.service.store.command('requestNativeChildReclamation',[f.child.id,actor,null,'another-parent']),{code:'CHILD_DELIVERY_SCOPE_INVALID'});
  f.store.db.run(`INSERT INTO agent_operations(operation_id,agent_id,session_id,kind,priority,text,status,created_at,updated_at,execution_evidence_json)
    VALUES ('op:stopped',?,'session:child','user',0,'','cancelled','then','then',?)`,
    [f.agent.agentId,JSON.stringify({manualChildStop:{actor:'user',occurredAt:new Date().toISOString()}})]);
  assert.ok(await f.service.hold(f.child.id));
  assert.throws(()=>f.store.setWorkerSessionArchived(f.parent.id,true), {code:'TASK_HAS_CHILDREN'});
  const file=await workingFile(f,'Requested file');
  reply(f,fileLink(f,file));
  const receipt=await f.service.store.command('requestNativeChildReclamation',[f.child.id,actor]);
  const operationId=receipt.operationId;
  assert.ok(operationId);
  assert.ok(receipt.batchId);
  const progress = new CoordinationProgressService(f.store);
  const fact = progress.facts(progress.batch(receipt.batchId))[0];
  assert.equal(fact.deliveryState,'queued');
  assert.equal(fact.reclamationRequested,true);
  assert.deepEqual(await f.service.store.command('requestNativeChildReclamation',[f.child.id,actor]),receipt);
  assert.equal(f.store.selectOne('SELECT COUNT(*) n FROM session_coordination_dispatches').n,0);
  // A queued child action after reclamation admission is stopped only after the delivery result is recorded.
  const queued=f.store.enqueueAgentTask({operationId:"op:queued-closeout",agentId:f.agent.agentId,sessionId:"session:child",
    kind:"user",priority:10,text:"later",source:{type:"desktop"}});
  f.deletion.stopSession=async sessionId=>{
    assert.equal(sessionId,"session:child");
    const delivered = await f.service.repository.getOperation(operationId);
    assert.equal(delivered.progress.codeDelivered, true);
    assert.equal(delivered.phase, "cleanup");
    f.store.updateAgentTask(queued.operationId,{status:"cancelled"});
  };
  const final=await settled(f,operationId);
  assert.equal(final.state,'completed',final.errorMessage);
  assert.equal(f.store.getArtifact(file.artifactId),null);
  assert.equal(f.store.selectOne('SELECT COUNT(*) n FROM coordination_shadow_reports').n,0);
  const {ChildTaskReclamationService}=await import('../src/application/childTaskReclamationService.mjs');
  const purge=new ChildTaskReclamationService({store:f.service.store,resources:{reclaimDeletedWorkerSession:async()=>{}}});
  await purge.reclaim(f.child.id);
  // The parent is still executing: its own archive gate now applies.
  assert.throws(()=>f.store.setWorkerSessionArchived(f.parent.id,true), {code:"TASK_ARCHIVE_BUSY"});
  const saved=f.store.selectOne('SELECT * FROM child_reclamation_receipts WHERE worker_session_id=?',[f.child.id]);
  assert.equal(saved.operation_id,operationId);
  assert.ok(saved.completed_at);
  assert.equal((await history()).items[0].disposition,"reclaimed");
  assert.equal(await f.service.repository.getOperation(operationId),null);
});

test("single deletion admits only the current blocked cleanup with a matching live receipt", async t => {
  const f = await fixture(t);
  f.store.createLogicalSessionRoute({logicalSessionId:f.child.id,legacySessionId:f.child.id,
    providerId:"codex-app-server",providerThreadId:"child",boundCwd:f.directory});
  const port = f.service.store;
  const {operationId} = await port.command("requestNativeChildReclamation",[f.child.id,actor]);
  const target = {workerSessionId:f.child.id,logicalSessionId:f.child.id};
  const scope = {intent:"single",projectId:f.project.id,targets:[target],verify:false};
  const preview = async () => (await f.deletion.quick.handle("preview",scope,actor)).items[0];
  assert.equal((await preview()).reason,"RELATED_SESSIONS");
  f.deletion.stopSession = async () => { throw Object.assign(new Error("inspection failed"),{code:"TASK_BACKGROUND_INSPECTION_FAILED"}); };
  const op = await settled(f,operationId);
  assert.equal(op.phase,"cleanup");
  assert.equal(op.state,"blocked");
  const first = await preview();
  assert.equal(first.state,"eligible",JSON.stringify(first));
  const repo = new ChildTaskDeliveryRepository(f.store);
  for (const patch of [{phase:"code"},{state:"waiting"},{errorCode:"CHILD_DELIVERY_RECEIPT_MISSING"},
      {progress:{...op.progress,codeDelivered:false}},{progress:{...op.progress,artifactsDelivered:false}},
      {progress:{...op.progress,purpose:"deliver_only"}},{progress:{...op.progress,deletionOperationId:"previous"}}]) {
    const changed = repo.advanceOperation(repo.getOperation(operationId),patch);
    assert.equal((await preview()).reason,"RELATED_SESSIONS",JSON.stringify(patch));
    repo.advanceOperation(changed,{phase:op.phase,state:op.state,errorCode:op.errorCode,progress:op.progress});
  }
  const [item] = await port.readSessionCleanupCandidates(f.project.id,[target],"","single");
  await port.enqueueSessionCleanup(actor,"manual-stale",f.project.id,[{...target,stamp:item.stamp}],"single");
  f.store.db.run("UPDATE child_reclamation_receipts SET parent_worker_session_id='other' WHERE operation_id=?",[operationId]);
  assert.equal((await preview()).reason,"RELATED_SESSIONS");
  await assert.rejects(port.claimSessionCleanupItem(actor,"manual-stale",item,{...target,sessionIds:[item.sessionId],
    projectId:f.project.id,parentWorkerSessionId:f.parent.id,worktreeId:null,headOid:null,artifactIds:[]}),{code:"CLEANUP_SCOPE_CHANGED"});
  f.store.db.run("DELETE FROM child_reclamation_receipts WHERE operation_id=?",[operationId]);
  assert.equal((await preview()).reason,"RELATED_SESSIONS");
  assert.equal(repo.getOperation(operationId).state,"blocked");
  assert.ok(f.store.getWorkerSession(f.child.id));
});

test("a stop failure blocks reclamation after code delivery", async t => {
  const f = await fixture(t);
  f.deletion.stopSession = async () => {
    throw Object.assign(new Error("Process identity cannot be observed."), {code:"RUN_PROCESS_IDENTITY_INDETERMINATE"});
  };
  const {operationId} = await f.service.store.command("requestNativeChildReclamation", [f.child.id,actor]);
  const operation = await settled(f, operationId);
  assert.equal(operation.state, "blocked");
  assert.equal(operation.phase, "cleanup");
  assert.equal(operation.progress.codeDelivered, true);
  assert.equal(operation.errorCode, "RUN_PROCESS_IDENTITY_INDETERMINATE");
  assert.ok(f.store.getWorkerSession(f.child.id));
});

for (const mode of ['manual','startup','new','compensatedSession']) test(`unbound failed startup retains every worktree (${mode})`, async t => {
  const f=await fixture(t);
  const task=f.store.createWorkerSession({projectId:f.project.id,title:'NeverStarted',parentWorkerSessionId:f.parent.id,mainAgentId:f.agent.agentId},{},
    {expectedParentResourceVersion:f.store.getWorkerSession(f.parent.id).ownership_revision});
  const workspace=f.store.getWorkerSessionWorkspaceContext(task).workspace.workspaceId;
  f.store.db.run("INSERT INTO git_repositories(repository_id,workspace_id,common_git_dir,discovered_at,last_validated_at) VALUES('repo:legacy',?,'/tmp/test-legacy/.git',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)",[workspace]);
  f.store.db.run("UPDATE logical_sessions SET creation_state='failed' WHERE session_kind='worker' AND logical_session_id=?",[task.id]);
  f.store.db.run(`INSERT INTO project_session_startup_operations(startup_operation_id,project_id,worker_session_id,assignee_agent_id,
    provider_id,repository_id,source_session_id,idempotency_key,request_fingerprint,correlation_id,allocated_at,updated_at,state,error_stage,compensation_state)
    VALUES('startup:legacy',?,?,?,'codex-app-server','repo:legacy','session:parent','key','fingerprint','correlation',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,'failed_compensated','worktree_preparation','completed')`,
    [f.project.id,task.id,f.agent.agentId]);
  const audit=(id,event,details)=>f.store.db.run(`INSERT INTO project_session_startup_audit(audit_id,startup_operation_id,event,correlation_id,resource_version,details_json,created_at)
    VALUES(?,'startup:legacy',?,'correlation',1,?,CURRENT_TIMESTAMP)`,[id,event,JSON.stringify(details)]);
  const claim={claimId:'claim:legacy',phase:'prepare_worktree'};
  audit('claim','startup.effect_claimed',claim);
  const command=(...args)=>f.service.store.command('requestNativeChildReclamation',[task.id,actor,...args]);
  const resolveClaim=()=>audit('resolved','startup.effect_resolved',{...claim,evidence:{reason:'verified_no_bound_resource',resourcesRetained:false,decision:'rejected'}});
  if (mode==='new') resolveClaim();
  if (mode==='compensatedSession') {
    f.store.markWorkerSessionDeletion(f.parent.id,"delete_failed","WORKTREE_UNAVAILABLE");
    await assert.rejects(command(),{code:"CHILD_DELIVERY_SCOPE_INVALID"});
    f.store.db.run(`INSERT INTO git_worktrees(worktree_id,repository_id,path,availability,inventory_version,observed_at,
      dedicated,created_by_startup_operation_id) VALUES('tree:compensated','repo:legacy','/tmp/test-legacy/child',
      'missing','1',CURRENT_TIMESTAMP,1,'startup:legacy')`);
    f.store.db.run(`UPDATE project_session_startup_operations SET error_stage='session_creation',worktree_id='tree:compensated',
      compensation_result_json=? WHERE startup_operation_id='startup:legacy'`,
      [JSON.stringify({status:"completed",completedSteps:["worktree_removed","task_claim_released"]})]);
  }
  const {operationId}=await command();
  if (mode==='manual' || mode==='startup') {
    const blocked=await settled(f,operationId);
    assert.equal(blocked.errorCode,'STARTUP_ALLOCATION_PATH_MISSING',blocked.errorMessage);
    const choice={operationId,startupId:'startup:legacy'};
    await assert.rejects(command(choice),{code:'STARTUP_CLEANUP_SCOPE_CHANGED'});
    resolveClaim();
    if (mode==='manual') {
      await assert.rejects(command({...choice,startupId:'startup:stale'}),{code:'STARTUP_CLEANUP_SCOPE_CHANGED'});
      assert.equal((await command(choice)).operationId,operationId);
    } else {
      await f.service.recover();
      await f.service.recover();
    }
  }
  const done=await settled(f,operationId);
  assert.equal(done.state,'completed',done.errorMessage);
  assert.equal(done.progress.preserveStartup.startupId,"startup:legacy");
  if(mode==="manual") assert.equal(done.progress.preserveStartup.userId,actor.id);
  const deletion=f.store.getWorkerSessionDeletionOperation(done.progress.deletionOperationId);
  assert.equal(deletion.input.deleteWorktree,false);
});

test("a cleanly refused removal returns its original host operation to Git integration", async t => {
  const f = await fixture(t);
  const {childDelivery} = await f.accept(await f.issue("late-source"));
  const original = await f.service.getOperation(childDelivery.operationId);
  const deletion = f.store.beginWorkerSessionDeletionOperation(f.child.id, {actor:{type:"child_delivery",id:original.operationId}}, "late-cleanup");
  f.store.markWorkerSessionDeletion(f.child.id,"delete_failed");
  f.store.updateWorkerSessionDeletionOperation(deletion.operationId,{state:"failed",errorCode:"CHILD_DELIVERY_NEW_CHANGES",retryable:true});
  const cleanup = await f.service.advance(original,{state:"running",phase:"cleanup",snapshot:{...original.snapshot,version:3},
    progress:{codeDelivered:true,artifactsDelivered:true,deletionOperationId:deletion.operationId,gitJobId:"old"}});
  const resumed = await f.service.resumeChangedSource(cleanup,deletion.operationId);
  assert.equal(resumed.operationId,original.operationId);
  assert.equal(resumed.phase,"code");
  assert.equal(resumed.state,"queued");
  assert.equal(resumed.progress.codeDelivered,false);
  assert.equal(resumed.progress.gitJobId,undefined);
  assert.equal(resumed.progress.deletionOperationId,undefined);
  assert.equal(resumed.progress.cleanupAttempt,1);
  assert.equal(f.store.getWorkerSession(f.child.id).deletion_status,null);
  assert.equal(f.store.getWorkerSessionDeletionOperation(deletion.operationId).retryable,false);
});

test("a release commits exactly one continuation for the parked delivery across database reload", async t => {
  const f = await fixture(t);
  f.store.createWorkspace({workspaceId:"workspace:held",kind:"linkedLocal",ownership:"userManaged",rootPath:f.directory});
  f.store.db.run("INSERT INTO git_repositories(repository_id,workspace_id,common_git_dir,discovered_at,last_validated_at) VALUES(?,?,?,?,?)",
    ["repo:held","workspace:held",join(f.directory,".git"),"now","now"]);
  const owner = f.store.createWorktreeIntegrationJob({repositoryId:"repo:held",status:"running",phase:"merge",
    planFingerprint:"integration",details:{plan:{items:[{worktreeId:"tree:held"}]}}});
  const {childDelivery} = await f.accept(await f.issue("park"));
  const id = childDelivery.operationId;
  const accepted = await f.service.getOperation(id);
  const running = await f.service.advance(accepted,{state:"running",phase:"cleanup",
    snapshot:{...accepted.snapshot,git:{repositoryId:"repo:held",worktreeId:"tree:held"}}});
  assert.equal(await f.service.claimCleanupResource(running),false);
  const wait = {condition:"worktree_free",resource:"tree:held"};
  const parked = await f.service.park(running,{errorCode:"ACTIVE_WORKTREE_INTEGRATION_JOB",errorMessage:"等待释放"},wait);
  await f.store.save();
  const restored = new CorptieStore(f.options);
  await restored.initialize({initializeRuntimeIndexes:false});
  t.after(()=>restored.close());
  const phase = () => restored.selectOne(`SELECT json_extract(payload_json,'$.phase') AS phase FROM event_outbox
    WHERE event_type='child.delivery' AND json_extract(payload_json,'$.input.operationId')=?
`,[id]).phase;
  assert.equal(phase(),"waiting");
  restored.updateWorktreeIntegrationJob(owner.id,{phase:"still_merging"});
  assert.equal(phase(),"waiting");
  assert.throws(()=>restored.runInTransaction(()=>{
    restored.updateWorktreeIntegrationJob(owner.id,{status:"completed"});
    throw new Error("rollback");
  }),/rollback/);
  assert.equal(phase(),"waiting");
  restored.updateWorktreeIntegrationJob(owner.id,{status:"completed"});
  assert.equal(phase(),"pending");
  assert.equal(restored.selectOne("SELECT COUNT(*) n FROM coordination_waits WHERE owner=?",[id]).n,0);
  const immediate = await f.service.park(parked,{errorCode:"ACTIVE_WORKTREE_INTEGRATION_JOB",errorMessage:"等待释放"},wait);
  assert.equal(f.store.selectOne("SELECT COUNT(*) n FROM coordination_waits WHERE owner=?",[id]).n,0);
  assert.equal(await f.service.claimCleanupResource(immediate),true);
  assert.throws(()=>f.store.updateWorktreeIntegrationJob(owner.id,{status:"queued"}),{code:"WORKTREE_BEING_REMOVED"});
});

test("an answered merge question queues its original job once, including an answer before registration", async t => {
  const f = await fixture(t);
  f.store.createWorkspace({workspaceId:"workspace:answer",kind:"linkedLocal",ownership:"userManaged",rootPath:f.directory});
  f.store.db.run("INSERT INTO git_repositories(repository_id,workspace_id,common_git_dir,discovered_at,last_validated_at) VALUES(?,?,?,?,?)",
    ["repo:answer","workspace:answer",join(f.directory,".git"),"now","now"]);
  for (const early of [false,true]) {
    const id = "question:"+early, sessionId = "session:child", noticeId = "notice:"+early;
    const job = f.store.createWorktreeIntegrationJob({repositoryId:"repo:answer",status:"paused",phase:"conflict_waiting_for_user",
      planFingerprint:id,details:{conflictResolution:{sessionId,decisionNotice:{id:noticeId,messageId:id}}}});
    const card = {id,type:"userInput",status:"pending",turnId:id,turnStatus:"completed",createdAt:new Date().toISOString(),text:"A or B?"};
    f.store.upsertTimelineItemProjection(sessionId,card);
    const answer = () => f.store.upsertTimelineItemProjection(sessionId,{...card,status:"submitted"});
    if (early) answer();
    f.store.db.run("INSERT INTO child_progress_attention(owner_id,session_id,reason,state,notice_id,title,occurred_at) VALUES(?,?,?,'waiting_input',?,?,?)",
      [job.id,sessionId,"question",noticeId,id,card.createdAt]);
    answer();
    answer();
    const effects = f.store.selectAll("SELECT payload_json FROM event_outbox WHERE event_type='integration.answer' AND json_extract(payload_json,'$.input.jobId')=?",[job.id]);
    assert.deepEqual(effects.map(row=>JSON.parse(row.payload_json).input),[{sessionId,jobId:job.id,noticeId}]);
    f.store.updateWorktreeIntegrationJob(job.id, { status: "canceled" });
    f.store.retireWorktreeIntegrationJob(job.id);
  }
});

test("dispatcher resumes a waiting delivery to completion without a restart, a manual retry, or a second approval", async t => {
  const f = await fixture(t);
  f.store.createWorkspace({workspaceId:"workspace:queue",kind:"linkedLocal",ownership:"userManaged",rootPath:f.directory});
  f.store.db.run("INSERT INTO git_repositories(repository_id,workspace_id,common_git_dir,discovered_at,last_validated_at) VALUES(?,?,?,?,?)",
    ["repo:queue","workspace:queue",join(f.directory,".git"),"now","now"]);
  const job = f.store.createWorktreeIntegrationJob({repositoryId:"repo:queue",status:"running",phase:"merge",planFingerprint:"original"});
  let attempts = 0;
  f.service.ensureCodeDelivered = async () => {
    attempts++;
    const current = f.store.getWorktreeIntegrationJob(job.id);
    if (current.status === "completed") return true;
    throw Object.assign(new Error("等待 Git 合入"),{code:"CHILD_DELIVERY_GIT_RUNNING",
      wait:{condition:"job_change",jobId:job.id,status:current.status,phase:current.phase,updatedAt:current.updatedAt}});
  };
  const {childDelivery} = await f.accept(await f.issue("wake-on-release"));
  const parked = await settled(f,childDelivery.operationId);
  assert.equal(parked.state,"waiting");
  await f.service.recover();
  await drainChildEffects(f.service);
  assert.equal(attempts,1);
  f.store.updateWorktreeIntegrationJob(job.id,{status:"completed",phase:"completed"});
  const final = await settled(f,parked.operationId);
  assert.equal(final.state,"completed",final.errorMessage);
  assert.equal(final.approvalOperationId,parked.approvalOperationId);
  assert.equal(attempts,2);
});

test("session release commits the original cleanup continuation, including release before registration",async t=>{
  const f=await fixture(t);
  const {childDelivery}=await f.accept(await f.issue("session-wait"));
  const id=childDelivery.operationId;
  let current=await f.service.getOperation(id);
  const work=f.store.enqueueAgentTask({operationId:"op:hold-cleanup",agentId:f.agent.agentId,sessionId:"session:child",
    kind:"user",priority:10,text:"pending",source:{type:"desktop"}});
  const wait={condition:"session_idle"};
  current=await f.service.park(current,{phase:"cleanup",errorCode:"SESSION_BUSY",errorMessage:"waiting"},wait);
  const subscription=()=>f.store.selectOne("SELECT * FROM coordination_waits WHERE owner=?",[id]);
  assert.equal(subscription().subject,"session:child");
  assert.equal(subscription().resource,"BACKGROUND_OPERATION");
  assert.throws(()=>f.store.runInTransaction(()=>{
    f.store.updateAgentTask(work.operationId,{status:"cancelled"});throw Error("rollback");
  }),/rollback/);
  assert.ok(subscription());
  f.store.updateAgentTask(work.operationId,{status:"cancelled"});
  assert.equal(subscription(),null);
  current=await f.service.park(current,{errorCode:"SESSION_BUSY"},wait);
  assert.equal(subscription(),null);
  const row=f.store.selectOne("SELECT payload_json FROM event_outbox WHERE event_type='child.delivery' AND json_extract(payload_json,'$.input.operationId')=?",[id]);
  assert.equal(JSON.parse(row.payload_json).phase,"pending");
  const final = await settled(f,id);
  assert.equal(final.state,"completed",final.errorMessage);
  assert.equal(final.approvalOperationId,current.approvalOperationId);
});

for (const legacy of [false,true]) test(`startup reconciles a cleanup claim with its original failed deletion receipt (previous recovery: ${legacy})`,async t=>{
  const f=await fixture(t);
  const {childDelivery}=await f.accept(await f.issue("orphan-session-cleanup"));
  const id=childDelivery.operationId;
  const original=await f.service.getOperation(id);
  const deletion=f.store.beginWorkerSessionDeletionOperation(f.child.id,{actor:{type:"child_delivery",id}},"orphan");
  f.store.updateWorkerSessionDeletionOperation(deletion.operationId,{state:"failed",retryable:true,errorCode:"SESSION_BUSY"});
  const op=await f.service.advance(original,{state:"running",phase:"cleanup",progress:{codeDelivered:true,artifactsDelivered:true,deletionOperationId:deletion.operationId}});
  const effect=f.store.selectOne("SELECT outbox_id FROM event_outbox WHERE event_type='child.delivery' AND json_extract(payload_json,'$.input.operationId')=?",[id]);
  const claim = await f.service.store.claimCoordinationEffect(effect.outbox_id);
  if (legacy) await f.service.store.settleCoordinationEffect(effect.outbox_id,{
    claimId:claim.claimId,outcome:"unknown",errorCode:"COORDINATION_EFFECT_OUTCOME_UNKNOWN"
  });
  await f.service.store.recoverCoordinationEffects({});
  const next=await f.service.getOperation(id);
  assert.equal(next.state,"waiting");
  assert.equal(next.revision,op.revision);
  assert.equal(next.progress.deletionOperationId,deletion.operationId);
  assert.equal((await f.service.store.readCoordinationEffect(effect.outbox_id)).phase,"pending");
});

for (const afterLocalErase of [false,true]) test(`startup resumes nested deletion (local erase complete: ${afterLocalErase})`,async t=>{
  const f=await fixture(t);
  const {childDelivery}=await f.accept(await f.issue('local-checkpoint'));
  const id=childDelivery.operationId, current=await f.service.getOperation(id);
  const deletion=f.store.beginWorkerSessionDeletionOperation(f.child.id,{actor:{type:'child_delivery',id},
    target:{version:1,workerSessionId:f.child.id,parentWorkerSessionId:f.parent.id,projectId:f.project.id,
      bindingRevision:null,sessionIds:[f.child.id],artifactIds:[]}},'checkpoint');
  const pass=await f.service.store.claimWorkerSessionDeletionPass(deletion.operationId);
  f.store.updateWorkerSessionDeletionOperation(deletion.operationId,{state:'running',stage:'session_cleanup'});
  f.store.markWorkerSessionWorktreeRemoved(f.child.id);
  f.store.db.run('INSERT INTO session_erasure_jobs VALUES(?,?,?,?)',['session:child','logical:checkpoint',f.child.id,JSON.stringify({historyPage:4})]);
  await f.service.advance(current,{state:'running',phase:'cleanup',progress:{deletionOperationId:deletion.operationId}});
  if (afterLocalErase) {
    f.store.db.run("INSERT OR IGNORE INTO erased_session_ids VALUES('erased:child')");
    f.store.db.run("UPDATE session_erasure_jobs SET session_id=?,targets_json=? WHERE worker_session_id=?",[
      'erased:child',JSON.stringify({sessionId:'erased:child',threads:[{providerSessionId:'thread:child'}]}),f.child.id]);
    await f.service.advance(await f.service.getOperation(id),{state:'blocked',errorCode:'CHILD_DELIVERY_RECEIPT_MISSING'});
  }
  assert.deepEqual(await f.service.store.listSessionErasures(null,{independentOnly:true}),[]);
  assert.equal((await f.service.store.listSessionErasures(f.child.id)).length,1);
  const effect=f.store.selectOne("SELECT outbox_id FROM event_outbox WHERE event_type='child.delivery' AND json_extract(payload_json,'$.input.operationId')=?",[id]);
  await f.service.store.claimCoordinationEffect(effect.outbox_id);
  await f.service.store.recoverCoordinationEffects({});
  assert.equal((await f.service.getOperation(id)).state,'waiting');
  assert.equal(f.store.selectOne("SELECT json_extract(payload_json,'$.outcome') outcome FROM event_outbox WHERE outbox_id=?",[pass.effectId]).outcome,'interrupted');
  assert.ok((await f.service.store.claimWorkerSessionDeletionPass(deletion.operationId)).claimId);
});

test("resource notifications coalesce during a claim and preserve the product revision", async t => {
  const f = await fixture(t);
  const {childDelivery:{operationId:id}} = await f.accept(await f.issue("coalesced"));
  const port = f.service.store;
  const [slot] = await port.readPendingCoordinationEffects({kinds:["child.delivery"]});
  const first = await port.claimCoordinationEffect(slot.effectId);
  const original = await f.service.getOperation(id);
  const running = await f.service.claimOperation(original,first);
  await Promise.all([f.service.wake(id),f.service.wake(id)]);
  assert.deepEqual(await port.readPendingCoordinationEffects({kinds:["child.delivery"]}),[]);
  await f.service.advance(running,{state:"waiting"});
  await port.settleCoordinationEffect(slot.effectId,{claimId:first.claimId,outcome:"completed"});
  const second = await port.claimCoordinationEffect(slot.effectId);
  assert.ok(second.claimId);
  await port.settleCoordinationEffect(slot.effectId,{claimId:first.claimId,outcome:"completed"});
  assert.equal((await port.readCoordinationEffect(slot.effectId)).claimId,second.claimId);
  assert.equal((await f.service.getOperation(id)).revision,original.revision);
});

test("startup rechecks a missing code receipt against the original parent after job retirement", async t => {
  const f = await fixture(t);
  const {childDelivery:{operationId:id}} = await f.accept(await f.issue("retired-merge"));
  const op = await f.service.getOperation(id);
  const runGit = (...args) => execFileSync("git",["-C",f.directory,...args],{encoding:"utf8"});
  runGit("init","--quiet");
  runGit("-c","user.name=Fixture","-c","user.email=test@localhost","-c","commit.gpgsign=false",
    "commit","--quiet","--allow-empty","-m","accepted child");
  const git = {repositoryId:"repo",worktreeId:"child",parentWorktreeId:"parent",headOid:runGit("rev-parse","HEAD").trim()};
  await f.service.advance(op,{state:"blocked",errorCode:"CHILD_DELIVERY_RECEIPT_MISSING",
    snapshot:{...op.snapshot,version:3,git},progress:{executionStopped:true,gitJobId:"retired"}});
  const [slot] = await f.service.store.readPendingCoordinationEffects({kinds:["child.delivery"]});
  const claim = await f.service.store.claimCoordinationEffect(slot.effectId);
  await f.service.store.settleCoordinationEffect(slot.effectId,{claimId:claim.claimId,outcome:"unknown",errorCode:"CHILD_DELIVERY_CHANGED"});
  await f.service.recover();
  const resumed = await f.service.getOperation(id);
  assert.equal(resumed.state,"queued");
  assert.equal(resumed.approvalOperationId,op.approvalOperationId);
  const port = f.service.store;
  f.service.store = new Proxy(port,{get(target,key){
    if (key === "getGitWorktree") return async worktree => {assert.equal(worktree,"parent");return {path:f.directory};};
    return Reflect.get(target,key);
  }});
  f.service.gitWorkspaces.runGit = async (path,args) => {
    assert.equal(path,f.directory);
    return runGit(...args);
  };
  f.service.jobs.get = () => assert.fail("Git ancestry already proves delivery");
  f.service.assertVersion = async operation => operation;
  f.service.ensureCleanup = async operation => {
    assert.equal(operation.phase,"cleanup");
    assert.equal(operation.progress.codeDelivered,true);
    return operation;
  };
  assert.equal((await settled(f,id)).state,"completed");
});

for (const missedNotification of [false,true]) test(`nested reclamation resumes the parent (missed notification: ${missedNotification})`, async t => {
  const f = await fixture(t, "codex-app-server", true);
  const {operationId} = await f.service.store.command("requestNativeChildReclamation", [f.parent.id,actor]);
  const operation = await f.service.getOperation(operationId);
  const [slot] = await f.service.store.readPendingCoordinationEffects({kinds:["child.delivery"]});
  const claim = await f.service.store.claimCoordinationEffect(slot.effectId);
  const parked = await f.service.claimOperation(operation, claim);
  assert.equal(parked.state, "waiting");
  assert.equal(parked.errorCode, "CHILD_DELIVERY_WAITING_DESCENDANTS");
  const receipt = f.store.selectOne("SELECT * FROM child_reclamation_receipts WHERE worker_session_id=?", [f.child.id]);
  assert.equal(receipt.parent_worker_session_id, f.parent.id);
  assert.equal(receipt.native_user_id, actor.id);
  assert.equal(f.store.selectOne("SELECT subject FROM coordination_waits WHERE owner=?", [operationId]).subject, f.child.id);
  const {ChildTaskReclamationService} = await import("../src/application/childTaskReclamationService.mjs");
  const purge = new ChildTaskReclamationService({store:f.service.store,resources:{reclaimDeletedWorkerSession:async()=>{}}});
  assert.equal((await settled(f,receipt.operation_id)).state,"completed");
  if (missedNotification) {
    await f.service.recover();
    assert.equal((await f.service.store.readCoordinationEffect(slot.effectId)).phase, "waiting");
    f.store.db.run("DROP TRIGGER coordination_child_reclaimed");
  }
  await purge.reclaim(f.child.id);
  if (missedNotification) {
    assert.equal((await f.service.store.readCoordinationEffect(slot.effectId)).phase, "waiting");
    await f.service.store.maintainCleanupClaims("test:running-host",[]);
    assert.equal((await f.service.store.readCoordinationEffect(slot.effectId)).phase,"pending");
    await f.service.recover();
  }
  assert.equal((await f.service.store.readCoordinationEffect(slot.effectId)).phase, "pending");
  const delivered = await settled(f,operationId);
  assert.equal(delivered.state,"completed",delivered.errorMessage);
  await purge.reclaim(f.parent.id);
  assert.ok(f.store.selectOne("SELECT completed_at FROM child_reclamation_receipts WHERE worker_session_id=?",[f.parent.id]).completed_at);
});

test("recovery retries a rolled back page at its original cursor", async () => {
  const cursor = {stage:"operations",after:"previous"};
  const calls = [];
  const store = {async command(name,[position]) {
    calls.push(position);
    if (calls.length === 1) return {processed:1,nextCursor:cursor};
    if (calls.length === 3) throw Object.assign(new Error("storage busy"), { storageBusy: true });
    if (calls.length === 2) throw Object.assign(new Error("rolled back"),{code:"STORE_WRITE_NOT_COMMITTED"});
    return {processed:2,nextCursor:null};
  }};
  assert.equal(await ChildTaskDeliveryService.prototype.recover.call({store}),3);
  assert.deepEqual(calls,[{},cursor,cursor,cursor]);
});

test("withdrawal preserves context, rejects stale callbacks, and permits a fresh delivery and final purge",async t=>{
  const f=await fixture(t);
  const file=await workingFile(f,"keep during rework");
  const port=f.service.store;
  const admit=()=>port.command("requestNativeChildReclamation",[f.child.id,actor]);
  const {operationId}=await admit();
  f.store.db.run("UPDATE child_session_delivery_operations SET state='blocked',error_code='CHILD_DELIVERY_GIT_PAUSED' WHERE operation_id=?",[operationId]);
  const old=await f.service.repository.getOperation(operationId);
  const {withdrawalVersion}=await f.service.read(operationId);
  assert.ok(withdrawalVersion);
  const withdraw=(version,user=actor)=>port.command("withdrawNativeChildReclamation",[operationId,version,user]);
  await assert.rejects(withdraw(withdrawalVersion,{type:"parent_session",id:"forged"}),{code:"TASK_DELETE_FORBIDDEN"});
  await assert.rejects(withdraw("older"),{code:"CHILD_DELIVERY_CHANGED"});
  const outcomes=await Promise.allSettled([withdraw(withdrawalVersion),withdraw(withdrawalVersion)]);
  assert.equal(outcomes.filter(x=>x.status==="fulfilled").length,1);
  assert.equal((await f.service.advance(old,{phase:"cleanup",state:"running"})).state,"superseded");
  assert.equal(await f.service.authorizesCleanup(f.child.id,operationId),false);
  await f.service.recover();
  await drainChildEffects(f.service);
  assert.ok(f.store.getArtifact(file.artifactId));
  assert.ok(f.store.getSession("session:child"));
  const next=await admit();
  assert.notEqual(next.operationId,operationId);
  const result=await settled(f,next.operationId);
  assert.equal(result.state,"completed",result.errorMessage);
  const {ChildTaskReclamationService}=await import("../src/application/childTaskReclamationService.mjs");
  await new ChildTaskReclamationService({store:port,resources:{reclaimDeletedWorkerSession:async()=>{}}}).reclaim(f.child.id);
  assert.ok(f.store.selectOne("SELECT completed_at FROM child_reclamation_receipts WHERE operation_id=?",[next.operationId]).completed_at);
});

test("cleanup claims, removed files, missing receipts and a later retry invalidate withdrawal",async t=>{
  const f=await fixture(t);
  const {operationId}=await f.service.store.command("requestNativeChildReclamation",[f.child.id,actor]);
  const block=()=>f.store.db.run("UPDATE child_session_delivery_operations SET state='blocked',error_code='GIT_OPERATION_IN_PROGRESS' WHERE operation_id=?",[operationId]);
  block();
  const {withdrawalVersion}=await f.service.read(operationId);
  const refuse=()=>assert.rejects(f.service.store.command("withdrawNativeChildReclamation",[operationId,withdrawalVersion,actor]),
    {code:"CHILD_RECLAMATION_NOT_REVERSIBLE"});
  f.store.db.run("UPDATE child_session_delivery_operations SET phase='cleanup' WHERE operation_id=?",[operationId]);
  await refuse();
  f.store.db.run("UPDATE child_session_delivery_operations SET phase='code',error_code='CHILD_DELIVERY_RECEIPT_MISSING' WHERE operation_id=?",[operationId]);
  await refuse();
  block();
  f.store.db.run("UPDATE logical_sessions SET deletion_worktree_removed_at='removed' WHERE session_kind='worker' AND logical_session_id=?",[f.child.id]);
  await refuse();
  f.store.db.run("UPDATE logical_sessions SET deletion_worktree_removed_at=NULL WHERE session_kind='worker' AND logical_session_id=?",[f.child.id]);
  await f.service.retry(operationId);
  block();
  await assert.rejects(f.service.store.command("withdrawNativeChildReclamation",[operationId,withdrawalVersion,actor]),{code:"CHILD_DELIVERY_CHANGED"});
  assert.equal((await f.service.repository.getOperation(operationId)).state,"blocked");
});
