import { automationAction, automationEvidence, automationKey, cleanupReviewVersion } from "./projectSessionAutomation.mjs";
import { TaskSummaryRepository } from "./taskSummaryRepository.mjs";
import { visibleItem } from "./memoryMessageSources.mjs";
import { primaryWorker } from "./projectWorkspaceDataOwnership.mjs";
import { readSharedDeletionWorktree } from "./projectWorkspaceDataQueries.mjs";
import { createHash } from "node:crypto";
import { sessionQueuePending, sessionRuntimeBusy } from "./sessionArchiveGuard.mjs";
import { projectGitHandlers } from "./projectGitDomain.mjs";
import { sameGitBinding } from "../runtime/projectGitTarget.mjs";
import { completedCleanupStamp, isTaskDeletionUser } from "../domain/taskDeletionUser.mjs";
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
    WHEN ${sessionQueuePending} THEN '${delegate ? "SESSION_BUSY" : "MESSAGE_QUEUE_PENDING"}'
    WHEN ${sessionRuntimeBusy} OR s.active_choice_json IS NOT NULL THEN 'SESSION_BUSY'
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

const projectionFields = (completed = false) => `t.logical_session_id AS logicalSessionId, s.id AS sessionId,
  t.active_workspace_id AS workspace, w.worktree_id AS deliveryTree, t.active_thread_id AS thread, t.routing_version AS route,
  ${completed ? "" : `(SELECT id FROM session_items WHERE session_id=s.id AND type='userMessage'
    ORDER BY created_at DESC,id DESC LIMIT 1) AS latestUserMessage,`}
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
  const shadows = store.selectAll(`SELECT ${projectionFields()},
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
  const stamp = createHash("sha256").update(JSON.stringify(["single",projectId,shared,...(row.archived ? ["archived"] : []),...(resume ? [resume] : []),...sessions.map(s=>
    [s.logicalSessionId,s.sessionId,s.thread,s.route,s.workspace,s.deliveryTree,s.latestUserMessage])])).digest("hex");
  return {shared, reason, stamp, resume, shadows:shadows.map(s=>({sessionId:s.sessionId,providers:JSON.parse(s.providers)}))};
}

