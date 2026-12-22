import { primaryWorker } from "./projectWorkspaceDataOwnership.mjs";
import { createHash } from "node:crypto";
import { sessionArchiveBlocked } from "./sessionArchiveGuard.mjs";
import { isTaskDeletionUser } from "../domain/taskDeletionUser.mjs";

function reject(code) {
  throw Object.assign(new Error(code), { code, statusCode: 409 });
}

// This query also runs for one item in the writer transaction that freezes it.
// No external work, history materialisation or project-wide scan in that case.
function candidates(store, projectId, targets, cursor = "", claimed = null) {
  const rows = store.selectAll(`SELECT t.logical_session_id AS workerSessionId, t.logical_session_id AS logicalSessionId,
      s.id AS sessionId, t.title, s.updated_at AS updatedAt, s.status, (s.pinned OR t.pinned) AS pinned,
      t.ownership_revision - ${claimed ? 1 : 0} AS taskRevision, t.lifecycle_state AS lifecycle, t.parent_logical_session_id AS parentId,
      t.routing_version AS routing, t.active_thread_id AS thread,
      t.active_workspace_id AS workspace, w.worktree_id AS deliveryTree, w.binding_revision AS deliveryRevision,
      r.turn_id AS lastTurn, r.execution_status AS lastState, r.updated_at AS lastTurnAt,
      (SELECT id FROM session_items WHERE session_id=s.id ORDER BY created_at DESC,id DESC LIMIT 1) AS latestItem,
      (SELECT json_group_array(provider_id) FROM provider_thread_bindings
        WHERE logical_session_id=t.logical_session_id AND provider_session_id IS NOT NULL) AS providers,
      g.repository_id AS repositoryId, g.branch_name AS branchName, g.canonical_path AS path,
      CASE
        WHEN ${claimed ? "t.deletion_status IS NOT 'deleting'" : "t.deletion_status IS NOT NULL"}
          OR t.creation_state IS NOT 'ready' OR t.transition_state IS NOT NULL
          OR t.processing_source IS NOT NULL OR t.execution_status IN ('running','blocked','queued')
          THEN 'RESOURCE_BUSY'
        WHEN EXISTS (SELECT 1 FROM execution_spaces e WHERE e.worker_session_id=t.logical_session_id AND e.strategy='managedSandbox'
          AND e.status!='released') THEN 'MANAGED_SANDBOX'
        WHEN COALESCE(w.worktree_id,t.active_workspace_id) IS NOT NULL
          AND (g.dedicated IS NOT 1 OR g.is_main OR g.availability!='available' OR g.detached OR g.locked OR g.prunable
            OR w.repository_id IS NOT NULL AND w.repository_id!=g.repository_id) THEN 'WORKTREE_UNAVAILABLE'
        WHEN NOT EXISTS (SELECT 1 FROM provider_thread_bindings b WHERE b.provider_thread_id=t.active_thread_id
          AND b.logical_session_id=t.logical_session_id AND b.state='active') THEN 'PROVIDER_UNAVAILABLE'
        WHEN ${sessionArchiveBlocked} OR s.active_choice_json IS NOT NULL THEN 'SESSION_BUSY'
        WHEN EXISTS (SELECT 1 FROM execution_checklist_plans p WHERE p.worker_session_id=t.logical_session_id
          AND COALESCE(json_extract(p.body_json,'$.closed'),0)=0
          AND COALESCE(json_extract(p.body_json,'$.lifecycle'),'active')!='completed'
          AND EXISTS (SELECT 1 FROM json_each(p.body_json,'$.steps') WHERE json_extract(value,'$.status') IS NOT 'completed'))
          THEN 'CHECKLIST_PENDING'
        WHEN EXISTS (SELECT 1 FROM session_automations WHERE logical_session_id=t.logical_session_id
          AND (status IN ('active','paused','failed') OR pending_scheduled_for IS NOT NULL)) THEN 'AUTOMATION_PENDING'
        WHEN EXISTS (SELECT 1 FROM session_mailbox_messages m
          LEFT JOIN session_collaboration_deliveries d ON d.delivery_id=m.channel_delivery_id
          LEFT JOIN agent_operations op ON op.operation_id=m.operation_id WHERE m.recipient_session_id=t.logical_session_id
          AND m.disposition='pending' AND (m.intent IN ('action_required','response_required','notification') OR m.manual_requested=1)
          AND COALESCE(d.status,'pending') IN ('pending','queued') AND (op.status IS NULL OR op.status='queued'))
          THEN 'WAITING_INPUT'
        WHEN EXISTS (SELECT 1 FROM logical_sessions c WHERE c.parent_logical_session_id=t.logical_session_id AND c.session_kind='worker'
                  AND c.deletion_status IS NOT 'deleted' AND c.deleted_at IS NULL)
          OR EXISTS (SELECT 1 FROM coordination_shadow_sessions sh JOIN logical_sessions other
                  ON other.logical_session_id=sh.shadow_session_id AND other.deleted_at IS NULL WHERE sh.main_session_id=t.logical_session_id)
          OR EXISTS (SELECT 1 FROM coordination_requests rq JOIN logical_sessions other
                  ON other.logical_session_id=rq.shadow_session_id AND other.deleted_at IS NULL WHERE rq.main_session_id=t.logical_session_id)
          OR EXISTS (SELECT 1 FROM child_session_delivery_operations d WHERE d.child_worker_session_id=t.logical_session_id
                     AND d.state IN ('queued','running','waiting','blocked')) THEN 'RELATED_SESSIONS'
        WHEN EXISTS (SELECT 1 FROM artifacts WHERE bound_session_id=s.id)
          OR EXISTS (SELECT 1 FROM artifact_session_publish_operations WHERE logical_session_id IN (t.logical_session_id,s.id))
          THEN 'ARTIFACT_ATTACHED'
        WHEN EXISTS (SELECT 1 FROM session_erasure_jobs WHERE worker_session_id=t.logical_session_id)
          OR ${claimed
            ? "NOT EXISTS (SELECT 1 FROM session_deletion_operations WHERE worker_session_id=t.logical_session_id AND state='running' AND operation_id=?)"
            : "EXISTS (SELECT 1 FROM session_deletion_operations WHERE worker_session_id=t.logical_session_id AND state IN ('queued','running'))"}
          THEN 'RESOURCE_BUSY'
      END AS reason
    FROM logical_sessions t JOIN sessions s ON s.id=t.legacy_session_id AND s.project_id=t.project_id
    LEFT JOIN session_delivery_worktrees w ON w.worker_session_id=t.logical_session_id
    LEFT JOIN git_worktrees g ON g.worktree_id=COALESCE(w.worktree_id,t.active_workspace_id)
    LEFT JOIN session_turns r ON r.rowid=(SELECT rowid FROM session_turns WHERE session_id=s.id
      ORDER BY COALESCE(ended_at,started_at,updated_at) DESC,rowid DESC LIMIT 1)
    WHERE ${primaryWorker} AND t.project_id=? AND s.session_kind='worker' AND s.deleted_at IS NULL AND t.deleted_at IS NULL
      AND t.deletion_status IS NOT 'deleted' AND t.archived=0 AND s.archived=0
      ${targets ? "AND t.logical_session_id IN (SELECT value FROM json_each(?))" : "AND t.logical_session_id>?"}
    ORDER BY t.logical_session_id ${targets ? "" : "LIMIT 101"}`, targets ? [...(claimed ? [claimed] : []),projectId, JSON.stringify(targets.map(t => t.workerSessionId))] : [projectId,cursor]);
  return rows.map(row => {
    const { workerSessionId, logicalSessionId, sessionId, title, workspace, deliveryTree, lastState } = row;
    const reason = row.reason ?? (workspace && deliveryTree && workspace !== deliveryTree ? "WORKSPACE_CHANGED"
      : lastState && lastState !== "completed" ? "TASK_NOT_FINISHED"
      : lastState === "completed" || row.lifecycle === "done"
        ? null : "TASK_NOT_FINISHED");
    return { workerSessionId, logicalSessionId, sessionId, title, providers:JSON.parse(row.providers), pinned:row.pinned, reason, workspace: deliveryTree ?? workspace,
      stamp: createHash("sha256").update(JSON.stringify(row)).digest("hex") };
  });
}

