import {createHash} from "node:crypto";
import {taskHierarchyError as fail} from "./repositories/taskHierarchyRepository.mjs";
export const hierarchyDigest=value=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
export function assertIntegrationRevisions(store,graph) {
 const task=store.getWorkerSession(graph.parentWorkerSessionId);
 if(!task) throw fail("TASK_NOT_FOUND","Task not found",404);
 const parentBinding=store.getWorkerSessionDeliveryBinding(task.id);
 if(!parentBinding || task.archived || task.deletion_status || task.revision!==graph.taskRevision || task.hierarchy_revision!==graph.hierarchyRevision
   || parentBinding?.binding_revision!==graph.bindingRevision || parentBinding.worktree_id!==graph.parentWorktreeId) throw fail("INTEGRATION_ACCEPTANCE_STALE");
 for(const child of graph.children??[]) {
  const current=store.getWorkerSession(child.workerSessionId),binding=store.getWorkerSessionDeliveryBinding(child.workerSessionId);
  if(!current || !binding || current.deletion_status || current.project_id!==task.project_id || current.parent_logical_session_id!==task.id
    || binding?.repository_id!==parentBinding.repository_id || binding?.worktree_id===parentBinding.worktree_id || current.revision!==child.taskRevision || binding?.binding_revision!==child.bindingRevision || binding?.worktree_id!==child.worktreeId) throw fail("INTEGRATION_ACCEPTANCE_STALE");
 }
 return task;
}
export function bindIntegrationAssessment(store,snapshot,assessment) {
 if(!snapshot)return assessment;
 assertIntegrationRevisions(store,snapshot);
 if(assessment.status!=="passed")return {...assessment,integrationSnapshotId:snapshot.snapshotId};
 const receiptId=`integration_acceptance:${hierarchyDigest([snapshot.snapshotId,assessment])}`;
 store.db.run(`INSERT OR IGNORE INTO session_integration_acceptances (receipt_id,snapshot_id,worker_session_id,assessment_hash,evidence_json,created_at) VALUES (?,?,?,?,?,?)`,[receiptId,snapshot.snapshotId,snapshot.parentWorkerSessionId,hierarchyDigest(assessment),JSON.stringify(assessment),new Date().toISOString()]);
 return {...assessment,integrationSnapshotId:snapshot.snapshotId,integrationReceiptId:receiptId};
}

import {randomBytes} from "node:crypto";
import {isMainThread} from "node:worker_threads";
class TaskIntegrationDatabase {
 constructor(store,context={}){if(isMainThread)throw new Error("Integration data requires database Worker.");this.store=store;this.now=()=>new Date(context.now);this.snapshot=context.snapshot;}
 assertRevisions(graph){return assertIntegrationRevisions(this.store,graph);}
 validateSnapshotForAssessment(task,input){const row=this.store.selectOne("SELECT * FROM session_integration_snapshots WHERE snapshot_id=? AND worker_session_id=?",[input.integrationSnapshotId,task.id]);if(!row)throw fail("INTEGRATION_ACCEPTANCE_REQUIRED");
   const snapshot=JSON.parse(row.payload_json);
   if(snapshot.parentWorkerSessionId!==task.id || snapshot.snapshotId!==row.snapshot_id) throw fail("INTEGRATION_ACCEPTANCE_STALE");
   return snapshot;
  }
 readStatus(workerSessionId,{receiptId}){return {workerSessionId,receiptId};}
  waitingAcceptanceJob(repositoryId,workerSessionId) {
    const job=this.store.getLatestWorktreeIntegrationJob?.(repositoryId);
    const state=job?.details?.graphExecution;
    const step=state?.steps[state.index];
    return job?.status==="paused" && job.phase==="awaiting_integration_acceptance"
      && job.details.plan.orchestration?.version===1 && step?.kind==="acceptance"
      && step.rootWorkerSessionId===workerSessionId ? job.id : null;
  }

  requireUser(context) {
    if (context?.type !== "user" || typeof context.id !== "string" || !context.id) throw fail("DIRECT_USER_INTENT_REQUIRED", "A trusted user action is required.", 403);
  }

  requireApprovalTarget(workerSessionId) {
    const task=this.store.getWorkerSession(workerSessionId);
    if(!task || task.archived || task.deletion_status || task.lifecycle_state==="done") throw fail("TASK_PARENT_UNAVAILABLE");
    return task;
  }

  automatedVerification(task) {
    let assessment; try { assessment=JSON.parse(task.acceptance_assessment_json); } catch { return "unknown"; }
    if(assessment?.status==="passed") return "passed";
    return assessment?.results?.some(result=>result.verdict==="failed") ? "failed" : "unknown";
  }

  readUserApproval(workerSessionId,receiptId=null) {
    const row=this.store.selectOne(`SELECT a.*,s.payload_json FROM session_integration_acceptances a
      JOIN session_integration_snapshots s ON s.snapshot_id=a.snapshot_id AND s.worker_session_id=a.worker_session_id WHERE a.worker_session_id=?
      AND json_extract(a.evidence_json,'$.kind')='manual_approval' ${receiptId ? "AND a.receipt_id=?" : ""}
      ORDER BY a.rowid DESC LIMIT 1`,receiptId ? [workerSessionId,receiptId] : [workerSessionId]);
    return row ?? null;
  }

