import {createHash} from "node:crypto";
import {taskHierarchyError as fail} from "./repositories/taskHierarchyRepository.mjs";
export const hierarchyDigest=value=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
export function assertIntegrationRevisions(store,graph) {
 const task=store.getTask(graph.parentTaskId);
 if(!task) throw fail("TASK_NOT_FOUND","Task not found",404);
 if(task.revision!==graph.taskRevision || task.hierarchy_revision!==graph.hierarchyRevision || store.getTaskDeliveryBinding(task.id)?.binding_revision!==graph.bindingRevision) throw fail("INTEGRATION_ACCEPTANCE_STALE");
 for(const child of graph.children??[]) {
  const current=store.getTask(child.taskId),binding=store.getTaskDeliveryBinding(child.taskId);
  if(!current || current.parent_task_id!==task.id || current.revision!==child.taskRevision || binding?.binding_revision!==child.bindingRevision || binding?.worktree_id!==child.worktreeId) throw fail("INTEGRATION_ACCEPTANCE_STALE");
 }
 return task;
}
export function bindIntegrationAssessment(store,snapshot,assessment) {
 if(!snapshot)return assessment;
 assertIntegrationRevisions(store,snapshot);
 if(assessment.status!=="passed")return {...assessment,integrationSnapshotId:snapshot.snapshotId};
 const receiptId=`integration_acceptance:${hierarchyDigest([snapshot.snapshotId,assessment])}`;
 store.db.run(`INSERT OR IGNORE INTO task_integration_acceptances (receipt_id,snapshot_id,task_id,assessment_hash,evidence_json,created_at) VALUES (?,?,?,?,?,?)`,[receiptId,snapshot.snapshotId,snapshot.parentTaskId,hierarchyDigest(assessment),JSON.stringify(assessment),new Date().toISOString()]);
 return {...assessment,integrationSnapshotId:snapshot.snapshotId,integrationReceiptId:receiptId};
}

import {randomBytes} from "node:crypto";
import {isMainThread} from "node:worker_threads";
class TaskIntegrationDatabase {
 constructor(store,context={}){if(isMainThread)throw new Error("Integration data requires database Worker.");this.store=store;this.now=()=>new Date(context.now);this.snapshot=context.snapshot;this.expectedTask=context.expectedTask;}
 assertRevisions(graph){return assertIntegrationRevisions(this.store,graph);}
 validateSnapshotForAssessment(task,input){const row=this.store.selectOne("SELECT * FROM task_integration_snapshots WHERE snapshot_id=? AND task_id=?",[input.integrationSnapshotId,task.id]);if(!row)throw fail("INTEGRATION_ACCEPTANCE_REQUIRED");return JSON.parse(row.payload_json);}
 readStatus(taskId,{receiptId}){return {taskId,receiptId};}
  waitingAcceptanceJob(repositoryId,taskId) {
    const job=this.store.getLatestWorktreeIntegrationJob?.(repositoryId);
    const state=job?.details?.graphExecution;
    const step=state?.steps[state.index];
    return job?.status==="paused" && job.phase==="awaiting_integration_acceptance"
      && job.details.plan.orchestration?.version===1 && step?.kind==="acceptance"
      && step.rootTaskId===taskId ? job.id : null;
  }

  requireUser(context) {
    if (context?.type !== "user" || typeof context.id !== "string" || !context.id) throw fail("DIRECT_USER_INTENT_REQUIRED", "A trusted user action is required.", 403);
  }

  requireApprovalTarget(taskId) {
    const task=this.store.getTask(taskId);
    if(!task || task.archived || task.deletion_status || task.lifecycle_state==="done") throw fail("TASK_PARENT_UNAVAILABLE");
    return task;
  }

  automatedVerification(task) {
    let assessment; try { assessment=JSON.parse(task.acceptance_assessment_json); } catch { return "unknown"; }
    if(assessment?.status==="passed") return "passed";
    return assessment?.results?.some(result=>result.verdict==="failed") ? "failed" : "unknown";
  }

  readUserApproval(taskId,receiptId=null) {
    const row=this.store.selectOne(`SELECT a.*,s.payload_json FROM task_integration_acceptances a
      JOIN task_integration_snapshots s ON s.snapshot_id=a.snapshot_id WHERE a.task_id=?
      AND json_extract(a.evidence_json,'$.kind')='manual_approval' ${receiptId ? "AND a.receipt_id=?" : ""}
      ORDER BY a.rowid DESC LIMIT 1`,receiptId ? [taskId,receiptId] : [taskId]);
    return row ?? null;
  }