function batch(store, actorId, requestId) {
  return store.selectAll(`SELECT i.project_id AS projectId, i.worker_session_id AS workerSessionId,
    i.logical_id AS logicalSessionId, i.stamp, i.reason, i.operation_id AS operationId,
    o.state AS operationState, o.error_code AS errorCode, o.stage
    FROM session_cleanup_items i LEFT JOIN session_deletion_operations o ON o.operation_id=i.operation_id AND o.worker_session_id=i.worker_session_id
    WHERE i.actor_id=? AND i.request_id=? ORDER BY i.worker_session_id`, [actorId,requestId]);
}

export const sessionCleanupHandlers = {
  readSessionCleanupCandidates: candidates,
  readSessionCleanupBatch: batch,
  listPendingSessionCleanups(store) {
    return store.selectAll(`SELECT DISTINCT actor_id AS actorId,request_id AS requestId
      FROM session_cleanup_items WHERE operation_id IS NULL AND reason IS NULL`);
  },
  enqueueSessionCleanup(store, actor, requestId, projectId, targets) {
    if (!isTaskDeletionUser(actor)) reject("TASK_DELETE_FORBIDDEN");
    if (targets.some(item=>item.logicalSessionId!==item.workerSessionId)) reject("CLEANUP_INVALID_SCOPE");
    const prior = batch(store,actor.id,requestId);
    if (prior.length) {
      const requested = new Map(targets.map(t => [t.workerSessionId,t]));
      if (prior.length !== targets.length || prior.some(item => item.projectId !== projectId
          || requested.get(item.workerSessionId)?.stamp !== item.stamp
          || requested.get(item.workerSessionId)?.logicalSessionId !== item.logicalSessionId)) reject("CLEANUP_REQUEST_CONFLICT");
      return prior;
    }
    store.db.run(`INSERT INTO session_cleanup_items(actor_id,request_id,project_id,worker_session_id,logical_id,stamp)
      SELECT ?,?,?,json_extract(value,'$.workerSessionId'),json_extract(value,'$.logicalSessionId'),json_extract(value,'$.stamp')
      FROM json_each(?)`,[actor.id,requestId,projectId,JSON.stringify(targets)]);
    return batch(store,actor.id,requestId);
  },
  retainSessionCleanupItem(store, actorId, requestId, workerSessionId, reason) {
    store.db.run(`UPDATE session_cleanup_items SET reason=?, completed_at=? WHERE actor_id=? AND request_id=? AND worker_session_id=?
      AND reason IS NULL AND operation_id IS NULL`,[reason,new Date().toISOString(),actorId,requestId,workerSessionId]);
  },
  claimSessionCleanupItem(store, actor, requestId, item, target) {
    if (!isTaskDeletionUser(actor)) reject("TASK_DELETE_FORBIDDEN");
    const row = store.selectOne(`SELECT stamp,project_id AS projectId,logical_id AS logicalSessionId FROM session_cleanup_items
      WHERE actor_id=? AND request_id=? AND worker_session_id=? AND reason IS NULL AND operation_id IS NULL`,
      [actor.id,requestId,item.workerSessionId]);
    if (!row) reject("CLEANUP_ALREADY_CLAIMED");
    const [current] = candidates(store,row.projectId,[item]);
    if (!current || current.reason || current.stamp !== row.stamp || current.logicalSessionId !== row.logicalSessionId
        || current.sessionId !== item.sessionId || current.workerSessionId !== target.workerSessionId
        || (current.workspace ?? null) !== target.worktreeId || target.sessionIds.length !== 1
        || target.sessionIds[0] !== current.sessionId || target.artifactIds.length) reject("CLEANUP_SCOPE_CHANGED");
    const key = "quick:" + actor.id + ":" + requestId;
    const op = store.beginWorkerSessionDeletionOperation(item.workerSessionId, {
      actor, target, mode:"safe", quickCleanup:true, deleteWorktree:!!target.worktreeId,
      expected:{projectId:row.projectId,stamp:current.stamp,logicalSessionId:current.logicalSessionId},
      artifactDisposition:"retain", deleteAssociatedWorkerSessions:false, acknowledgeDataLoss:false
    },key,{selectedSession:{id:current.sessionId, logicalSessionId:current.logicalSessionId, projectId:row.projectId}});
    if (op.idempotencyKey !== key || !op.input.quickCleanup) reject("CLEANUP_SCOPE_CHANGED");
    store.db.run(`UPDATE session_cleanup_items SET operation_id=? WHERE actor_id=? AND request_id=? AND worker_session_id=?`,
      [op.operationId,actor.id,requestId,item.workerSessionId]);
    return op;
  }
};
