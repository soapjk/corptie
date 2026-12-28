import { automationEvidence, automationKey } from "./projectSessionAutomation.mjs";
import { TaskSummaryRepository } from "./taskSummaryRepository.mjs";
import { visibleItem } from "./memoryMessageSources.mjs";
import { primaryWorker } from "./projectWorkspaceDataOwnership.mjs";
import { readSharedDeletionWorktree } from "./projectWorkspaceDataQueries.mjs";
import { createHash } from "node:crypto";
import { sessionArchiveBlocked } from "./sessionArchiveGuard.mjs";
import { isTaskDeletionUser } from "../domain/taskDeletionUser.mjs";
import { ChildTaskDeliveryRepository } from "./repositories/childTaskDeliveryRepository.mjs";
import { canRetryReclamation, reworkVersion } from "./childRework.mjs";

function reject(code) {
  throw Object.assign(new Error(code), { code, statusCode: 409 });
}

// These checks apply both to the selected projection and its private delegates.
// Single deletion retires the Session's plans, schedules and inbox with it.
// Only active work needs to finish before that cleanup.
function activityChecks(single, {delegate = false} = {}) {
  return `
    WHEN t.deletion_status IS NOT NULL OR t.creation_state IS NOT 'ready' OR t.transition_state IS NOT NULL
      OR t.processing_source IS NOT NULL OR t.execution_status IN ('running','blocked','queued') THEN 'RESOURCE_BUSY'
    WHEN EXISTS (SELECT 1 FROM execution_spaces e WHERE e.worker_session_id=t.logical_session_id
      AND e.strategy='managedSandbox' AND e.status!='released') THEN 'MANAGED_SANDBOX'
    WHEN NOT EXISTS (SELECT 1 FROM provider_thread_bindings b WHERE b.provider_thread_id=t.active_thread_id
      AND b.logical_session_id=t.logical_session_id AND b.state='active') THEN 'PROVIDER_UNAVAILABLE'
    WHEN ${sessionArchiveBlocked} OR s.active_choice_json IS NOT NULL THEN 'SESSION_BUSY'
    ${single ? `WHEN EXISTS (SELECT 1 FROM artifacts a JOIN artifact_content_operations o USING(artifact_id)
      WHERE a.bound_session_id=s.id AND o.status IN ('prepared','file_committed')) THEN 'RESOURCE_BUSY'
    WHEN EXISTS (SELECT 1 FROM session_automations a WHERE a.logical_session_id=t.logical_session_id
      AND (a.lease_expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now') OR EXISTS (
        SELECT 1 FROM scheduled_session_runs r WHERE r.automation_id=a.automation_id
          AND r.status IN ('claimed','running')))) THEN 'SESSION_BUSY'` : `
    WHEN EXISTS (SELECT 1 FROM session_automations WHERE logical_session_id=t.logical_session_id
      AND (status IN ('active','paused','failed') OR pending_scheduled_for IS NOT NULL)) THEN 'AUTOMATION_PENDING'
    WHEN EXISTS (SELECT 1 FROM session_mailbox_messages m
      LEFT JOIN session_collaboration_deliveries d ON d.delivery_id=m.channel_delivery_id
      LEFT JOIN agent_operations op ON op.operation_id=m.operation_id WHERE m.recipient_session_id=t.logical_session_id
      AND m.disposition='pending' AND (m.intent IN ('action_required','response_required','notification') OR m.manual_requested=1)
      AND COALESCE(d.status,'pending') IN ('pending','queued') AND (op.status IS NULL OR op.status='queued'))
      THEN 'WAITING_INPUT'`}
    WHEN EXISTS (SELECT 1 FROM logical_sessions c WHERE c.parent_logical_session_id=t.logical_session_id AND c.session_kind='worker'
      AND c.deletion_status IS NOT 'deleted' AND c.deleted_at IS NULL
      ${single ? `AND NOT EXISTS (SELECT 1 FROM coordination_shadow_sessions WHERE shadow_session_id=c.logical_session_id AND main_session_id=t.logical_session_id)
        AND NOT EXISTS (SELECT 1 FROM coordination_requests WHERE shadow_session_id=c.logical_session_id AND main_session_id=t.logical_session_id)` : ""})
      OR EXISTS (SELECT 1 FROM child_session_delivery_operations d WHERE d.child_worker_session_id=t.logical_session_id
        ${single && !delegate ? "AND d.operation_id IS NOT reclaim.operation_id" : ""}
        AND d.state IN ('queued','running','waiting','blocked')) THEN 'RELATED_SESSIONS'
    WHEN EXISTS (SELECT 1 FROM session_erasure_jobs WHERE worker_session_id=t.logical_session_id)
      OR EXISTS (SELECT 1 FROM session_deletion_operations WHERE worker_session_id=t.logical_session_id AND state IN ('queued','running'))
      THEN 'RESOURCE_BUSY'`;
}

