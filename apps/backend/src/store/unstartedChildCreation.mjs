import { coordinationEffectId } from "./coordinationEffects.mjs";
import { reworkVersion } from "./childRework.mjs";
import { unknownWorkspaceCodes } from "../application/projectWorkspaceOutcome.mjs";

// A create dispatch can fail after persisting its Task but before allocating
// a startup operation. Only its exact, empty staging row can be retired. The
// failed dispatch and original creation intent remain available for retry.
const failedDispatch = `
  d.status='failed' AND d.target_task_id IS NULL AND d.operation_id IS NULL AND d.mailbox_message_id IS NULL
  AND d.error_code NOT IN (${unknownWorkspaceCodes.map(code=>`'${code}'`).join(',')}) AND json_extract(d.request_json,'$.action')='create'
  AND d.parent_task_id=t.parent_task_id AND d.source_session_id=t.created_by_session_id
  AND t.idempotency_key='coordination:'||d.dispatch_id
  AND t.creation_intent_fingerprint IS NOT NULL
  AND t.project_id=(SELECT project_id FROM tasks WHERE id=d.parent_task_id)
  AND t.lifecycle_state='todo' AND t.archived=0 AND t.deletion_status IS NULL AND t.current_session_id IS NULL`;

export const skippedReclamation = {
  status:"cancelled", error_code:"CHILD_NOT_STARTED", error_message:"子任务创建失败，未启动，无需回收。"
};

// Only the management records being checked may be excluded. A new
// reclamation cannot hide an older dispatch or any actual allocation.
const noResourcesExcept = (dispatch = "NULL", operation = "NULL") => `
  NOT EXISTS (SELECT 1 FROM project_session_startup_operations WHERE task_id=t.id)
  AND NOT EXISTS (SELECT 1 FROM task_start_sessions WHERE task_id=t.id)
  AND NOT EXISTS (SELECT 1 FROM sessions WHERE task_id=t.id)
  AND NOT EXISTS (SELECT 1 FROM logical_sessions WHERE historical_task_id=t.id OR resource_id=t.id)
  AND NOT EXISTS (SELECT 1 FROM project_session_startup_bindings WHERE task_id=t.id)
  AND NOT EXISTS (SELECT 1 FROM execution_spaces WHERE task_id=t.id)
  AND NOT EXISTS (SELECT 1 FROM workspace_creation_requests WHERE task_id=t.id)
  AND NOT EXISTS (SELECT 1 FROM task_delivery_worktrees WHERE task_id=t.id)
  AND NOT EXISTS (SELECT 1 FROM artifacts WHERE bound_task_id=t.id)
  AND NOT EXISTS (SELECT 1 FROM artifact_references WHERE task_id=t.id)
  AND NOT EXISTS (SELECT 1 FROM child_artifact_cleanup_files WHERE task_id=t.id)
  AND NOT EXISTS (SELECT 1 FROM child_task_delivery_operations op WHERE op.child_task_id=t.id AND op.operation_id IS NOT ${operation}
    AND NOT (op.state='superseded' AND op.error_code IS 'CHILD_NOT_STARTED'
      AND json_extract(op.progress_json,'$.withdrawal.receipt.operation_id') IS op.operation_id
      AND json_extract(op.progress_json,'$.withdrawal.receipt.task_id') IS t.id))
  AND NOT EXISTS (SELECT 1 FROM child_reclamation_receipts WHERE task_id=t.id
    AND (operation_id IS NULL OR operation_id IS NOT ${operation}))
  AND NOT EXISTS (SELECT 1 FROM coordination_shadow_reclamation WHERE task_id=t.id)
  AND NOT EXISTS (SELECT 1 FROM task_deletion_operations WHERE task_id=t.id)
  AND NOT EXISTS (SELECT 1 FROM task_coordination_dispatches x WHERE x.parent_task_id=t.parent_task_id AND x.target_task_id=t.id
    AND NOT (json_extract(x.request_json,'$.action') IS 'request_reclamation' AND json_extract(x.request_json,'$.taskId') IS t.id
      AND (x.dispatch_id IS ${dispatch} OR (x.status='cancelled' AND x.error_code IS 'CHILD_NOT_STARTED'))))
  AND NOT EXISTS (SELECT 1 FROM tasks WHERE parent_task_id=t.id)`;
const noResources = noResourcesExcept();
export { noResources as noCreationResources };

// Outline reads already batch resource evidence. Only look up the matching
// receipt there. Mutations must recheck all resources in the writer transaction.
export const failedChildDispatch = `EXISTS (SELECT 1 FROM task_coordination_dispatches d
  WHERE d.dispatch_id=substr(t.idempotency_key,length('coordination:')+1)
    AND t.creation_error_code=d.error_code AND ${failedDispatch})`;
export const unstartedChildFailure = `CASE WHEN t.creation_state='failed' AND ${failedChildDispatch}
  THEN ${noResources} ELSE 0 END`;

