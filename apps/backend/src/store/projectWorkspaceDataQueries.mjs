import { primaryWorker } from "./projectWorkspaceDataOwnership.mjs";
import { conflictStepAnswered } from "./conflictDecisionState.mjs";
import { sessionHasActiveRun } from "../utils/sessionPresentation.mjs";
import { unstartedChildFailure } from "./unstartedChildCreation.mjs";

export function readParentDeliveryWorktree(store, worktreeId) {
  const parent = store.selectOne(`SELECT p.worktree_id FROM session_delivery_worktrees c
    JOIN logical_sessions t ON t.logical_session_id = c.worker_session_id
    JOIN (SELECT t.logical_session_id,t.project_id FROM logical_sessions t WHERE ${primaryWorker} AND t.deleted_at IS NULL) parent
      ON parent.logical_session_id=t.parent_logical_session_id AND parent.project_id=t.project_id
    JOIN session_delivery_worktrees p ON p.worker_session_id=parent.logical_session_id AND p.repository_id=c.repository_id
    WHERE c.worktree_id=? AND ${primaryWorker} AND t.deleted_at IS NULL`, [worktreeId]);
  return parent ? store.getGitWorktree(parent.worktree_id) : null;
}

// Sync writes only the following checkout. Include its shadow Sessions, but
// never infer execution from a queue, an outstanding receipt or an approval.
export function hasRunningWorktreeSession(store, worktreeId) {
  return Boolean(store.selectOne(`SELECT 1 FROM logical_sessions l
    JOIN sessions s ON s.id=l.legacy_session_id
    WHERE l.active_workspace_id=? AND l.deleted_at IS NULL AND s.deleted_at IS NULL
      AND (s.status='running' OR EXISTS (
        SELECT 1 FROM session_turns t WHERE t.session_id=s.id AND t.execution_status='running'
      )) LIMIT 1`, [worktreeId]));
}

export function readAutoFollowDraftId(store, repositoryId, worktreeId, revision) {
  return store.selectOne(`SELECT id FROM worktree_integration_jobs
    WHERE repository_id=? AND auto_follow_source_id=? AND status='awaiting_confirmation'
      AND json_extract(details_json,'$.automaticFollow.revision')=?`,
  [repositoryId, worktreeId, revision])?.id ?? null;
}

export function hasBusyWorktreeSession(store, worktreeId, baselineId) {
  const routes = store.selectAll("SELECT DISTINCT legacy_session_id FROM logical_sessions WHERE active_workspace_id IN (?,?) AND deleted_at IS NULL AND legacy_session_id IS NOT NULL",
    [worktreeId, baselineId ?? null]);
  for (const { legacy_session_id: id } of routes) {
    if (sessionHasActiveRun(store.getSession(id)) || store.hasUnsettledSessionRuntimeWork(id)) return true;
  }
  return false;
}
export function readOtherWorkerSessionWorktreeOwner(store,p0,p1) { return store.selectOne("SELECT 1 FROM session_delivery_worktrees WHERE worktree_id=? AND worker_session_id<>? LIMIT 1",[p0,p1]); }
export function readCompetingChildDelivery(store,p0,p1) { return store.selectOne("SELECT 1 FROM child_session_delivery_operations WHERE child_worker_session_id=? AND state IN ('queued','running','waiting') AND operation_id<>? LIMIT 1",[p0,p1]); }
export function readActiveRepositoryIntegrationJobs(store,p0) { return store.selectAll("SELECT * FROM worktree_integration_jobs WHERE repository_id=? AND status IN ('running','cancellation_requested')",[p0]); }
export function readGitArtifactPromotionReceipts(store,p0,p1,p2) { return store.selectAll(`SELECT p.authorization_json FROM artifact_repository_promotions p
        JOIN artifacts a ON a.artifact_id=p.artifact_id AND a.status='active'
        JOIN artifact_versions v ON v.artifact_id=p.artifact_id AND v.version=p.version
        WHERE p.repository_path=? AND p.target_path=? AND p.content_hash=?`,[p0,p1,p2]); }