  prepareUserApproval(workerSessionId,input={},userContext={}, {revalidate=()=>{}}={}) {
    this.requireUser(userContext); revalidate();
    this.requireApprovalTarget(workerSessionId);
    const snapshot=this.snapshot;
    if(!snapshot || snapshot.parentWorkerSessionId!==workerSessionId) throw fail("INTEGRATION_ACCEPTANCE_REQUIRED");
    this.assertRevisions(snapshot);
    const task=this.store.getWorkerSession(workerSessionId);
    const intentId=`integration_user_intent:${hierarchyDigest([workerSessionId,input.requestId])}`;
    const existing=this.store.selectOne("SELECT * FROM session_integration_acceptances WHERE receipt_id=? AND worker_session_id=?",[intentId,workerSessionId]);
    if(existing) {
      const saved=JSON.parse(existing.evidence_json);
      if(saved.kind!=="manual_approval_intent" || saved.actor.id!==userContext.id || existing.snapshot_id!==snapshot.snapshotId) throw fail("IDEMPOTENCY_CONFLICT");
      return {intentId,confirmationToken:`${intentId}.${saved.nonce}`,expiresAt:saved.expiresAt,snapshotId:snapshot.snapshotId,
        parentWorkerSessionId:workerSessionId,parentTaskTitle:saved.parentTaskTitle,parentHeadOid:snapshot.parentHeadOid,automatedVerification:saved.automatedVerification};
    }
    const nonce=randomBytes(32).toString("base64url");
    const token=`${intentId}.${nonce}`;
    const expiresAt=new Date(this.now().getTime()+5*60_000).toISOString();
    const automated=this.automatedVerification(task);
    const evidence={kind:"manual_approval_intent",actor:userContext,nonce,parentTaskTitle:task.title,tokenHash:hierarchyDigest(token),expiresAt,
      assessmentAtPreparation:task.acceptance_assessment_json ?? null,automatedVerification:automated};
    this.store.runInTransaction(()=>{
      revalidate(); this.assertRevisions(snapshot);
      this.store.db.run(`INSERT INTO session_integration_acceptances
        (receipt_id,snapshot_id,worker_session_id,assessment_hash,evidence_json,created_at) VALUES (?,?,?,?,?,?)`,
      [intentId,snapshot.snapshotId,workerSessionId,hierarchyDigest(evidence),JSON.stringify(evidence),new Date().toISOString()]);
    });
    this.store.scheduleSave();
    return {intentId,confirmationToken:token,expiresAt,snapshotId:snapshot.snapshotId,parentWorkerSessionId:workerSessionId,
      parentTaskTitle:task.title,parentHeadOid:snapshot.parentHeadOid,automatedVerification:automated};
  }