  prepareUserApproval(taskId,input={},userContext={}, {revalidate=()=>{}}={}) {
    this.requireUser(userContext); revalidate();
    this.requireApprovalTarget(taskId);
    const snapshot=this.snapshot;
    if(!snapshot || snapshot.parentTaskId!==taskId) throw fail("INTEGRATION_ACCEPTANCE_REQUIRED");
    this.assertRevisions(snapshot);
    const task=this.store.getTask(taskId);
    if(this.expectedTask && task.resource_version!==this.expectedTask.resource_version)throw fail("INTEGRATION_ACCEPTANCE_STALE");
    const intentId=`integration_user_intent:${hierarchyDigest([taskId,input.requestId])}`;
    const existing=this.store.selectOne("SELECT * FROM task_integration_acceptances WHERE receipt_id=? AND task_id=?",[intentId,taskId]);
    if(existing) {
      const saved=JSON.parse(existing.evidence_json);
      if(saved.kind!=="manual_approval_intent" || saved.actor.id!==userContext.id || existing.snapshot_id!==snapshot.snapshotId) throw fail("IDEMPOTENCY_CONFLICT");
      return {intentId,confirmationToken:`${intentId}.${saved.nonce}`,expiresAt:saved.expiresAt,snapshotId:snapshot.snapshotId,
        parentTaskId:taskId,parentTaskTitle:saved.parentTaskTitle,parentHeadOid:snapshot.parentHeadOid,automatedVerification:saved.automatedVerification};
    }
    const nonce=randomBytes(32).toString("base64url");
    const token=`${intentId}.${nonce}`;
    const expiresAt=new Date(this.now().getTime()+5*60_000).toISOString();
    const automated=this.automatedVerification(task);
    const evidence={kind:"manual_approval_intent",actor:userContext,nonce,parentTaskTitle:task.title,tokenHash:hierarchyDigest(token),expiresAt,
      assessmentAtPreparation:task.acceptance_assessment_json ?? null,automatedVerification:automated};
    this.store.runInTransaction(()=>{
      revalidate(); this.assertRevisions(snapshot);
      this.store.db.run(`INSERT INTO task_integration_acceptances
        (receipt_id,snapshot_id,task_id,assessment_hash,evidence_json,created_at) VALUES (?,?,?,?,?,?)`,
      [intentId,snapshot.snapshotId,taskId,hierarchyDigest(evidence),JSON.stringify(evidence),new Date().toISOString()]);
    });
    this.store.scheduleSave();
    return {intentId,confirmationToken:token,expiresAt,snapshotId:snapshot.snapshotId,parentTaskId:taskId,
      parentTaskTitle:task.title,parentHeadOid:snapshot.parentHeadOid,automatedVerification:automated};
  }