export function readWorktreeDeliveryOwner(store,p0) { return store.selectOne("SELECT 1 FROM session_delivery_worktrees WHERE worktree_id=? LIMIT 1",[p0]); }
export function readWorktreeDeliveryOwnerForRemoval(store,p0) { return store.selectOne("SELECT 1 FROM session_delivery_worktrees WHERE worktree_id=? UNION ALL SELECT 1 FROM project_git_bindings WHERE worktree_id=? LIMIT 1",[p0,p0]); }
export function readGitRepositoryForPath(store,p0,p1) { return store.selectOne("SELECT repository_id FROM git_worktrees WHERE path=? OR canonical_path=? LIMIT 1",[p0,p1]); }
export function readConflictDecisionWait(store, workerSessionId, sessionId, instructionId) {
  if (!workerSessionId || !sessionId || !instructionId) return null;
  const saved = store.records.executionChecklistPlans.get(workerSessionId,{instructionId});
  const plan = saved?.instructionId === instructionId && saved.logicalSessionId === workerSessionId &&
    store.getLogicalSession(saved.logicalSessionId)?.legacySessionId === sessionId ? saved : null;
  const completed = plan?.lifecycle === "completed" ? plan : null;
  // An asynchronous question can remain pending when the user replies in chat.
  // Only supersede questions within the completed instruction and binding.
  const request = store.selectOne(`SELECT id,status,raw_metadata_json FROM session_items WHERE session_id=?
    AND type='userInput' AND status IN ('pending','dispatching') AND json_extract(raw_metadata_json,'$.conflictStepId') IS NULL AND NOT (
      binding_id IS ? AND created_at BETWEEN COALESCE(?,'') AND COALESCE(?,'')
      AND COALESCE(json_extract(raw_metadata_json,'$.userInput.responseMode'),'')='message')
    ORDER BY created_at DESC LIMIT 1`,[sessionId,completed?.anchorBindingId ?? null,
      completed?.createdAt ?? null,completed?.updatedAt ?? null]);
  if (request?.status === "dispatching") return {inProgress:true, answering:true};
  if (request) {
    const questions = JSON.parse(request.raw_metadata_json ?? "{}").userInput?.questions ?? [];
    const body = questions.map(q => q.isSecret ? "请打开冲突会话回答私密问题。" :
      [q.question,...(q.options ?? []).map(option => option.label)].filter(Boolean).join("\n")).join("\n\n");
    if (body) return {stepId:request.id,messageId:request.id,question:body.slice(0,2000)};
  }
  if (completed) return {completedAt:completed.updatedAt};
  if (!plan) return null;
  const step = plan.steps.find(step => step.status === "blocked" &&
    (step.requiresUser || step.reason?.startsWith("需要用户决定：") || /等待用户(?:选择|决定)/u.test(step.reason ?? "")));
  if (step && conflictStepAnswered(store, sessionId, plan, step)) return {answered:true};
  if (step) return {stepId:step.stepId, question:step.reason.replace(/^需要用户决定：/u,"").trim()};
  const blocked = plan.steps.find(item => item.status === "blocked" && item.reason?.trim());
  return blocked ? {kind:"blocked",stepId:blocked.stepId,question:blocked.reason} : {inProgress:plan.steps.some(item => item.status === "inProgress")};
}

export function readApprovedChildDeliveryRow(store, operationId) {
  const row = store.selectOne("SELECT * FROM child_session_delivery_operations WHERE operation_id=?", [operationId]);
  return row && { ...row, nativeReclamation:Boolean(store.selectOne('SELECT 1 FROM child_reclamation_receipts WHERE operation_id=? AND native_user_id IS NOT NULL AND completed_at IS NULL',[operationId])), approval: row.approval_operation_id ? store.getWorkerSessionCompletionOperation(row.approval_operation_id) : null };
}
export function readFailedWorkerSessionDeletion(store,p0) { return store.selectOne("SELECT operation_id FROM session_deletion_operations WHERE worker_session_id=? AND state='failed' ORDER BY rowid DESC LIMIT 1",[p0]); }
export function readWorkerSessionActiveStartup(store,p0) { return store.selectOne(`SELECT startup_operation_id FROM project_session_startup_operations WHERE worker_session_id=?
       AND state IN ('allocated','worktree_prepared','session_bound','provider_bound','compensating') LIMIT 1`,[p0]); }
export function readWorkerSessionActiveExecutionSpace(store,p0) { return store.selectOne("SELECT execution_space_id FROM execution_spaces WHERE worker_session_id=? AND status IN ('pending','preparing','binding') LIMIT 1",[p0]); }
export function readDeletionChildWorkerSessions(store, parentId) {
  return store.selectAll(`SELECT t.logical_session_id AS id FROM logical_sessions t
    WHERE ${primaryWorker} AND t.parent_logical_session_id=? AND t.deletion_status IS NOT 'deleted'
    AND NOT (${unstartedChildFailure}) ORDER BY id`, [parentId]);
}
export function readSharedDeletionWorktree(store, treeId, workerId, sessionIds) {
  return Boolean(readOtherWorkerSessionWorktreeOwner(store, treeId, workerId) || store.selectOne(`SELECT 1 FROM logical_sessions
    WHERE active_workspace_id=? AND logical_session_id<>? AND deleted_at IS NULL AND (legacy_session_id IS NULL
      OR legacy_session_id NOT IN (SELECT value FROM json_each(?))) LIMIT 1`,[treeId,workerId,JSON.stringify(sessionIds)]));
}
export function readWorktreeOwnedByStartup(store,p0,p1) { return store.selectOne(`SELECT worktree_id FROM git_worktrees
       WHERE repository_id=? AND created_by_startup_operation_id=? AND dedicated=1
       ORDER BY rowid DESC LIMIT 1`,[p0,p1]); }