const batchChecks = `
    WHEN EXISTS (SELECT 1 FROM execution_checklist_plans p WHERE p.worker_session_id=t.logical_session_id
      AND COALESCE(json_extract(p.body_json,'$.closed'),0)=0
      AND COALESCE(json_extract(p.body_json,'$.lifecycle'),'active')!='completed'
      AND EXISTS (SELECT 1 FROM json_each(p.body_json,'$.steps') WHERE json_extract(value,'$.status') IS NOT 'completed'))
      THEN 'CHECKLIST_PENDING'
    WHEN EXISTS (SELECT 1 FROM coordination_shadow_sessions sh JOIN logical_sessions other
          ON other.logical_session_id=sh.shadow_session_id AND other.deleted_at IS NULL WHERE sh.main_session_id=t.logical_session_id)
      OR EXISTS (SELECT 1 FROM coordination_requests rq JOIN logical_sessions other
          ON other.logical_session_id=rq.shadow_session_id AND other.deleted_at IS NULL WHERE rq.main_session_id=t.logical_session_id)
      THEN 'RELATED_SESSIONS'
    WHEN EXISTS (SELECT 1 FROM artifacts WHERE bound_session_id=s.id)
      OR EXISTS (SELECT 1 FROM artifact_session_publish_operations WHERE logical_session_id IN (t.logical_session_id,s.id))
      THEN 'ARTIFACT_ATTACHED'`;

const projectionFields = `t.logical_session_id AS logicalSessionId, s.id AS sessionId,
  t.active_workspace_id AS workspace, w.worktree_id AS deliveryTree, t.active_thread_id AS thread, t.routing_version AS route,
  (SELECT id FROM session_items WHERE session_id=s.id AND type='userMessage'
    ORDER BY created_at DESC,id DESC LIMIT 1) AS latestUserMessage,
  (SELECT json_group_array(provider_id) FROM provider_thread_bindings
    WHERE logical_session_id=t.logical_session_id AND provider_session_id IS NOT NULL) AS providers`;

// The exception is for the selected child's exact, unfinished host receipt.
// Never adopt an independent delivery, a partial deletion or a delegate's work.
function resumableCleanup(store, projectId, row, sessions, workspace) {
  const op = new ChildTaskDeliveryRepository(store).getOperation(row.reclamationId, {requireRelationship:true});
  if (!op || op.workerSessionId !== row.logicalSessionId || op.projectId !== projectId
      || op.phase !== "cleanup" || !canRetryReclamation(store,op)) return null;
  const {progress, snapshot} = op;
  if (snapshot.version !== 3 || progress.purpose !== "deliver_and_reclaim"
      || progress.codeDelivered !== true || progress.artifactsDelivered !== true || progress.deletionOperationId
      || progress.previousDeletionOperationId || progress.preserveStartup
      || (snapshot.git?.worktreeId ?? null) !== workspace
      || snapshot.git && progress.deliveredGit?.headOid !== snapshot.git.headOid
      || snapshot.sessionIds?.length !== sessions.length || sessions.some(s=>!snapshot.sessionIds.includes(s.sessionId))) return null;
  const parent = store.getWorkerSession(op.parentWorkerSessionId);
  if (!parent || parent.archived || parent.deletion_status) return null;
  return {operationId:op.operationId, version:reworkVersion(op), parentId:parent.id, head:snapshot.git?.headOid ?? null};
}