export function isUnstartedChild(store, taskId, dispatchId = null) {
  return Boolean(store.selectOne(`SELECT 1 FROM tasks t WHERE t.id=? AND t.creation_state='failed'
    AND ${failedChildDispatch} AND ${noResourcesExcept("?")}`, [taskId,dispatchId]));
}

// Undo only the old, untouched placeholder created before any startup existed.
// Revalidate resources, receipt, version and worker ownership together before
// withdrawing the claim. Never manufacture a successful delivery.
export function retireEmptyReclamations(dispatch, after) {
  const {store,childDelivery} = dispatch;
  const rows = store.selectAll(`SELECT r.task_id FROM child_reclamation_receipts r
    JOIN child_task_delivery_operations op ON op.operation_id=r.operation_id
    WHERE r.task_id>? AND r.completed_at IS NULL AND op.state='blocked'
      AND op.error_code='STARTUP_ALLOCATION_REQUIRES_INSPECTION' ORDER BY r.task_id LIMIT 100`,[after]);
  for (const {task_id:taskId} of rows) store.runInTransaction(() => {
    const receipt = store.selectOne(`SELECT r.* FROM tasks t JOIN child_reclamation_receipts r ON r.task_id=t.id
      JOIN task_coordination_dispatches x ON x.dispatch_id=r.dispatch_id AND x.target_task_id=t.id
      WHERE t.id=? AND t.creation_state='failed' AND ${failedChildDispatch}
      AND r.phase='delivery' AND r.completed_at IS NULL AND r.parent_task_id=t.parent_task_id
      AND x.parent_task_id=t.parent_task_id AND x.source_session_id=r.session_id AND x.status='completed'
      AND x.operation_id IS NULL AND x.mailbox_message_id IS NULL AND json_extract(x.request_json,'$.action')='request_reclamation'
      AND json_extract(x.request_json,'$.taskId')=t.id AND ${noResourcesExcept("r.dispatch_id","r.operation_id")}`,[taskId]);
    if (!receipt) return;
    const op = childDelivery.getOperation(receipt.operation_id);
    if (op?.taskId!==taskId || op.parentTaskId!==receipt.parent_task_id || op.approvalOperationId!==receipt.dispatch_id
        || op.actor.type!=="parent_session" || op.actor.id!==receipt.session_id || op.state!=="blocked" || op.phase!=="code"
        || op.errorCode!=="STARTUP_ALLOCATION_REQUIRES_INSPECTION" || op.revision!==1 || op.snapshot.version!==2
        || op.snapshot.taskId!==taskId || op.snapshot.parentTaskId!==op.parentTaskId || op.snapshot.projectId!==op.projectId
        || op.snapshot.git!==null || op.snapshot.artifacts?.length!==0 || op.snapshot.sessionIds?.length!==0
        || op.progress.purpose!=="deliver_and_reclaim" || Object.keys(op.progress).length!==1
        || childDelivery.interruptedDelivery(op.operationId)
        || store.selectOne(`SELECT 1 FROM coordination_effect_queue WHERE outbox_id=? AND status='pending'
          AND json_extract(payload_json,'$.phase')='executing'`,[coordinationEffectId("child.delivery",{operationId:op.operationId})])) return;
    const withdrawal = {actor:{type:"system"}, version:reworkVersion(op), receipt, at:new Date().toISOString()};
    childDelivery.repository.advanceOperation(op,{state:"superseded",progress:{...op.progress,withdrawal},
      errorCode:skippedReclamation.error_code,errorMessage:skippedReclamation.error_message});
    store.db.run("DELETE FROM child_reclamation_receipts WHERE task_id=? AND operation_id=?",[taskId,op.operationId]);
    dispatch.update(receipt.dispatch_id,skippedReclamation);
    if (!isUnstartedChild(store,taskId)) throw new Error("Child allocation changed during reclamation recovery");
    store.db.run("DELETE FROM coordination_waits WHERE condition='child_reclaimed' AND subject=?",[taskId]);
  });
  return rows;
}

const failedCreations = `FROM task_coordination_dispatches d JOIN tasks t ON ${failedDispatch}`;

export function settleUnstartedChildren(store, { dispatchId, after = "" } = {}) {
  const rows = store.selectAll(`SELECT d.dispatch_id,d.error_code,t.id,t.parent_task_id
    ${failedCreations} WHERE ${dispatchId == null ? "d.dispatch_id>?" : "d.dispatch_id=?"}
      AND t.creation_state='pending' AND ${noResources} ORDER BY d.dispatch_id LIMIT 100`, [dispatchId ?? after]);
  const parents = new Set();
  for (const row of rows) {
    store.setTaskCreationState(row.id, "failed", row.error_code);
    parents.add(row.parent_task_id);
  }
  return { rows, parents };
}

// Reopen only the same empty attempt while the failed receipt is still current.
export function resumeUnstartedChild(store, dispatchId) {
  const child = store.selectOne(`SELECT t.id ${failedCreations}
    WHERE d.dispatch_id=? AND t.creation_state='failed' AND t.creation_error_code=d.error_code
      AND ${noResources}`, [dispatchId]);
  if (child) store.setTaskCreationState(child.id, "pending");
}
