import { ordinaryWorker } from "./coordinationWorkerSession.mjs";
import { manualChildHold, MANUAL_CHILD_STOP } from "../application/manualChildStop.mjs";
import { DELIVERY_RECEIPT_MISSING } from "../domain/childDeliveryReceipt.mjs";

// Input revision alone does not change on a retry of the same snapshot.
export function reworkVersion(operation) {
  return [operation.revision, operation.progress.retryGeneration ?? 0, operation.updatedAt].join("/");
}

export function canRetryReclamation(store, operation) {
  return operation?.state === "blocked" && ["code", "cleanup"].includes(operation.phase)
    && ![DELIVERY_RECEIPT_MISSING, "STARTUP_ALLOCATION_PATH_MISSING", "STARTUP_CLEANUP_SCOPE_CHANGED"].includes(operation.errorCode)
    && !store.selectOne("SELECT 1 FROM child_delivery_interruptions WHERE operation_id=? LIMIT 1", [operation.operationId]);
}

export function reversibleReclamation(store, operation) {
  if (!operation || operation.state !== "blocked" || !["code","artifacts"].includes(operation.phase)
      || [MANUAL_CHILD_STOP, DELIVERY_RECEIPT_MISSING].includes(operation.errorCode)) return null;
  const { workerSessionId, parentWorkerSessionId, operationId, progress } = operation;
  if (progress.deletionOperationId || progress.previousDeletionOperationId || progress.cleanupAttempt
      || progress.executionStopped || progress.artifactsDelivered || progress.artifacts?.length
      || progress.preserveStartup || progress.completedAt || manualChildHold(store,workerSessionId)) return null;
  const task = store.getWorkerSession(workerSessionId);
  const parent = store.getWorkerSession(parentWorkerSessionId);
  if (!task || !parent || task.parent_logical_session_id !== parent.id || task.project_id !== parent.project_id
      || operation.projectId !== parent.project_id || parent.archived || parent.deletion_status
      || task.deletion_status || task.deletion_worktree_removed_at || task.archived
      || task.creation_state !== "ready" || !task.legacy_session_id) return null;
  const receipt = store.selectOne("SELECT * FROM child_reclamation_receipts WHERE worker_session_id=?", [workerSessionId]);
  const review = store.selectOne("SELECT * FROM coordination_shadow_reclamation WHERE worker_session_id=?", [workerSessionId]);
  if (receipt && (receipt.operation_id !== operationId || receipt.phase !== "delivery"
      || receipt.completed_at || receipt.parent_worker_session_id !== parent.id)) return null;
  if (review && (review.phase !== "delivery" || operation.actor.type !== "shadow_session"
      || operation.actor.id !== review.shadow_session_id
      || operation.approvalOperationId !== review.report_id + ":" + workerSessionId)) return null;
  if (!receipt && !review && task.completion_operation_id !== operation.approvalOperationId) return null;
  if (task.lifecycle_state === "done" && task.completion_operation_id !== operation.approvalOperationId) return null;
  if (store.selectOne(`SELECT 1 FROM child_delivery_interruptions WHERE operation_id=?
      UNION ALL SELECT 1 FROM session_deletion_operations WHERE worker_session_id=?
      UNION ALL SELECT 1 FROM child_artifact_cleanup_files WHERE worker_session_id=?
      UNION ALL SELECT 1 FROM worktree_cleanup_claims WHERE operation_id=? OR worktree_id IN
        (SELECT worktree_id FROM session_delivery_worktrees WHERE worker_session_id=?)
      UNION ALL SELECT 1 FROM child_session_delivery_operations WHERE child_worker_session_id=? AND state<>'superseded'
        AND rowid>(SELECT rowid FROM child_session_delivery_operations WHERE operation_id=?) LIMIT 1`,
      [operationId, workerSessionId, workerSessionId, operationId, workerSessionId, workerSessionId, operationId])) return null;
  for (const pin of operation.snapshot.artifacts ?? []) {
    if (store.selectOne("SELECT 1 FROM artifact_ownership_operations WHERE idempotency_key=?",
      [`child-delivery:${operationId}:${pin.artifactId}`])) return null;
  }
  if (progress.gitJobId) {
    const job = store.getWorktreeIntegrationJob(progress.gitJobId);
    if (job && (!["paused","completed","canceled"].includes(job.status)
        || job.details?.operationOutcome || job.details?.conflictResolution?.status === "running")) return null;
  }
  return {task, receipt, review};
}

// Called only inside the owning writer transaction after authenticating a
// native actor or resolving the dispatcher's current parent binding.
export function withdrawReclamation(service, operationId, version, actor, dispatchId = null) {
  const {store, repository} = service;
  const current = repository.getOperation(operationId);
  if (!current || reworkVersion(current) !== version) throw refusal("CHILD_DELIVERY_CHANGED","交付作业已变化，请刷新。");
  const reversible = reversibleReclamation(store, current);
  if (!reversible) throw refusal("CHILD_RECLAMATION_NOT_REVERSIBLE","无法确认资源尚未清理，已保留回收保护。");
  const {task, receipt, review} = reversible;
  const previous = store.selectOne(`SELECT dispatch_id FROM session_coordination_dispatches
    WHERE target_worker_session_id=? AND dispatch_id IS NOT ? AND json_extract(request_json,'$.action') IN ('send','create')
      AND status='completed' ORDER BY rowid DESC LIMIT 1`,[task.id,dispatchId]);
  const withdrawal = { actor, dispatchId, version, at:new Date().toISOString(),
    previousDispatchId:previous?.dispatch_id, receipt, review };
  const retired = repository.advanceOperation(current, { state:"superseded",
    progress:{ ...current.progress, withdrawal }, errorCode:"CHILD_RECLAMATION_WITHDRAWN",
    errorMessage:"已撤销回收，保留原工作区和会话。" });
  // Keep the immutable operation and its old receipt for audit. Release only
  // this revision's live claim. Recovery must never re-admit an earlier request.
  store.db.run("DELETE FROM coordination_waits WHERE owner=?", [operationId]);
  if (receipt) store.db.run("DELETE FROM child_reclamation_receipts WHERE worker_session_id=? AND operation_id=?", [task.id,operationId]);
  if (review) store.db.run("DELETE FROM coordination_shadow_reclamation WHERE worker_session_id=? AND report_id=?", [task.id,review.report_id]);
  store.db.run(`UPDATE session_coordination_dispatches SET status='cancelled',error_code='CHILD_RECLAMATION_WITHDRAWN',
    error_message=?,updated_at=? WHERE target_worker_session_id=? AND json_extract(request_json,'$.action')='request_reclamation'
    AND status<>'cancelled'`, [retired.errorMessage,withdrawal.at,task.id]);
  if (task.lifecycle_state === "done") {
    store.db.run(`UPDATE logical_sessions AS t SET lifecycle_state='in_progress',completion_operation_id=NULL,
      completion_source_type=NULL,updated_at=? WHERE t.logical_session_id=? AND ${ordinaryWorker()} AND completion_operation_id=?`,
      [withdrawal.at,task.id,current.approvalOperationId]);
  }
  service.repairChanged(retired.parentWorkerSessionId,task.id,null,[operationId,"superseded"]);
  service.onEvent("WorkerSessionChanged",{action:"child-delivery-state",entity:store.getWorkerSession(task.id),delivery:service.present(retired)});
  return retired;
}

function refusal(code,message) { return Object.assign(new Error(message), {code,statusCode:409}); }