function singleScope(store, projectId, row) {
  const id = row.logicalSessionId;
  const shadows = store.selectAll(`SELECT ${projectionFields},
      CASE WHEN links.parent_worker_session_id<>? OR t.project_id IS NOT ? OR s.id IS NULL THEN 'RELATED_SESSIONS'
        ${activityChecks(true,{delegate:true})} END AS reason
    FROM (SELECT shadow_session_id,parent_worker_session_id FROM coordination_shadow_sessions WHERE main_session_id=?
      UNION SELECT shadow_session_id,parent_worker_session_id FROM coordination_requests WHERE main_session_id=?) links
    JOIN logical_sessions t ON t.logical_session_id=links.shadow_session_id AND t.deleted_at IS NULL
    LEFT JOIN sessions s ON s.id=t.legacy_session_id AND s.project_id=t.project_id AND s.deleted_at IS NULL
    LEFT JOIN session_delivery_worktrees w ON w.worker_session_id=t.logical_session_id ORDER BY t.logical_session_id`,
    [id,projectId,id,id]);
  const workspace = row.deliveryTree ?? row.workspace;
  const sessions = [row,...shadows];
  const shared = !!workspace && readSharedDeletionWorktree(store,workspace,id,sessions.map(s=>s.sessionId));
  let reason = row.reason ?? shadows.find(s=>s.reason)?.reason
    ?? (shadows.some(s=>s.deliveryTree || s.workspace && s.workspace!==workspace) ? "RELATED_SESSIONS"
      : row.treeUnavailable && !shared ? "WORKTREE_UNAVAILABLE" : null);
  let resume = null;
  if (!reason && row.reclamationId) {
    if (!shared) resume = resumableCleanup(store,projectId,row,sessions,workspace);
    if (!resume) reason = "RELATED_SESSIONS";
  }
  // Bind the decision to retain a shared checkout, the exact set of delegates
  // and any new user input. A batch reduced to one row never gets this scope.
  const stamp = createHash("sha256").update(JSON.stringify(["single",projectId,shared,...(resume ? [resume] : []),...sessions.map(s=>
    [s.logicalSessionId,s.sessionId,s.thread,s.route,s.workspace,s.deliveryTree,s.latestUserMessage])])).digest("hex");
  return {shared, reason, stamp, resume, shadows:shadows.map(s=>({sessionId:s.sessionId,providers:JSON.parse(s.providers)}))};
}