  confirmUserApproval(workerSessionId,input={},userContext={}, {revalidate=()=>{}}={}) {
    this.requireUser(userContext); revalidate();
    this.requireApprovalTarget(workerSessionId);
    if(Object.keys(input).some(key=>!["requestId","snapshotId","confirmationToken","acknowledgedAutomatedFailure"].includes(key))
      || !/^[A-Za-z0-9:_-]{8,200}$/.test(input.requestId ?? "") || typeof input.confirmationToken!=="string"
      || input.confirmationToken.length>512 || typeof input.snapshotId!=="string" || !input.snapshotId
      || input.acknowledgedAutomatedFailure!==undefined && typeof input.acknowledgedAutomatedFailure!=="boolean") throw fail("INVALID_USER_APPROVAL","Invalid user approval",400);
    const intentId=input.confirmationToken.split(".")[0];
    const row=this.store.selectOne("SELECT * FROM session_integration_acceptances WHERE receipt_id=? AND worker_session_id=? AND snapshot_id=?",
      [intentId,workerSessionId,input.snapshotId]);
    if(!row) throw fail("USER_APPROVAL_INTENT_INVALID","Approval intent not found",403);
    const intent=JSON.parse(row.evidence_json);
    if(intent.kind!=="manual_approval_intent" || intent.actor.id!==userContext.id
      || intent.tokenHash!==hierarchyDigest(input.confirmationToken)) throw fail("USER_APPROVAL_INTENT_INVALID","Approval intent is invalid",403);
    const receiptId=`integration_user_approval:${hierarchyDigest([intentId,input.requestId])}`;
    const prior=this.readUserApproval(workerSessionId,receiptId);
    if(prior) {
      if(JSON.parse(prior.evidence_json).acknowledgedAutomatedFailure!==(input.acknowledgedAutomatedFailure===true)) throw fail("IDEMPOTENCY_CONFLICT");
      return this.readStatus(workerSessionId,{receiptId});
    }
    if(Date.parse(intent.expiresAt)<=this.now().getTime()) throw fail("USER_APPROVAL_INTENT_EXPIRED","Approval intent expired",410);
    if(intent.automatedVerification==="failed" && input.acknowledgedAutomatedFailure!==true) throw fail("AUTOMATED_FAILURE_ACKNOWLEDGEMENT_REQUIRED");
    const task=this.store.getWorkerSession(workerSessionId);
    if((task.acceptance_assessment_json ?? null)!==intent.assessmentAtPreparation) throw fail("INTEGRATION_ACCEPTANCE_STALE");
    const snapshot=this.validateSnapshotForAssessment(task,{integrationSnapshotId:input.snapshotId});
    const evidence={kind:"manual_approval",actor:userContext,intentId,requestId:input.requestId,
      assessmentAtApproval:task.acceptance_assessment_json ?? null,automatedVerification:intent.automatedVerification,
      acknowledgedAutomatedFailure:input.acknowledgedAutomatedFailure===true};
    this.store.runInTransaction(()=>{
      revalidate(); this.assertRevisions(snapshot);
      if(this.readUserApproval(workerSessionId,receiptId)) return;
      if((this.store.getWorkerSession(workerSessionId).acceptance_assessment_json ?? null)!==evidence.assessmentAtApproval) throw fail("INTEGRATION_ACCEPTANCE_STALE");
      const consumed=this.store.selectOne("SELECT 1 FROM session_integration_acceptances WHERE worker_session_id=? AND json_extract(evidence_json,'$.kind')='manual_approval' AND json_extract(evidence_json,'$.intentId')=?",[workerSessionId,intentId]);
      if(consumed) throw fail("USER_APPROVAL_INTENT_CONSUMED");
      this.store.db.run(`INSERT INTO session_integration_acceptances
        (receipt_id,snapshot_id,worker_session_id,assessment_hash,evidence_json,created_at) VALUES (?,?,?,?,?,?)`,
      [receiptId,input.snapshotId,workerSessionId,hierarchyDigest(evidence),JSON.stringify(evidence),new Date().toISOString()]);
    });
    this.store.scheduleSave();
    return this.readStatus(workerSessionId,{receiptId});
  }

}
export const taskIntegrationDomainHandlers=Object.freeze({
 workerSessionIntegrationRequired:(store,task)=>Boolean(task&&store.hasWorkerSessionChildren(task.id)&&store.getWorkerSessionWorkspaceContext(store.getWorkerSession(task.id))?.repository),
 readWorkerSessionIntegrationSnapshot:(store,id,workerSessionId)=>store.selectOne(`SELECT * FROM session_integration_snapshots WHERE snapshot_id=? AND worker_session_id=?`,[id,workerSessionId]),
 readWorkerSessionIntegrationAcceptance:(store,id,workerSessionId)=>store.selectOne(`SELECT a.*,s.payload_json FROM session_integration_acceptances a JOIN session_integration_snapshots s ON s.snapshot_id=a.snapshot_id AND s.worker_session_id=a.worker_session_id WHERE a.receipt_id=? AND a.worker_session_id=?`,[id,workerSessionId]),
 readWorkerSessionIntegrationUserApproval:(store,workerSessionId,receiptId)=>new TaskIntegrationDatabase(store).readUserApproval(workerSessionId,receiptId),
 assertWorkerSessionIntegrationRevisions:(store,graph)=>{assertIntegrationRevisions(store,graph);return {changed:false};},
 captureWorkerSessionIntegrationSnapshot(store,graph,{snapshotId,createdAt}){
  const {root,...projection}=graph;
  const value={...projection,snapshotId,createdAt};
  const prior=store.selectOne("SELECT * FROM session_integration_snapshots WHERE snapshot_id=?",[value.snapshotId]);
  if(prior){const saved=JSON.parse(prior.payload_json);if(prior.worker_session_id!==graph.parentWorkerSessionId || saved.parentWorkerSessionId!==graph.parentWorkerSessionId
      || saved.bindingRevision!==graph.bindingRevision || saved.hierarchyRevision!==graph.hierarchyRevision)throw fail("IDEMPOTENCY_CONFLICT");return saved;}
  assertIntegrationRevisions(store,graph);
  store.db.run(`INSERT INTO session_integration_snapshots (snapshot_id,worker_session_id,worktree_id,parent_head_oid,hierarchy_revision,binding_revision,scope_hash,payload_json,content_hash,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,[value.snapshotId,graph.parentWorkerSessionId,value.parentWorktreeId,value.parentHeadOid,value.hierarchyRevision,value.bindingRevision,value.scopeHash,JSON.stringify(value),hierarchyDigest(value),value.createdAt]);
  store.scheduleSave();return value;
 },
 prepareWorkerSessionIntegrationApproval:(store,context,...args)=>new TaskIntegrationDatabase(store,context).prepareUserApproval(...args),
 confirmWorkerSessionIntegrationApproval:(store,context,...args)=>new TaskIntegrationDatabase(store,context).confirmUserApproval(...args)
});
