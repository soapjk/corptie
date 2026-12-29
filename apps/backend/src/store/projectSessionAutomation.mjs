import { createHash } from "node:crypto";
import { primaryWorker } from "./projectWorkspaceDataOwnership.mjs";
import { sessionArchiveBlocked } from "./sessionArchiveGuard.mjs";
import { TaskSummaryRepository } from "./taskSummaryRepository.mjs";
import { isDirectUserMessageSource } from "../application/directUserTaskCreationAuthorization.mjs";
import { visibleItem } from "./memoryMessageSources.mjs";

// Re-evaluate each existing summary once when the recommendation policy changes.
export const cleanupReviewVersion = 2;
export const automationKey = values => createHash("sha256").update(JSON.stringify(values)).digest("hex");

// A project opt-in can authorize a specific, already requested step. It never
// authorizes a new scope, the recovery of a failed send or a child dispatch.
// A background wakeup may leave a pending mailbox envelope after the
// corresponding operation has finished. Never exempt a failed user send.
const settledWakeup = `m.recipient_session_id=t.logical_session_id AND m.source_type IN ('system','automation')
  AND m.manual_requested=0 AND m.channel_delivery_id IS NULL`;
const eligible = complete => `${primaryWorker} AND t.parent_logical_session_id IS NULL
  AND t.processing_source IS NULL AND t.transition_state IS NULL AND t.creation_state='ready'
  AND t.archived=0 AND t.deleted_at IS NULL AND t.deletion_status IS NULL AND t.canceled_at IS NULL
  AND s.archived=0 AND s.deleted_at IS NULL AND s.session_kind='worker' AND s.active_choice_json IS NULL
  AND NOT EXISTS (SELECT 1 FROM logical_sessions child WHERE child.parent_logical_session_id=t.logical_session_id
    AND child.session_kind='worker' AND child.deleted_at IS NULL AND child.deletion_status IS NOT 'deleted')
  AND NOT EXISTS (SELECT 1 FROM agent_operations failed WHERE failed.session_id=s.id AND failed.status IN ('failed','cancelled')
    ${complete ? `AND NOT EXISTS (SELECT 1 FROM session_mailbox_messages m
      WHERE m.operation_id=failed.operation_id AND ${settledWakeup}
        AND json_extract(failed.source_json,'$.type')='mailbox_event')` : ""}
    AND failed.updated_at>=COALESCE(r.ended_at,r.started_at,r.updated_at))
  AND NOT EXISTS (SELECT 1 FROM session_message_queues q WHERE q.session_id=s.id AND (q.paused=1 OR q.pending_count>0))
  AND NOT EXISTS (SELECT 1 FROM session_mailbox_settings m WHERE m.recipient_session_id=t.logical_session_id AND m.paused=1)
  AND NOT EXISTS (SELECT 1 FROM session_automations a WHERE a.logical_session_id=t.logical_session_id
    AND (a.status IN ('active','paused','failed') OR a.pending_scheduled_for IS NOT NULL))
  AND NOT EXISTS (SELECT 1 FROM verification_budgets b WHERE b.instruction_id=t.logical_session_id
    AND (b.stopped=1 OR b.pause_reason IS NOT NULL OR EXISTS (SELECT 1 FROM verification_budget_charges c
      WHERE c.instruction_id=b.instruction_id AND c.status IN ('running','reserved'))))`;

// Keep the logical ID lookup before the session probes. Otherwise SQLite can
// walk the archived/pinned index and check unrelated sessions' message histories.
const scope = `FROM logical_sessions t
  CROSS JOIN sessions s ON s.id=t.legacy_session_id AND s.project_id=t.project_id
  CROSS JOIN projects p ON p.id=t.project_id
  CROSS JOIN provider_thread_bindings b ON b.provider_thread_id=t.active_thread_id AND b.logical_session_id=t.logical_session_id AND b.state='active'`;

// A provider can finish an empty turn after the actual reply. Use the same
// effective turn for the reply, inactivity window and failed-send cutoff.
const emptyTurn = `u.final_item_id IS NULL AND u.execution_status='completed'
  AND u.sync_health='healthy' AND u.binding_id=b.binding_id AND u.failure_json IS NULL
  AND NOT EXISTS (SELECT 1 FROM session_items i WHERE i.session_id=u.session_id AND i.turn_id=u.turn_id)`;

