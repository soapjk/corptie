import { conflictStepAnswered } from "./conflictDecisionState.mjs";
import { sessionHasActiveRun } from "../utils/sessionPresentation.mjs";

export function readParentDeliveryWorktree(store, worktreeId) {
  const parent = store.selectOne(`SELECT p.worktree_id FROM task_delivery_worktrees c
    JOIN tasks t ON t.id = c.task_id JOIN task_delivery_worktrees p ON p.task_id = t.parent_task_id
    WHERE c.worktree_id = ?`, [worktreeId]);
  return parent ? store.getGitWorktree(parent.worktree_id) : null;
}

export function hasBusyWorktreeSession(store, worktreeId, baselineId) {
  for (const id of new Set([worktreeId, baselineId].filter(Boolean))) {
    for (const route of store.listLogicalSessionsByWorkspaceId(id)) {
      if (sessionHasActiveRun(store.getSession(route.legacySessionId))
        || store.hasUnsettledSessionRuntimeWork(route.legacySessionId)) return true;
    }
  }
  return false;
}
export function readOtherTaskWorktreeOwner(store,p0,p1) { return store.selectOne("SELECT 1 FROM task_delivery_worktrees WHERE worktree_id=? AND task_id<>? LIMIT 1",[p0,p1]); }
export function readCompetingChildDelivery(store,p0,p1) { return store.selectOne("SELECT 1 FROM child_task_delivery_operations WHERE child_task_id=? AND state IN ('queued','running','waiting') AND operation_id<>? LIMIT 1",[p0,p1]); }
export function readActiveRepositoryIntegrationJobs(store,p0) { return store.selectAll("SELECT * FROM worktree_integration_jobs WHERE repository_id=? AND status IN ('running','cancellation_requested')",[p0]); }
export function readGitArtifactPromotionReceipts(store,p0,p1,p2) { return store.selectAll(`SELECT p.authorization_json FROM artifact_repository_promotions p
        JOIN artifacts a ON a.artifact_id=p.artifact_id AND a.status='active'
        JOIN artifact_versions v ON v.artifact_id=p.artifact_id AND v.version=p.version AND v.content_hash=p.content_hash
        WHERE p.repository_path=? AND p.target_path=? AND p.content_hash=?`,[p0,p1,p2]); }