// Reused in the writer transaction that freezes the exact inspected selection.
function candidates(store, projectId, targets, cursor = "", intent = "batch") {
  const single = intent === "single";
  if (single && targets?.length !== 1) reject("CLEANUP_INVALID_SCOPE");
  const rows = store.selectAll(`SELECT ${projectionFields}, t.title, (s.pinned OR t.pinned) AS pinned,
      ${intent === "completed" ? "CASE WHEN json_valid(t.user_summary_json) THEN t.user_summary_json END AS summary, t.parent_logical_session_id AS parent," : ""}
      t.lifecycle_state AS lifecycle, ${single ? "NULL" : "r.execution_status"} AS lastState,
      COALESCE(w.worktree_id,t.active_workspace_id) IS NOT NULL
        AND (g.dedicated IS NOT 1 OR g.is_main OR g.availability!='available' OR g.detached OR g.locked OR g.prunable
          OR w.repository_id IS NOT NULL AND w.repository_id!=g.repository_id) AS treeUnavailable,
      ${single ? "reclaim.operation_id AS reclamationId," : ""}
      CASE ${activityChecks(single)}
        ${single ? `WHEN EXISTS (SELECT 1 FROM coordination_requests WHERE main_session_id=t.logical_session_id
                      AND status NOT IN ('completed','cancelled','failed')) THEN 'SESSION_BUSY'` : batchChecks}
      END AS reason
    FROM logical_sessions t JOIN sessions s ON s.id=t.legacy_session_id AND s.project_id=t.project_id
    LEFT JOIN session_delivery_worktrees w ON w.worker_session_id=t.logical_session_id
    LEFT JOIN git_worktrees g ON g.worktree_id=COALESCE(w.worktree_id,t.active_workspace_id)
    ${single ? `LEFT JOIN child_reclamation_receipts reclaim ON reclaim.worker_session_id=t.logical_session_id
      AND reclaim.parent_worker_session_id=t.parent_logical_session_id AND reclaim.phase='delivery' AND reclaim.completed_at IS NULL`
      : `LEFT JOIN session_turns r ON r.rowid=(SELECT rowid FROM session_turns WHERE session_id=s.id
      ORDER BY COALESCE(ended_at,started_at,updated_at) DESC,rowid DESC LIMIT 1)`}
    WHERE ${primaryWorker} AND t.project_id=? AND s.session_kind='worker' AND s.deleted_at IS NULL AND t.deleted_at IS NULL
      AND t.deletion_status IS NOT 'deleted' ${single ? "" : "AND t.archived=0 AND s.archived=0"}
      ${targets ? "AND t.logical_session_id IN (SELECT value FROM json_each(?))" : "AND t.logical_session_id>?"}
    ORDER BY t.logical_session_id ${targets ? "" : "LIMIT 101"}`, targets ? [projectId, JSON.stringify(targets.map(t => t.workerSessionId))] : [projectId,cursor]);
  const merges = intent === "completed" && completedMerges(store,projectId,
    rows.filter(row=>!row.reason && !row.treeUnavailable && !row.pinned && !row.parent && row.workspace).map(row=>row.workspace));
  return rows.map(row => {
    const { logicalSessionId, sessionId, title, workspace, deliveryTree, lastState } = row;
    const item = { workerSessionId:logicalSessionId, logicalSessionId, sessionId, title, providers:JSON.parse(row.providers),
      pinned:row.pinned, workspace:deliveryTree ?? workspace, intent };
    if (workspace && deliveryTree && workspace !== deliveryTree) row.reason ??= "WORKSPACE_CHANGED";
    if (single) return {...item, ...singleScope(store,projectId,row)};
    const finished = lastState ? lastState === "completed" : row.lifecycle === "done";
    const batchItem = { ...item, reason:row.reason ?? (row.treeUnavailable ? "WORKTREE_UNAVAILABLE" : finished ? null : "TASK_NOT_FINISHED"),
      stamp:createHash("sha256").update(JSON.stringify([sessionId,item.workspace,row.latestUserMessage])).digest("hex") };
    if (intent !== "completed" || batchItem.reason) return batchItem;
    if (item.pinned || row.parent || !item.workspace) return {...item,
      reason:item.pinned ? "SESSION_PINNED" : row.parent ? "RELATED_SESSIONS" : "WORKTREE_UNAVAILABLE"};
    const summary = JSON.parse(row.summary ?? "null");
    if (summary?.state !== "ready" || summary.content?.disposition !== "complete")
      return {...item, reason:"CLEANUP_NOT_COMPLETE"};
    if (summary.cleanup && summary.cleanup.recommendCleanup !== true)
      return {...item, reason:"CLEANUP_RETAIN", reviewReason:summary.cleanup.reason};
    const merge=merges.get(item.workspace);
    if (!merge?.head || !merge.branch) return {...item, reason:"CLEANUP_MERGE_REQUIRED"};
    if (!summary.cleanup) return {...item, reason:"CLEANUP_PENDING_REVIEW"};
    return completedCandidate(store,projectId,batchItem,summary,merge);
  });
}