// A suggested follow-up is not always a user requirement. Reserve it for
// auto-advance when enabled, even on a cleanup-only tick.
const advanceEnabled = "p.auto_advance_sessions=1 AND t.lifecycle_state<>'done'";
export const automationAction = `CASE json_extract(t.user_summary_json,'$.content.disposition')
  WHEN 'complete' THEN 'cleanup'
  WHEN 'advance' THEN CASE WHEN ${advanceEnabled} THEN 'advance' ELSE 'cleanup' END
  ELSE 'retain' END`;

export function readProjectAutomationPage(store, { advance, cleanup, cursor = "" }) {
  // The switch controls deletion only. Prepare safe manual choices as well
  // as recommendations, without sending annotated summaries back to the model.
  if (!cleanup && (!advance || !store.selectOne("SELECT 1 FROM projects WHERE status='active' AND auto_advance_sessions=1 LIMIT 1")))
    return { items: [], next: null };
  const rows = store.selectAll(`SELECT t.logical_session_id AS id, p.id AS projectId,
      json_extract(t.user_summary_json,'$.cleanup.version') IS NOT ${cleanupReviewVersion} AS needsReview,
      ${automationAction} AS action
    FROM logical_sessions t JOIN projects p ON p.id=t.project_id
    WHERE p.status='active' AND t.logical_session_id>?
      AND ${primaryWorker} AND t.parent_logical_session_id IS NULL AND t.archived=0 AND t.deleted_at IS NULL
      AND t.deletion_status IS NULL AND t.processing_source IS NULL AND t.execution_status NOT IN ('running','queued','blocked')
      AND json_valid(t.user_summary_json) AND json_extract(t.user_summary_json,'$.state')='ready'
      AND ((? AND action='advance')
        OR (? AND action='cleanup' AND t.pinned=0 AND t.active_workspace_id IS NOT NULL))
    ORDER BY t.logical_session_id LIMIT 64`, [cursor,+advance,+cleanup]);
  return { items: rows, next: rows.length === 64 ? rows.at(-1).id : null };
}

export function currentAutomationScope(store, id, purpose, operationId = null) {
  const complete=purpose==="complete";
  const result = store.selectOne(`SELECT p.id AS projectId, p.automation_revision AS revision,
      ${purpose === "complete" ? "p.auto_cleanup_sessions AS autoCleanupSessions," : ""}
      s.id AS sessionId,t.active_thread_id AS thread,t.routing_version AS route,t.active_workspace_id AS workspace,
      b.binding_id AS bindingId,t.coordination_enabled AS coordinated,t.revision AS taskRevision,
      r.final_item_id AS finalItemId, COALESCE(r.ended_at,r.updated_at) AS finished,
      (SELECT id FROM session_items i WHERE i.session_id=s.id AND i.type='userMessage'
        ORDER BY created_at DESC,id DESC LIMIT 1) AS userId
    ${scope}
    CROSS JOIN session_turns r ON r.rowid=(SELECT u.rowid FROM session_turns u WHERE u.session_id=s.id
      ${complete ? `AND NOT (${emptyTurn})` : ""}
      ORDER BY COALESCE(u.ended_at,u.started_at,u.updated_at) DESC,u.rowid DESC LIMIT 1)
    WHERE p.status='active' AND t.logical_session_id=? AND ${eligible(complete)}
      AND r.binding_id=b.binding_id AND r.execution_status='completed' AND r.sync_health='healthy'
      AND ${complete ? `t.pinned=0 AND s.pinned=0 AND ${automationAction}='cleanup'` : advanceEnabled}
      AND NOT EXISTS (SELECT 1 FROM session_mailbox_messages m WHERE m.recipient_session_id=t.logical_session_id
        AND m.disposition='pending' AND (m.intent IN ('action_required','response_required') OR m.manual_requested=1)
        AND m.message_id<>?
        ${complete ? `AND NOT EXISTS (SELECT 1 FROM agent_operations op WHERE op.operation_id=m.operation_id
          AND op.session_id=s.id AND op.status IN ('completed','failed','cancelled') AND ${settledWakeup})` : ""})
      AND ${operationId ? `NOT EXISTS (SELECT 1 FROM agent_operations o WHERE o.session_id=s.id AND o.status IN ('queued','running') AND o.operation_id<>?)`
        : `NOT ${sessionArchiveBlocked} AND t.execution_status NOT IN ('running','queued','blocked')`}
      AND NOT EXISTS (SELECT 1 FROM session_items i WHERE i.session_id=s.id
        AND i.type IN ('userInput','approval','choice') AND i.status IN ('pending','dispatching'))`,
    [id, operationId ? "mailbox:" + operationId : "", ...operationId ? [operationId] : []]);
  if (!result?.userId || !result.finalItemId) return null;
  const {finalItemId,finished,...row}=result;
  const user = store.selectOne(`SELECT source_json FROM session_events WHERE event_id=? AND session_id=?
    AND type='SessionUserMessageCreated' AND producer='user'`,["user-message:"+row.userId,row.sessionId]);
  const source = user && JSON.parse(user.source_json);
  if (!isDirectUserMessageSource(source?.type) || source.workerSessionId || source.automationId || source.scheduledTaskId) return null;
  if (!complete && source.type === "remote-client") {
    if (!source.deviceId || !Number.isInteger(source.messageGrantRevision)) return null;
    row.deviceGrant = { deviceId: source.deviceId, messageGrantRevision: source.messageGrantRevision };
  }
  const last = store.selectOne(`SELECT id,created_at FROM session_items i WHERE i.session_id=? AND ${visibleItem}
    ORDER BY i.created_at DESC,i.id DESC LIMIT 1`,[row.sessionId]);
  if (last?.id !== finalItemId) return null;
  if (complete) {
    row.lastActivityAt=Math.max(Date.parse(finished),Date.parse(last.created_at));
    if (!Number.isFinite(row.lastActivityAt)) return null;
  }
  return { ...row, workerSessionId:id, replyId:last.id };
}

