import { unboundStartupId } from "./unboundStartupCleanup.mjs";
import {enqueueCoordinationEffect} from "./coordinationEffects.mjs";
import { assertChildAutomationAllowed } from "../application/manualChildStop.mjs";
import { coordinationDelegation } from "../domain/coordinationDelegation.mjs";
import { DELIVERY_RECEIPT_MISSING } from "../domain/childDeliveryReceipt.mjs";
import { ChildTaskDeliveryRepository } from "./repositories/childTaskDeliveryRepository.mjs";

// These helpers compose with Task completion in its existing writer
// transaction. They never call a Provider, Git, or a filesystem service.
export function recordChildDeliveryApproval(store, approval, snapshot, actor) {
  const operation=new ChildTaskDeliveryRepository(store).createFromApproval(approval,snapshot,actor);
  enqueueCoordinationEffect(store,"child.delivery",{operationId:operation.operationId},{operationId:operation.operationId,phase:operation.phase,progress:operation.progress});
  return operation;
}

export function presentChildDelivery(store, operation) {
  if (!operation) return null;
  const cleanupPending = operation.state === "completed" && Boolean(store.selectOne(`
    SELECT 1 FROM child_artifact_cleanup_files WHERE task_id=?
    UNION ALL SELECT 1 FROM child_artifact_lifecycle l JOIN child_artifact_sweep q USING(artifact_id)
      WHERE l.retired_task_id=?
    UNION ALL SELECT 1 FROM child_reclamation_receipts WHERE task_id=? AND completed_at IS NULL
    UNION ALL SELECT 1 FROM coordination_shadow_reclamation WHERE task_id=? AND ?='shadow_session' LIMIT 1`,
  [operation.taskId, operation.taskId, operation.taskId, operation.taskId, operation.actor?.type ?? ""]));
  return { operationId: operation.operationId, taskId: operation.taskId, parentTaskId: operation.parentTaskId,
    title: operation.snapshot.title, state: operation.state, phase: operation.phase,
    errorCode: operation.errorCode, errorMessage: operation.errorMessage,
    createdAt: operation.createdAt, updatedAt: operation.updatedAt, cleanupPending,
    preservableStartupId: operation.errorCode === "STARTUP_ALLOCATION_PATH_MISSING" ? unboundStartupId(store,store.getTask(operation.taskId)) : null,
    gitJobId: operation.progress.gitJobId ?? null,
    acceptedHeadOid: store.getTaskCompletionOperation(operation.approvalOperationId)?.details?.childDelivery?.git?.headOid ?? null,
    artifacts: operation.snapshot.artifacts.filter(pin => pin.disposition !== "legacy").flatMap(pin =>
      (pin.deliveryVersions ?? [{ version: pin.currentVersion,
        contentHash: pin.versions?.find(item => item.version === pin.currentVersion)?.contentHash }])
        .map(version => ({ artifactId: pin.artifactId, title: pin.title, ...version }))),
    canRetry: operation.errorCode !== DELIVERY_RECEIPT_MISSING && ["blocked","waiting"].includes(operation.state) };
}