function batch(store, actorId, requestId) {
  return store.selectAll(`SELECT i.intent, i.project_id AS projectId, i.worker_session_id AS workerSessionId,
    i.logical_id AS logicalSessionId, i.stamp, i.reason, i.operation_id AS operationId,
    CASE WHEN r.completed_at IS NOT NULL THEN 'succeeded' WHEN r.operation_id IS NOT NULL THEN 'running'
      ELSE o.state END AS operationState,
    CASE WHEN r.error_message IS NOT NULL THEN 'CHILD_RECLAMATION_PURGE_FAILED' ELSE o.error_code END AS errorCode, o.stage,
    CASE WHEN i.intent='single' AND o.state='succeeded'
      THEN json_extract(o.result_json,'$.cleanup.retainedForProcess') END AS retainedForProcess
    FROM session_cleanup_items i LEFT JOIN session_deletion_operations o ON o.operation_id=i.operation_id AND o.worker_session_id=i.worker_session_id
    LEFT JOIN child_reclamation_receipts r ON i.intent='single' AND r.worker_session_id=i.worker_session_id AND r.operation_id=i.operation_id
    WHERE i.actor_id=? AND i.request_id=? ORDER BY i.worker_session_id`, [actorId,requestId]);
}

// A clean checkout can simply be a newly allocated branch. Require a successful
// merge of this source into this project's actual maintenance worktree as well.
// Read the integration history once per page, including when many completed
// tasks do not have a merge yet. Only the latest receipt per tree is relevant.
function completedMerges(store,projectId,workspaces) {
  const latest=new Map();
  if (!workspaces.length) return latest;
  const rows=store.selectAll(`SELECT j.id, b.revision, b.repository_id AS repositoryId, b.maintenance_ref,
      json_extract(i.value,'$.worktreeId') AS workspace,
      json_extract(i.value,'$.branchName') AS branch,
      COALESCE(json_extract(i.value,'$.resolutionHead'), json_extract(i.value,'$.commitHead'),
        json_extract(i.value,'$.sourceHeadBefore')) AS head
    FROM project_git_bindings b JOIN worktree_integration_jobs j ON j.repository_id=b.repository_id
    JOIN json_each(j.details_json,'$.plan.items') i
    WHERE b.project_id=? AND b.state='ready' AND j.status='completed'
      AND COALESCE(json_extract(j.details_json,'$.plan.operationType'),'merge') IN ('merge','integrate')
      AND COALESCE(json_extract(j.details_json,'$.plan.targetWorktreeId'),json_extract(j.details_json,'$.plan.mainWorktreeId'))=b.worktree_id
      AND COALESCE(json_extract(j.details_json,'$.plan.targetBranchName'),
        (SELECT json_extract(x.value,'$.branchName') FROM json_each(j.details_json,'$.plan.items') x
          WHERE json_extract(x.value,'$.worktreeId')=b.worktree_id))=substr(b.maintenance_ref,12)
      AND json_extract(i.value,'$.worktreeId') IN (SELECT value FROM json_each(?))
      AND json_extract(i.value,'$.mergeStatus') IN ('completed','recovered')
    ORDER BY j.updated_at DESC,j.id DESC ${workspaces.length===1 ? "LIMIT 1" : ""}`,[projectId,JSON.stringify(workspaces)]);
  for (const row of rows) if (!latest.has(row.workspace)) latest.set(row.workspace,row);
  return latest;
}

function completedCandidate(store, projectId, item, summary, merge) {
  const evidence=automationEvidence(store,item.workerSessionId,"complete",summary);
  if (!evidence || evidence.projectId!==projectId || item.workspace!==evidence.workspace)
    return {...item,reason:"CLEANUP_SCOPE_CHANGED"};
  const proof=automationKey([evidence.stamp,merge,item.stamp,summary.content.generation]);
  return {...item,projectId,head:merge.head,branch:merge.branch,repositoryId:merge.repositoryId,
    revision:evidence.revision,automatic:evidence.autoCleanupSessions===1,stamp:proof,
    reviewReason:summary.cleanup?.reason};
}