  confirmUserApproval(taskId,input={},userContext={}, {revalidate=()=>{}}={}) {
    this.requireUser(userContext); revalidate();
    this.requireApprovalTarget(taskId);
    if(Object.keys(input).some(key=>!["requestId","snapshotId","confirmationToken","acknowledgedAutomatedFailure"].includes(key))
      || !/^[A-Za-z0-9:_-]{8,200}$/.test(input.requestId ?? "") || typeof input.confirmationToken!=="string"
      || input.confirmationToken.length>512 || typeof input.snapshotId!=="string" || !input.snapshotId
      || input.acknowledgedAutomatedFailure!==undefined && typeof input.acknowledgedAutomatedFailure!=="boolean") throw fail("INVALID_USER_APPROVAL","Invalid user approval",400);
    const intentId=input.confirmationToken.split(".")[0];
    const row=this.store.selectOne("SELECT * FROM task_integration_acceptances WHERE receipt_id=? AND task_id=? AND snapshot_id=?",
      [intentId,taskId,input.snapshotId]);
    if(!row) throw fail("USER_APPROVAL_INTENT_INVALID","Approval intent not found",403);
    const intent=JSON.parse(row.evidence_json);
    if(intent.kind!=="manual_approval_intent" || intent.actor.id!==userContext.id
      || intent.tokenHash!==hierarchyDigest(input.confirmationToken)) throw fail("USER_APPROVAL_INTENT_INVALID","Approval intent is invalid",403);
    const receiptId=`integration_user_approval:${hierarchyDigest([intentId,input.requestId])}`;
    const prior=this.readUserApproval(taskId,receiptId);
    if(prior) {
      if(JSON.parse(prior.evidence_json).acknowledgedAutomatedFailure!==(input.acknowledgedAutomatedFailure===true)) throw fail("IDEMPOTENCY_CONFLICT");
      return this.readStatus(taskId,{receiptId});
    }
    if(Date.parse(intent.expiresAt)<=this.now().getTime()) throw fail("USER_APPROVAL_INTENT_EXPIRED","Approval intent expired",410);
    if(intent.automatedVerification==="failed" && input.acknowledgedAutomatedFailure!==true) throw fail("AUTOMATED_FAILURE_ACKNOWLEDGEMENT_REQUIRED");
    const task=this.store.getTask(taskId);
    if((task.acceptance_assessment_json ?? null)!==intent.assessmentAtPreparation) throw fail("INTEGRATION_ACCEPTANCE_STALE");
    const snapshot=this.validateSnapshotForAssessment(task,{integrationSnapshotId:input.snapshotId});
    const evidence={kind:"manual_approval",actor:userContext,intentId,requestId:input.requestId,
      assessmentAtApproval:task.acceptance_assessment_json ?? null,automatedVerification:intent.automatedVerification,
      acknowledgedAutomatedFailure:input.acknowledgedAutomatedFailure===true};
    this.store.runInTransaction(()=>{
      revalidate(); this.assertRevisions(snapshot);
      if(this.readUserApproval(taskId,receiptId)) return;
      if((this.store.getTask(taskId).acceptance_assessment_json ?? null)!==evidence.assessmentAtApproval) throw fail("INTEGRATION_ACCEPTANCE_STALE");
      const consumed=this.store.selectOne("SELECT 1 FROM task_integration_acceptances WHERE task_id=? AND json_extract(evidence_json,'$.kind')='manual_approval' AND json_extract(evidence_json,'$.intentId')=?",[taskId,intentId]);
      if(consumed) throw fail("USER_APPROVAL_INTENT_CONSUMED");
      this.store.db.run(`INSERT INTO task_integration_acceptances
        (receipt_id,snapshot_id,task_id,assessment_hash,evidence_json,created_at) VALUES (?,?,?,?,?,?)`,
      [receiptId,input.snapshotId,taskId,hierarchyDigest(evidence),JSON.stringify(evidence),new Date().toISOString()]);
    });
    this.store.scheduleSave();
    return this.readStatus(taskId,{receiptId});
  }

}
export const taskIntegrationDomainHandlers=Object.freeze({
 taskIntegrationRequired:(store,task)=>Boolean(task&&store.hasTaskChildren(task.id)&&store.getTaskWorkspaceContext(store.getTask(task.id))?.repository),
 readTaskIntegrationSnapshot:(store,id,taskId=null)=>store.selectOne(`SELECT * FROM task_integration_snapshots WHERE snapshot_id=? AND (? IS NULL OR task_id=?)`,[id,taskId,taskId]),
 readTaskIntegrationAcceptance:(store,id,taskId)=>store.selectOne(`SELECT a.*,s.payload_json FROM task_integration_acceptances a JOIN task_integration_snapshots s ON s.snapshot_id=a.snapshot_id WHERE a.receipt_id=? AND a.task_id=?`,[id,taskId]),
 readTaskIntegrationUserApproval:(store,taskId,receiptId)=>new TaskIntegrationDatabase(store).readUserApproval(taskId,receiptId),
 assertTaskIntegrationRevisions:(store,graph)=>{assertIntegrationRevisions(store,graph);return {changed:false};},
 captureTaskIntegrationSnapshot(store,graph,value){
  const prior=store.selectOne("SELECT * FROM task_integration_snapshots WHERE snapshot_id=?",[value.snapshotId]);
  if(prior){const saved=JSON.parse(prior.payload_json);if(saved.parentTaskId!==graph.parentTaskId)throw fail("IDEMPOTENCY_CONFLICT");return saved;}
  assertIntegrationRevisions(store,graph);
  store.db.run(`INSERT INTO task_integration_snapshots (snapshot_id,task_id,worktree_id,parent_head_oid,hierarchy_revision,binding_revision,scope_hash,payload_json,content_hash,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,[value.snapshotId,graph.parentTaskId,value.parentWorktreeId,value.parentHeadOid,value.hierarchyRevision,value.bindingRevision,value.scopeHash,JSON.stringify(value),hierarchyDigest(value),value.createdAt]);
  store.scheduleSave();return value;
 },
 prepareTaskIntegrationApproval:(store,context,...args)=>new TaskIntegrationDatabase(store,context).prepareUserApproval(...args),
 confirmTaskIntegrationApproval:(store,context,...args)=>new TaskIntegrationDatabase(store,context).confirmUserApproval(...args)
});
