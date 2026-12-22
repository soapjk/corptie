import { isSelfDelivery } from "../domain/childDeliveryActor.mjs";
import { reversibleReclamation, reworkVersion } from "./childRework.mjs";
import { isDescendant } from "../domain/sessionAuthorization.mjs";
import { matchesReviewedResult } from "./storedDispatchRequest.mjs";
import { unboundStartupId } from "./unboundStartupCleanup.mjs";
import {enqueueCoordinationEffect} from "./coordinationEffects.mjs";
import { coordinationDelegation } from "../domain/coordinationDelegation.mjs";
import { DELIVERY_RECEIPT_MISSING } from "../domain/childDeliveryReceipt.mjs";
import { ChildTaskDeliveryRepository } from "./repositories/childTaskDeliveryRepository.mjs";

// These helpers compose with Task completion in its existing writer
// transaction. They never call a Provider, Git, or a filesystem service.
export function recordChildDeliveryApproval(store, approval, snapshot, actor) {
  const operation=new ChildTaskDeliveryRepository(store).createFromApproval(approval,snapshot,actor);
  enqueueCoordinationEffect(store,"child.delivery",{operationId:operation.operationId});
  return operation;
}

function messageBlocker(store,operation) {
  if (operation.state!=="waiting" || operation.errorCode!=="TASK_HIERARCHY_BUSY" || operation.progress.gitJobId) return;
  const wait = store.selectOne(`SELECT subject FROM coordination_waits WHERE owner=? AND condition='session_idle'
    AND resource='UNSETTLED_DELIVERY'`,[operation.operationId]);
  if (!wait || store.getSession(wait.subject)?.workerSessionId!==operation.workerSessionId) return;
  const block = store.getSessionRuntimeBlocker(wait.subject,{includeCount:false,includeDeliveryId:true,
    deferChildInstructions:isSelfDelivery(operation) && store.getLogicalSession(operation.actor.id)?.legacySessionId===wait.subject});
  if (!block?.deliveryId) return;
  const receipt = store.getMessageDelivery(block.deliveryId);
  if (!receipt) return;
  return {messageId:receipt.messageId,status:receipt.status,attempts:receipt.attemptCount,
    receiptPending:Boolean(receipt.pendingProviderTurnId || receipt.providerTurnId || receipt.providerAcknowledgedAt)};
}

export function presentChildDelivery(store, operation) {
  if (!operation) return null;
  const cleanupPending = operation.progress.purpose !== "deliver_only" && operation.state === "completed" && Boolean(store.selectOne(`
    SELECT 1 FROM child_artifact_cleanup_files WHERE worker_session_id=?
    UNION ALL SELECT 1 FROM child_artifact_lifecycle l JOIN child_artifact_sweep q USING(artifact_id)
      WHERE l.retired_worker_session_id=?
    UNION ALL SELECT 1 FROM child_reclamation_receipts WHERE worker_session_id=? AND completed_at IS NULL
    UNION ALL SELECT 1 FROM coordination_shadow_reclamation WHERE worker_session_id=? AND ?='shadow_session' LIMIT 1`,
  [operation.workerSessionId, operation.workerSessionId, operation.workerSessionId, operation.workerSessionId, operation.actor?.type ?? ""]));
  const blocker = messageBlocker(store,operation);
  return { ...(blocker && {messageBlocker:blocker}), operationId: operation.operationId, revision: operation.revision,
    withdrawalVersion: reversibleReclamation(store,operation) ? reworkVersion(operation) : null, workerSessionId: operation.workerSessionId, parentWorkerSessionId: operation.parentWorkerSessionId,
    purpose: operation.progress.purpose ?? "deliver_and_reclaim", title: operation.snapshot.title, state: operation.state, phase: operation.phase,
    errorCode: operation.errorCode, errorMessage: operation.errorMessage,
    createdAt: operation.createdAt, updatedAt: operation.updatedAt, cleanupPending,
    preservableStartupId: operation.errorCode === "STARTUP_ALLOCATION_PATH_MISSING" ? unboundStartupId(store,store.getWorkerSession(operation.workerSessionId)) : null,
    deliveredGit: operation.progress.codeDelivered && operation.snapshot.git ? operation.progress.deliveredGit ?? { headOid: operation.snapshot.git.headOid } : null,
    gitJobId: operation.progress.gitJobId ?? null,
    acceptedHeadOid: store.getWorkerSessionCompletionOperation(operation.approvalOperationId)?.details?.childDelivery?.git?.headOid ?? null,
    artifacts: (operation.snapshot.artifacts ?? []).filter(pin => pin.disposition !== "legacy").flatMap(pin =>
      (pin.deliveryVersions ?? [{ version: pin.currentVersion,
        contentHash: pin.versions?.find(item => item.version === pin.currentVersion)?.contentHash }])
        .map(version => ({ artifactId: pin.artifactId, title: pin.title, ...version }))),
    canRetry: (operation.errorCode !== DELIVERY_RECEIPT_MISSING || (operation.phase === "code" && Boolean(operation.snapshot.git?.headOid && operation.snapshot.git.parentWorktreeId && operation.progress.gitJobId))) && ["blocked","waiting"].includes(operation.state) };
}