export function readWorktreeDeliveryOwner(store,p0) { return store.selectOne("SELECT 1 FROM task_delivery_worktrees WHERE worktree_id=? LIMIT 1",[p0]); }
export function readWorktreeDeliveryOwnerForRemoval(store,p0) { return store.selectOne("SELECT 1 FROM task_delivery_worktrees WHERE worktree_id=? LIMIT 1",[p0]); }
export function readRetiredWorktreeStartups(store,p0) { return store.selectAll("SELECT startup_operation_id,worktree_base_context_json FROM work_session_startup_operations WHERE worktree_id=?",[p0]); }
export function readSnapshotDeliveryReferences(store,p0,p1) { return store.selectAll("SELECT task_id FROM task_delivery_worktrees WHERE base_commit_oid=? AND worktree_id<>?",[p0,p1]); }
export function readSnapshotStartupReferences(store,p0,p1) { return store.selectAll("SELECT startup_operation_id,worktree_base_context_json FROM work_session_startup_operations WHERE startup_operation_id<>? AND (worktree_id IS NULL OR worktree_id<>?)",[p0,p1]); }
export function readSnapshotIntegrationReferences(store,p0) { return store.selectAll("SELECT details_json FROM worktree_integration_jobs WHERE repository_id=? AND status IN ('queued','running','paused','cancellation_requested','replanning')",[p0]); }
export function readGitRepositoryForPath(store,p0,p1) { return store.selectOne("SELECT repository_id FROM git_worktrees WHERE path=? OR canonical_path=? LIMIT 1",[p0,p1]); }
export function readConflictDecisionWait(store, taskId, sessionId, instructionId) {
  if (!taskId || !sessionId || !instructionId) return null;
  const row = store.selectOne("SELECT body_json FROM execution_checklists WHERE task_id=?", [taskId]);
  const saved = row && JSON.parse(row.body_json);
  const plan = saved?.instructionId === instructionId &&
    store.getLogicalSession(saved.logicalSessionId)?.legacySessionId === sessionId ? saved : null;
  const completed = plan?.lifecycle === "completed" ? plan : null;
  // An asynchronous question can remain pending when the user replies in chat.
  // Only supersede questions within the completed instruction and binding.
  const request = store.selectOne(`SELECT id,raw_metadata_json FROM session_items WHERE session_id=?
    AND type='userInput' AND status='pending' AND json_extract(raw_metadata_json,'$.conflictStepId') IS NULL AND NOT (
      binding_id IS ? AND created_at BETWEEN COALESCE(?,'') AND COALESCE(?,'')
      AND COALESCE(json_extract(raw_metadata_json,'$.userInput.responseMode'),'')='message')
    ORDER BY created_at DESC LIMIT 1`,[sessionId,completed?.anchorBindingId ?? null,
      completed?.createdAt ?? null,completed?.updatedAt ?? null]);
  if (request) {
    const questions = JSON.parse(request.raw_metadata_json ?? "{}").userInput?.questions ?? [];
    const body = questions.map(q => q.isSecret ? "请打开冲突会话回答私密问题。" :
      [q.question,...(q.options ?? []).map(option => option.label)].filter(Boolean).join("\n")).join("\n\n");
    if (body) return {stepId:request.id,messageId:request.id,question:body.slice(0,2000)};
  }
  if (completed) return {completedAt:completed.updatedAt};
  if (!plan || plan.closed) return null;
  const step = plan.steps.find(step => step.status === "blocked" &&
    (step.reason?.startsWith("需要用户决定：") || /等待用户(?:选择|决定)/u.test(step.reason ?? "")));
  if (step && conflictStepAnswered(store, sessionId, plan, step)) return {answered:true};
  if (step) return {stepId:step.stepId, question:step.reason.replace(/^需要用户决定：/u,"").trim()};
  const blocked = plan.steps.find(item => item.status === "blocked" && item.reason?.trim());
  return blocked ? {kind:"blocked",stepId:blocked.stepId,question:blocked.reason} : {inProgress:plan.steps.some(item => item.status === "inProgress")};
}

export function readApprovedChildDeliveryRow(store, operationId) {
  const row = store.selectOne("SELECT * FROM child_task_delivery_operations WHERE operation_id=?", [operationId]);
  return row && { ...row, nativeReclamation:Boolean(store.selectOne('SELECT 1 FROM child_reclamation_receipts WHERE operation_id=? AND native_user_id IS NOT NULL AND completed_at IS NULL',[operationId])), approval: row.approval_operation_id ? store.getTaskCompletionOperation(row.approval_operation_id) : null };
}
export function readFailedTaskDeletion(store,p0) { return store.selectOne("SELECT operation_id FROM task_deletion_operations WHERE task_id=? AND state='failed' ORDER BY rowid DESC LIMIT 1",[p0]); }
export function readPriorFailedTaskDeletion(store,p0) { return store.selectOne("SELECT operation_id FROM task_deletion_operations WHERE task_id=? AND state='failed' ORDER BY rowid DESC LIMIT 1",[p0]); }
export function readTaskActiveStartup(store,p0) { return store.selectOne(`SELECT startup_operation_id FROM work_session_startup_operations WHERE task_id=?
       AND state IN ('allocated','worktree_prepared','session_bound','provider_bound','compensating') LIMIT 1`,[p0]); }
export function readTaskActiveExecutionSpace(store,p0) { return store.selectOne("SELECT execution_space_id FROM execution_spaces WHERE task_id=? AND status IN ('pending','preparing','binding') LIMIT 1",[p0]); }
export function readDeletionChildTasks(store,p0) { return store.selectAll("SELECT id FROM tasks WHERE parent_task_id=? AND COALESCE(deletion_status,'')<>'deleted' ORDER BY id",[p0]); }
export function readDeletionWorktreeTasks(store,p0) { return store.selectAll("SELECT task_id AS id FROM task_delivery_worktrees WHERE worktree_id=?",[p0]); }
export function readWorktreeOwnedByStartup(store,p0,p1) { return store.selectOne(`SELECT worktree_id FROM git_worktrees
       WHERE repository_id=? AND created_by_startup_operation_id=? AND dedicated=1
       ORDER BY rowid DESC LIMIT 1`,[p0,p1]); }