export const sessionCleanupHandlers = {
  readCleanupReviewInputs(store, projectId, ids) {
    const result=[];
    const items=candidates(store,projectId,ids.map(workerSessionId=>({workerSessionId})))
      .filter(item=>!item.reason && !item.pinned && item.workspace);
    const merges=completedMerges(store,projectId,items.map(item=>item.workspace));
    for (const item of items) {
      const merge=merges.get(item.workspace);
      if (!merge?.head || !merge.branch) continue;
      const summary=JSON.parse(store.getWorkerSession(item.workerSessionId)?.user_summary_json ?? "null");
      if (summary?.state!=="ready" || summary.cleanup || summary.content?.disposition!=="complete"
          || completedCandidate(store,projectId,item,summary,merge).reason) continue;
      const {basis,generation,focus,progress,messageSummary,reason}=summary.content;
      const user=`SELECT substr(i.text,1,1000) AS text FROM session_items i
        WHERE i.session_id=? AND i.type='userMessage' AND ${visibleItem}`;
      const first=store.selectOne(user+" ORDER BY i.created_at,i.id LIMIT 1",[item.sessionId]);
      const last=store.selectOne(user+" ORDER BY i.created_at DESC,i.id DESC LIMIT 1",[item.sessionId]);
      if (!first?.text?.trim() || !last?.text?.trim() || !messageSummary?.trim()) continue;
      result.push({workerSessionId:item.workerSessionId,basisHash:basis.hash,generation,
        context:{title:item.title,firstRequest:first.text,latestRequest:first.text===last.text ? undefined : last.text,
          focus,progress,messageSummary,reason}});
    }
    return result;
  },
  saveCleanupReviews(store, projectId, entries) {
    const repository=new TaskSummaryRepository(store);
    for (const {workerSessionId,basisHash,generation,recommendCleanup,reason} of entries) {
      // Only annotate the current projection. Never rewrite summary history or
      // mark a replacement generation with a previous model's decision.
      if (repository.basis(workerSessionId)?.hash!==basisHash) continue;
      store.db.run(`UPDATE logical_sessions SET user_summary_json=json_set(user_summary_json,'$.cleanup',json(?)),
          ownership_revision=ownership_revision+1
        WHERE project_id=? AND logical_session_id=? AND json_extract(user_summary_json,'$.state')='ready'
          AND json_extract(user_summary_json,'$.content.basis.hash')=?
          AND json_extract(user_summary_json,'$.content.generation') IS ?
          AND json_type(user_summary_json,'$.cleanup') IS NULL`,
        [JSON.stringify({recommendCleanup,reason}),projectId,workerSessionId,basisHash,generation ?? null]);
    }
  },
  readSessionCleanupCandidates: candidates,
  readSessionCleanupBatch: batch,
  listPendingSessionCleanups(store) {
    return store.selectAll(`SELECT DISTINCT actor_id AS actorId,request_id AS requestId
      FROM session_cleanup_items WHERE operation_id IS NULL AND reason IS NULL`);
  },
  enqueueSessionCleanup(store, actor, requestId, projectId, targets, intent = "batch") {
    if (!["single","batch","completed"].includes(intent) || (intent === "single" && targets.length !== 1)) reject("CLEANUP_INVALID_SCOPE");
    if (!isTaskDeletionUser(actor)) reject("TASK_DELETE_FORBIDDEN");
    if (targets.some(item=>item.logicalSessionId!==item.workerSessionId)) reject("CLEANUP_INVALID_SCOPE");
    const prior = batch(store,actor.id,requestId);
    if (prior.length) {
      const requested = new Map(targets.map(t => [t.workerSessionId,t]));
      if (prior.length !== targets.length || prior.some(item => item.intent !== intent || item.projectId !== projectId
          || requested.get(item.workerSessionId)?.stamp !== item.stamp
          || requested.get(item.workerSessionId)?.logicalSessionId !== item.logicalSessionId)) reject("CLEANUP_REQUEST_CONFLICT");
      return prior;
    }
    store.db.run(`INSERT INTO session_cleanup_items(actor_id,request_id,project_id,intent,worker_session_id,logical_id,stamp)
      SELECT ?,?,?,?,json_extract(value,'$.workerSessionId'),json_extract(value,'$.logicalSessionId'),json_extract(value,'$.stamp')
      FROM json_each(?)`,[actor.id,requestId,projectId,intent,JSON.stringify(targets)]);
    return batch(store,actor.id,requestId);
  },
  retainSessionCleanupItem(store, actorId, requestId, workerSessionId, reason) {
    store.db.run(`UPDATE session_cleanup_items SET reason=?, completed_at=? WHERE actor_id=? AND request_id=? AND worker_session_id=?
      AND reason IS NULL AND operation_id IS NULL`,[reason,new Date().toISOString(),actorId,requestId,workerSessionId]);
  },
  claimSessionCleanupItem(store, actor, requestId, item, target, childDelivery) {
    let current;
    if (actor?.type==="project_cleanup") {
      [current]=candidates(store,actor.projectId,[item],"","completed");
      if (!current?.automatic || current.reason || actor.id!=="project-cleanup:"+current.projectId
          || actor.workerSessionId!==current.workerSessionId || actor.proof!==current.stamp) reject("CLEANUP_SCOPE_CHANGED");
      store.db.run(`INSERT INTO session_cleanup_items(actor_id,request_id,project_id,intent,worker_session_id,logical_id,stamp)
        VALUES(?,?,?,'completed',?,?,?)`,[actor.id,requestId,current.projectId,current.workerSessionId,current.logicalSessionId,current.stamp]);
    } else if (!isTaskDeletionUser(actor)) reject("TASK_DELETE_FORBIDDEN");
    const row = store.selectOne(`SELECT stamp,intent,project_id AS projectId,logical_id AS logicalSessionId FROM session_cleanup_items
      WHERE actor_id=? AND request_id=? AND worker_session_id=? AND reason IS NULL AND operation_id IS NULL`,
      [actor.id,requestId,item.workerSessionId]);
    if (!row) reject("CLEANUP_ALREADY_CLAIMED");
    current ??= candidates(store,row.projectId,[item],"",row.intent)[0];
    const sessionIds = current && [current.sessionId,...(current.shadows ?? []).map(s=>s.sessionId)].sort();
    if (!current || current.reason || current.stamp !== row.stamp || current.logicalSessionId !== row.logicalSessionId
        || row.intent==="completed" && (current.head!==target.headOid || current.branch!==target.branchName
          || current.projectId!==target.projectId || current.repositoryId!==target.repositoryId || target.parentWorkerSessionId)
        || current.sessionId !== item.sessionId || current.workerSessionId !== target.workerSessionId
        || (current.shared ? null : current.workspace) !== target.worktreeId
        || target.sessionIds.length !== sessionIds.length || sessionIds.some((id,i)=>id!==target.sessionIds[i])
        || target.childIds?.length || target.jobIds?.length || target.artifactIds.length) reject("CLEANUP_SCOPE_CHANGED");
    const attach = operationId => store.db.run(`UPDATE session_cleanup_items SET operation_id=?
      WHERE actor_id=? AND request_id=? AND worker_session_id=?`,[operationId,actor.id,requestId,item.workerSessionId]);
    if (current.resume) {
      const {operationId,parentId,head} = current.resume;
      if (target.parentWorkerSessionId !== parentId || target.headOid !== head || target.projectId !== row.projectId)
        reject("CLEANUP_SCOPE_CHANGED");
      // Bind the UI request and wake the original job in the same writer commit.
      // A new deletion here would supersede the delivery that owns the receipt.
      attach(operationId);
      childDelivery.retry(operationId);
      return {resumedDeliveryId:operationId};
    }
    const key = "quick:" + actor.id + ":" + requestId;
    const op = store.beginWorkerSessionDeletionOperation(item.workerSessionId, {
      actor, target, mode:"safe", quickCleanup:true, cleanupIntent:row.intent, deleteWorktree:!!target.worktreeId,
      expected:{projectId:row.projectId,logicalSessionId:current.logicalSessionId,sessionId:current.sessionId},
      artifactDisposition:"retain", acknowledgeDataLoss:false
    },key,{selectedSession:{id:current.sessionId, logicalSessionId:current.logicalSessionId, projectId:row.projectId}});
    if (op.idempotencyKey !== key || !op.input.quickCleanup) reject("CLEANUP_SCOPE_CHANGED");
    attach(op.operationId);
    return op;
  }
};