// Reused in the writer transaction that freezes the exact inspected selection.
function candidates(store, projectId, targets, cursor = "", intent = "batch", purpose = "recommended") {
  const single = intent === "single";
  const completed = intent === "completed";
  if (single && targets?.length !== 1) reject("CLEANUP_INVALID_SCOPE");
  const rows = store.selectAll(`SELECT ${projectionFields(completed)}, t.title, (s.pinned OR t.pinned) AS pinned,
      ${completed ? `CASE WHEN json_valid(t.user_summary_json) THEN
          CASE WHEN ${automationAction}='cleanup' THEN t.user_summary_json END END AS summary,
        t.parent_logical_session_id AS parent, g.repository_id AS repositoryId,
        t.revision AS taskRevision, p.automation_revision AS automationRevision,` : ""}
      t.lifecycle_state AS lifecycle, ${single ? "NULL" : "r.execution_status"} AS lastState,
      COALESCE(w.worktree_id,t.active_workspace_id) IS NOT NULL
        AND (g.dedicated IS NOT 1 OR g.is_main OR g.availability!='available' OR g.detached OR g.locked OR g.prunable
          OR w.repository_id IS NOT NULL AND w.repository_id!=g.repository_id) AS treeUnavailable,
      ${single ? "reclaim.operation_id AS reclamationId, (t.archived AND s.archived) AS archived," : ""}
      CASE ${activityChecks(single)}
        ${single ? `WHEN EXISTS (SELECT 1 FROM coordination_requests WHERE main_session_id=t.logical_session_id
                      AND status NOT IN ('completed','cancelled','failed')) THEN 'SESSION_BUSY'` : batchChecks}
      END AS reason
    FROM logical_sessions t JOIN sessions s ON s.id=t.legacy_session_id AND s.project_id=t.project_id
    ${completed ? "JOIN projects p ON p.id=t.project_id AND p.status='active'" : ""}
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
  const binding = completed && projectGitHandlers.getProjectGitBinding(store,projectId);
  return rows.map(row => {
    const { logicalSessionId, sessionId, title, workspace, deliveryTree, lastState } = row;
    const item = { workerSessionId:logicalSessionId, logicalSessionId, sessionId, title, providers:JSON.parse(row.providers),
      pinned:row.pinned, workspace:deliveryTree ?? workspace, intent };
    if (workspace && deliveryTree && workspace !== deliveryTree) row.reason ??= "WORKSPACE_CHANGED";
    if (single) return {...item, archived:!!row.archived, ...singleScope(store,projectId,row)};
    const finished = lastState ? lastState === "completed" : row.lifecycle === "done";
    const reason = row.reason ?? (row.treeUnavailable ? "WORKTREE_UNAVAILABLE" : finished ? null : "TASK_NOT_FINISHED");
    if (!completed) return {...item,reason,stamp:automationKey([sessionId,item.workspace,row.latestUserMessage])};
    if (reason) return {...item,reason};
    if (item.pinned || row.parent || !item.workspace) return {...item,
      reason:item.pinned ? "SESSION_PINNED" : row.parent ? "RELATED_SESSIONS" : "WORKTREE_UNAVAILABLE"};
    const summary = JSON.parse(row.summary ?? "null");
    if (summary?.state !== "ready")
      return {...item, reason:"CLEANUP_NOT_COMPLETE"};
    const manual = purpose === "manual" || purpose === "progress";
    const review = summary.cleanup?.version === cleanupReviewVersion ? summary.cleanup : null;
    const recommendCleanup = review?.recommendCleanup === true;
    if (!manual && review && !recommendCleanup)
      return {...item, reason:"CLEANUP_RETAIN", reviewReason:review.reason};
    if (binding?.status!=="ready" || binding.repositoryId!==row.repositoryId || binding.worktreeId===item.workspace)
      return {...item,reason:"WORKTREE_UNAVAILABLE"};
    if (manual) {
      item.recommendCleanup = recommendCleanup;
      item.reviewReason = review?.reason;
      item.projectId = projectId;
      // A list read needs only the current projection, never another history
      // scan. A targeted inspection and the writer still bind full evidence.
      item.scope = JSON.stringify([row.taskRevision,row.automationRevision,item.workspace,binding.revision,
        summary.content.basis?.hash,summary.content.generation]);
      if (!targets || purpose === "progress") return {...item,needsReview:!review,reason:null};
    }
    if (!targets && !review) return {...item,reason:"CLEANUP_PENDING_REVIEW"};
    const evidence=automationEvidence(store,logicalSessionId,"complete",summary);
    if (!evidence || evidence.projectId!==projectId || item.workspace!==evidence.workspace)
      return {...item,reason:"CLEANUP_SCOPE_CHANGED"};
    if (!manual && !review) return {...item,reason:"CLEANUP_PENDING_REVIEW",
      ...(purpose === "review" && {reviewContent:summary.content,reviewUserId:evidence.userId})};
    // Reuse the current scope's last user message without a second lookup.
    const batchStamp=automationKey([sessionId,item.workspace,evidence.userId]);
    return {...item,reason,projectId,repositoryId:binding.repositoryId,projectGitBinding:binding,
      revision:evidence.revision,automatic:recommendCleanup && evidence.autoCleanupSessions===1,lastActivityAt:evidence.lastActivityAt,
      stamp:automationKey([evidence.stamp,binding,batchStamp,summary.content.generation]),reviewReason:review?.reason};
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

export const sessionCleanupHandlers = {
  readCleanupReviewInputs(store, projectId, ids) {
    const result=[];
    // Re-read on dequeue in case a previous batch annotated these sessions.
    const items=candidates(store,projectId,ids.map(workerSessionId=>({workerSessionId})),"","completed","review");
    for (const item of items) {
      if (item.reason!=="CLEANUP_PENDING_REVIEW") continue;
      const {basis,generation,focus,progress,messageSummary,reason,targetMessageId}=item.reviewContent;
      const user=`SELECT i.id,substr(i.text,1,1000) AS text FROM session_items i
        WHERE i.session_id=? AND i.type='userMessage' AND ${visibleItem}`;
      const first=store.selectOne(user+" ORDER BY i.created_at,i.id LIMIT 1",[item.sessionId]);
      const last=first?.id===item.reviewUserId ? first : store.selectOne(user+" AND i.id=?",[item.sessionId,item.reviewUserId]);
      const reply=store.selectOne(`SELECT CASE WHEN length(i.text)>1600
          THEN substr(i.text,1,800)||' … '||substr(i.text,-800) ELSE i.text END AS text
        FROM session_items i WHERE i.session_id=? AND i.id=? AND i.type='agentMessage' AND ${visibleItem}`,
        [item.sessionId,targetMessageId]);
      if (!first?.text?.trim() || !last?.text?.trim() || !reply?.text?.trim() || !messageSummary?.trim()) continue;
      result.push({workerSessionId:item.workerSessionId,basisHash:basis.hash,generation,
        context:{title:item.title,firstRequest:first.text,latestRequest:first.text===last.text ? undefined : last.text,
          latestReply:reply.text,focus,progress,messageSummary,reason}});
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
          AND json_extract(user_summary_json,'$.cleanup.version') IS NOT ${cleanupReviewVersion}`,
        [JSON.stringify({version:cleanupReviewVersion,recommendCleanup,reason}),projectId,workerSessionId,basisHash,generation ?? null]);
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
          || actor.workerSessionId!==current.workerSessionId || !actor.proof
          || actor.proof!==completedCleanupStamp(current,target)) reject("CLEANUP_SCOPE_CHANGED");
      store.db.run(`INSERT INTO session_cleanup_items(actor_id,request_id,project_id,intent,worker_session_id,logical_id,stamp)
        VALUES(?,?,?,'completed',?,?,?)`,[actor.id,requestId,current.projectId,current.workerSessionId,current.logicalSessionId,actor.proof]);
    } else if (!isTaskDeletionUser(actor)) reject("TASK_DELETE_FORBIDDEN");
    const row = store.selectOne(`SELECT stamp,intent,project_id AS projectId,logical_id AS logicalSessionId FROM session_cleanup_items
      WHERE actor_id=? AND request_id=? AND worker_session_id=? AND reason IS NULL AND operation_id IS NULL`,
      [actor.id,requestId,item.workerSessionId]);
    if (!row) reject("CLEANUP_ALREADY_CLAIMED");
    // An automatic claim always passed the recommendation gate above. Only
    // the authenticated user's exact, stamped selection may add other rows.
    current ??= candidates(store,row.projectId,[item],"",row.intent,"manual")[0];
    const sessionIds = current && [current.sessionId,...(current.shadows ?? []).map(s=>s.sessionId)].sort();
    if (!current || current.reason || current.logicalSessionId !== row.logicalSessionId
        || (row.intent==="completed" ? completedCleanupStamp(current,target) : current.stamp)!==row.stamp
        || row.intent==="completed" && (!sameGitBinding(current.projectGitBinding,target.projectGitBinding)
          || !target.headOid || !target.branchName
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