// Reused by Artifact ownership commits and delivery execution in the same
// central writer transaction. Host callbacks are an additional live guard.
export function assertChildDeliveryAuthority(store,id,{expectedSnapshot=null,requiredPhase=null}={}) {
  const operation=new ChildTaskDeliveryRepository(store).getOperation(id);
  const fail=(code,message)=>{throw Object.assign(new Error(message),{code,statusCode:409});};
  if(!operation||!["running","waiting"].includes(operation.state))fail("CHILD_DELIVERY_APPROVAL_INVALID","自动收尾凭据已失效。");
  let child=store.getTask(operation.taskId);
  const parent=store.getTask(operation.parentTaskId);
  if(!child&&operation.phase==='cleanup'&&operation.progress.deletionOperationId){
    const deletion=store.getTaskDeletionOperation(operation.progress.deletionOperationId);
    if(deletion?.state==='succeeded'&&deletion.taskId===operation.taskId
      &&deletion.input?.actor?.type==='child_delivery'&&deletion.input.actor.id===operation.operationId)
      child=store.selectOne("SELECT * FROM tasks WHERE id=? AND deletion_status='deleted'",[operation.taskId]);
  }
  if(!child||!parent||child.parent_task_id!==parent.id||child.work_id!==operation.workId||parent.work_id!==operation.workId||parent.archived||parent.deletion_status)
    fail("CHILD_DELIVERY_SCOPE_INVALID","父子任务已不在当前交付范围。");
  const retained = operation.progress.preserveStartup;
  if (retained && child.deletion_status !== 'deleted' && unboundStartupId(store,child) !== retained.startupId)
    fail('STARTUP_CLEANUP_SCOPE_CHANGED','启动记录或任务绑定已改变，请重新核对。');
  if(requiredPhase&&operation.phase!==requiredPhase)fail("CHILD_DELIVERY_PHASE_CHANGED","交付阶段已变化。");
  if(expectedSnapshot&&JSON.stringify(operation.snapshot)!==JSON.stringify(expectedSnapshot))fail("CHILD_DELIVERY_VERSION_CHANGED","交付版本已变化。");
  const receipt=store.selectOne(`SELECT r.session_id FROM child_reclamation_receipts r
    JOIN task_coordination_dispatches d ON d.dispatch_id=r.dispatch_id AND d.target_task_id=r.task_id
      AND d.parent_task_id=r.parent_task_id AND d.source_session_id=r.session_id
    WHERE r.operation_id=? AND r.task_id=? AND r.parent_task_id=? AND r.completed_at IS NULL
      AND (json_extract(d.request_json,'$.action')='request_reclamation' OR
        (json_extract(d.request_json,'$.closeoutMode')='host_on_result' AND d.status='completed'
          AND NOT EXISTS (SELECT 1 FROM task_coordination_dispatches newer WHERE newer.target_task_id=d.target_task_id
            AND newer.rowid>d.rowid AND json_extract(newer.request_json,'$.action') IN ('send','create'))))`,[id,child.id,parent.id]);
  const native=store.selectOne('SELECT native_user_id FROM child_reclamation_receipts WHERE operation_id=? AND task_id=? AND parent_task_id=? AND native_user_id IS NOT NULL AND completed_at IS NULL',[id,child.id,parent.id]);
  if(native){
    assertChildAutomationAllowed(store,child.id);
  }else if(receipt){
    const logical=store.getLogicalSession(receipt.session_id);
    if(!logical || logical.archived || store.getSession(logical.legacySessionId)?.taskId!==parent.id)
      fail("CHILD_DELIVERY_SCOPE_INVALID","发起回收的父会话已离开任务。");
    assertChildAutomationAllowed(store,child.id);
  }else if(operation.actor?.type==="shadow_session"){
    assertChildAutomationAllowed(store,operation.taskId);
    const delegation=coordinationDelegation(store,operation.actor.id);
    if(delegation?.kind!=="summary-shadow"||delegation.taskId!==operation.parentTaskId)fail("SHADOW_REVIEW_CHANGED","汇总会话授权或绑定已变化。");
    const amendment=store.selectOne(`SELECT pending.request_id FROM coordination_requests pending
      JOIN coordination_requests original ON original.request_id=pending.related_request_id
      JOIN json_each(COALESCE(original.dispatch_json,'[]')) dispatched
      WHERE pending.parent_task_id=? AND pending.status IN ('accepted','preparing','running','waiting')
        AND pending.relation IN ('supplement','depends_on','cancel')
        AND json_extract(dispatched.value,'$.taskId')=? LIMIT 1`,[parent.id,child.id]);
    if(amendment)fail("CHILD_REQUEST_PENDING",`该子任务仍有用户请求 ${amendment.request_id} 待处理。`);
    const review=store.selectOne(`SELECT r.* FROM coordination_shadow_reclamation r
      JOIN coordination_shadow_reports report ON report.report_id=r.report_id AND report.shadow_session_id=r.shadow_session_id AND report.main_session_id=r.main_session_id
      WHERE r.task_id=? AND r.shadow_session_id=? AND r.main_session_id=?`,[child.id,operation.actor.id,delegation.mainSessionId]);
    const latest=store.selectOne("SELECT dispatch_id FROM task_coordination_dispatches WHERE target_task_id=? AND COALESCE(json_extract(request_json,'$.action'),'')<>'request_reclamation' ORDER BY created_at DESC,dispatch_id DESC LIMIT 1",[child.id]);
    if(!review||`${review.report_id}:${child.id}`!==operation.approvalOperationId||(JSON.parse(review.recovery_json).latestDispatchId??null)!==(latest?.dispatch_id??null))fail("SHADOW_REVIEW_CHANGED","影子验收依据已变化，等待重新核对。");
  }else{
    const approval=store.getTaskCompletionOperation(operation.approvalOperationId);
    if(approval?.result!=="succeeded"||approval.details?.childDelivery?.taskId!==operation.taskId)fail("CHILD_DELIVERY_APPROVAL_INVALID","自动收尾凭据已失效。");
  }
  return operation;
}