// Reused by Artifact ownership commits and delivery execution in the same
// central writer transaction. Host callbacks are an additional live guard.
export function assertChildDeliveryAuthority(store,id,{requiredPhase=null}={}) {
  const operation=new ChildTaskDeliveryRepository(store).getOperation(id, {requireRelationship:true});
  const fail=(code,message)=>{throw Object.assign(new Error(message),{code,statusCode:409});};
  if(!operation||!["running","waiting"].includes(operation.state))fail("CHILD_DELIVERY_APPROVAL_INVALID","自动收尾凭据已失效。");
  if(requiredPhase&&operation.phase!==requiredPhase)fail("CHILD_DELIVERY_PHASE_CHANGED","交付阶段已变化。");
  if (operation.progress.purpose === "deliver_only") {
    if (isSelfDelivery(operation) && operation.actor.id !== operation.workerSessionId)
      fail("CHILD_DELIVERY_APPROVAL_INVALID", "交付会话与子会话不一致。");
    // The request key belongs to the parent. A different executor must
    // still have its own live delegation whenever a queued job resumes.
    if (operation.actor.type === "parent_session" && operation.actor.id !== operation.parentWorkerSessionId) {
      const delegation = coordinationDelegation(store, operation.actor.id, { summaryCapability: "deliver_children" });
      if (delegation?.mainSessionId !== operation.parentWorkerSessionId)
        fail("SHADOW_REVIEW_CHANGED", "发起交付的影子会话已失去父会话委托。");
    }
    if (operation.phase === "cleanup" || requiredPhase === "cleanup") fail("CHILD_DELIVERY_PHASE_CHANGED","独立交付不能清理工作树。");
    return operation;
  }
  if(store.selectOne(`SELECT 1 FROM child_reclamation_receipts
      WHERE operation_id=? AND worker_session_id=? AND parent_worker_session_id=? AND completed_at IS NULL`,
      [id,operation.workerSessionId,operation.parentWorkerSessionId]))return operation;
  if(operation.actor?.type==="shadow_session"){
    const delegation=coordinationDelegation(store,operation.actor.id,{summaryCapability:'deliver_children'});
    if(delegation?.kind!=="summary-shadow"||(delegation.workerSessionId !== operation.parentWorkerSessionId && !isDescendant(store,store.getWorkerSession(delegation.workerSessionId),store.getWorkerSession(operation.parentWorkerSessionId))))fail("SHADOW_REVIEW_CHANGED","汇总会话授权或绑定已变化。");
    const review=store.selectOne(`SELECT r.* FROM coordination_shadow_reclamation r
      JOIN coordination_shadow_reports report ON report.report_id=r.report_id AND report.shadow_session_id=r.shadow_session_id AND report.main_session_id=r.main_session_id
      WHERE r.worker_session_id=? AND r.shadow_session_id=? AND r.main_session_id=?`,[operation.workerSessionId,operation.actor.id,delegation.mainSessionId]);
    if(!review||`${review.report_id}:${operation.workerSessionId}`!==operation.approvalOperationId)fail("SHADOW_REVIEW_CHANGED","影子验收依据已变化。");
    if(operation.phase==="code" && !operation.progress.codeDelivered && !matchesReviewedResult(store,review))
      fail("SHADOW_REVIEW_CHANGED","派发结果已变化，不能沿用旧评审合入。");
  }else{
    const approval=store.getWorkerSessionCompletionOperation(operation.approvalOperationId);
    if(approval?.result!=="succeeded"||approval.details?.childDelivery?.workerSessionId!==operation.workerSessionId)fail("CHILD_DELIVERY_APPROVAL_INVALID","自动收尾凭据已失效。");
  }
  return operation;
}