export function automationPlans(store, id) {
  return store.selectAll(`SELECT p.body_json, p.updated_at AS updatedAt, r.body_json AS runtime, r.enabled, r.state, r.generation
    FROM execution_checklist_plans p LEFT JOIN execution_checklist_runtime r USING(plan_id)
    WHERE p.worker_session_id=? ORDER BY p.plan_id`,[id]).map(row=>({
      plan:JSON.parse(row.body_json),updatedAt:row.updatedAt,runtime:{...JSON.parse(row.runtime),enabled:row.enabled===1,state:row.state,generation:row.generation}
    })).filter(({runtime})=>!(runtime.state==="cancelled" && runtime.pauseReason==="superseded"));
}

export function automationEvidence(store, id, purpose, summary) {
  // Reject stale summaries before looking through the session's history for
  // unanswered interactions. Those may belong to any earlier turn.
  summary ??= JSON.parse(store.getWorkerSession(id)?.user_summary_json ?? "null");
  const content = summary?.content;
  if (summary?.state !== "ready" || !content?.basis?.hash) return null;
  if (content.disposition === "advance") {
    if (content.intervention !== "required" || !content.nextAction) return null;
  } else if (purpose !== "complete" || content.disposition !== "complete"
      || !["not_required","attention"].includes(content.intervention)) return null;
  if (content.basis.hash !== new TaskSummaryRepository(store).basis(id)?.hash) return null;
  const current = currentAutomationScope(store,id,purpose);
  if (!current || content.targetMessageId !== current.replyId
      || !content.sourceRefs?.includes(current.userId) || !content.sourceRefs.includes(current.replyId)) return null;
  const plans = automationPlans(store,id);
  if (plans.some(({plan,runtime})=>!plan.steps?.length || runtime.pauseReason || !runtime.state
      || ["cancelled","paused_user","paused_budget","waiting_user","waiting_dependency","running","queued"].includes(runtime.state)
      || plan.steps.some(step=>step.status==="blocked" || step.requiresUser && step.status!=="completed"))) return null;
  const remaining = plans.filter(({plan})=>plan.steps.some(step=>step.status!=="completed"));
  if (purpose === "complete") {
    if (remaining.length || plans.some(({runtime})=>runtime.state==="needs_attention") || !current.workspace) return null;
    for (const {updatedAt} of plans) current.lastActivityAt=Math.max(current.lastActivityAt,Date.parse(updatedAt));
    if (!Number.isFinite(current.lastActivityAt)) return null;
  } else if (remaining.length>1 || !remaining.length && plans.length || current.coordinated) return null;
  return { ...current, pending:remaining[0] ?? null,
    stamp:automationKey([current,content.basis.hash,plans.map(({plan,runtime})=>[plan.planId,plan.revision,runtime.generation])]) };
}
