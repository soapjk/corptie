import { failedChildDispatch } from "../unstartedChildCreation.mjs";

// Only lifecycle fields leave the database. Mailbox contents, saved reports and
// Git snapshots do not belong in the resident task inventory.
export function readChildOutlineActivity(selectAll, ids, participation) {
  const byTask = new Map(), placeholders = new Map();
  const params = ids.map(() => "?").join(",");
  function placeholder(parent, id, title, activity) {
    if (!placeholders.has(parent)) placeholders.set(parent, []);
    placeholders.get(parent).push({id, title, activity});
  }
  const rows = selectAll(`SELECT t.id,t.title,t.parent_task_id,t.creation_state,t.creation_error_code,t.lifecycle_state,
      CASE WHEN t.creation_state='failed' THEN ${failedChildDispatch} END AS failed_dispatch,
      t.deletion_status,t.deletion_error,s.status session_status,CASE WHEN cr.task_id IS NOT NULL THEN NULLIF(cr.phase,'completed') ELSE r.phase END AS recovery_phase,
      CASE WHEN cr.task_id IS NOT NULL THEN cr.error_message ELSE r.last_error END AS last_error,
      j.id job_id,j.status job_status,j.phase job_phase,j.error job_error,
      json_extract(j.details_json,'$.conflictResolution.sessionId') conflict_session,
      json_extract(j.details_json,'$.conflictResolution.status') conflict_status,
      json_extract(j.details_json,'$.conflictResolution.failureReason') conflict_error,
      json_extract(j.details_json,'$.conflictResolution.decisionNotice.messageId') message_id,
      json_extract(j.details_json,'$.conflictResolution.decisionNotice.body') question,
      json_extract(op.progress_json,'$.preserveStartup.startupId') retained_startup,op.phase AS delivery_phase,op.state AS delivery_state,op.error_code AS delivery_error_code,COALESCE(op.error_message,op.error_code) AS delivery_error,
      charge.status AS verification_status,charge.created_at AS verification_at,json_extract(a.state_json,'$.verificationAt') AS assignment_verification_at,
      json_extract(a.state_json,'$.phase') AS assignment_phase,json_extract(a.state_json,'$.state') AS assignment_state,
      CASE WHEN op.state='completed' AND a.created_at<=op.created_at THEN
        COALESCE(json_extract(a.state_json,'$.deliveryOperationId')=op.operation_id,
          COALESCE(json_extract(a.state_json,'$.updatedAt'),a.created_at)<=op.updated_at)
      END AS assignment_delivered,
      json_extract(a.state_json,'$.reclamationRequested') AS reclaim_requested,substr(json_extract(a.state_json,'$.reason'),1,512) AS assignment_reason
    FROM task_presentation t LEFT JOIN sessions s ON s.id=t.current_session_id LEFT JOIN child_reclamation_receipts cr ON cr.task_id=t.id LEFT JOIN coordination_shadow_reclamation r ON r.task_id=t.id
    LEFT JOIN child_task_delivery_operations op ON op.rowid=(SELECT rowid FROM child_task_delivery_operations
      WHERE child_task_id=t.id AND state<>'superseded' ORDER BY created_at DESC,rowid DESC LIMIT 1)
    LEFT JOIN worktree_integration_jobs j ON op.phase='code' AND j.id=json_extract(op.progress_json,'$.gitJobId')
    LEFT JOIN coordination_progress_assignments a ON a.rowid=(SELECT rowid FROM coordination_progress_assignments
      WHERE task_id=t.id AND state_json IS NOT NULL
      ORDER BY MAX(created_at,COALESCE(json_extract(state_json,'$.verificationAt'),'')) DESC,created_at DESC,rowid DESC LIMIT 1)
    LEFT JOIN verification_budget_charges charge ON charge.rowid=(SELECT rowid FROM verification_budget_charges
      WHERE instruction_id IN (SELECT instruction_id FROM verification_budgets WHERE task_id=t.id)
        AND (executor_task_id=t.id OR executor_task_id IS NULL) ORDER BY created_at DESC,rowid DESC LIMIT 1)
    WHERE t.parent_task_id IS NOT NULL AND (t.id IN (${params}) OR
      t.parent_task_id IN (${params}))
      AND (t.deletion_status IS NOT 'deleted' OR r.task_id IS NOT NULL OR cr.phase='purge')`,
    [...ids,...ids]);
  for (const row of rows) {
    let phase, state, reason;
    if (row.creation_state !== "ready" && !row.delivery_state && !row.recovery_phase && !row.deletion_status) {
      phase = "preparation";
      state = row.creation_state === "failed" ? "blocked" : "preparing";
      reason = row.creation_error_code;
    } else if (row.recovery_phase || row.deletion_status || (row.delivery_state && row.delivery_state !== "completed")) {
      phase = row.recovery_phase === "purge" || row.deletion_status || row.delivery_phase === "cleanup" ? "reclamation" : "delivery";
      if (phase === "delivery" && row.delivery_phase === "code") phase = "code_delivery";
      if (phase === "delivery" && row.delivery_phase === "artifacts") phase = "artifact_delivery";
      if (row.retained_startup || ["STARTUP_ALLOCATION_PATH_MISSING","STARTUP_CLEANUP_SCOPE_CHANGED","START_IN_PROGRESS"].includes(row.delivery_error_code)) phase = "startup_cleanup";
      reason = row.deletion_error || row.delivery_error || (row.delivery_state ? null : row.last_error);
      if (phase === "code_delivery" && row.delivery_state === "waiting" && row.delivery_error_code === "CHILD_DELIVERY_CONFLICT_DECISION") {
        phase = "conflict_resolution";
        state = "waiting_input";
        reason = row.delivery_error;
      } else if (phase === "code_delivery" && row.delivery_state === "waiting" && row.delivery_error_code === "CHILD_DELIVERY_RESOLVING_CONFLICT") {
        phase = "conflict_resolution";
        state = "running";
        reason = row.delivery_error;
      } else if (row.delivery_state === "waiting" && row.delivery_error_code === "CHILD_PAUSED_BY_USER" && !row.deletion_error) {
        state = "paused";
        reason = row.delivery_error;
      } else if (row.delivery_state === "waiting" && !row.deletion_error) state = "waiting_dependency";
      else if (reason || ["blocked","failed"].includes(row.delivery_state) || row.deletion_status === "delete_failed") state = "blocked";
      else state = row.delivery_state === "queued" ? "queued" : "running";
    } else if (row.assignment_delivered && !row.reclaim_requested && row.assignment_phase === "delivery" &&
               ["queued","running","waiting_dependency"].includes(row.assignment_state)) {
      // Completion and the parent/child deltas commit together, before the
      // asynchronous progress card. Older cards only have a timestamp.
      if (row.session_status === "running") {
        phase = "execution"; state = "running";
      } else {
        phase = "delivery"; state = row.lifecycle_state === "done" ? "accepted" : "delivered";
      }
    } else if (row.session_status === "running" && !row.reclaim_requested &&
               (!row.assignment_phase || row.assignment_phase === "execution" || row.assignment_phase === "verification") &&
               !(row.assignment_phase === "verification" && row.assignment_state === "running")) {
      phase = "execution"; state = "running";
    } else if (row.assignment_state) {
      // A manual child can have a progress assignment without a dispatch target.
      // The task creation receipt is authoritative once it is ready.
      phase = row.assignment_phase === "preparation" ? "execution" : row.assignment_phase;
      state = row.assignment_state;
      reason = row.assignment_reason;
      if (!row.reclaim_requested && row.verification_status === "passed" &&
          row.verification_at >= (row.assignment_verification_at || "") &&
          (phase === "verification" || (phase === "execution" && state === "idle"))) {
        phase = "verification";
        state = "passed";
        reason = "";
      }
      if (row.reclaim_requested && !["delivery","reclamation"].includes(phase)) phase = "reclamation_request";
    } else if (row.session_status === "running") {
      phase = "execution"; state = "running";
    } else continue;
    const activity = {phase:phase || "execution",state,reason:String(reason || "").slice(0,512)};
    if (phase === "verification") activity.verificationAt = state === "passed" ? row.verification_at : row.assignment_verification_at;
    if (phase === "code_delivery" || phase === "conflict_resolution") {
      if (row.conflict_session) {
        activity.phase = "conflict_resolution";
        activity.sessionId = row.conflict_session;
        activity.jobId = row.job_id;
        if (row.job_status === "completed") {
          activity.state = "completed";
          activity.reason = "";
        } else if (["conflict_waiting_for_user","conflict_resolution_blocked"].includes(row.job_phase)) {
          activity.state = row.job_phase === "conflict_waiting_for_user" ? "waiting_input" : "blocked";
          activity.messageId = row.message_id;
          activity.reason = row.question || activity.reason;
        } else if (row.conflict_status === "failed" || row.job_status === "failed") {
          activity.state = "failed";
          activity.reason = row.conflict_error || row.job_error || activity.reason;
        } else if (row.delivery_state === "blocked" || row.job_status === "canceled") activity.state = "blocked";
        else activity.state = row.conflict_status === "ready" ? "verifying" : "running";
      }
    }
    byTask.set(row.id,activity);
    if (phase === "preparation" && row.failed_dispatch) {
      const child = participation?.get(row.id);
      if (child?.participation === "ignored_failed" && !child.has_startup) continue;
    }
    if (row.creation_state !== "ready" || row.deletion_status === "deleted" ||
        (row.lifecycle_state === "done" && (row.recovery_phase || row.reclaim_requested || row.delivery_state && row.delivery_state !== "completed"))) {
      placeholder(row.parent_task_id,row.id,row.title,activity);
    }
  }
  const unbound = selectAll(`SELECT d.parent_task_id,d.dispatch_id,d.status,d.error_code,d.error_message,
      json_extract(d.request_json,'$.creation.title') AS title FROM task_coordination_dispatches d
    WHERE d.parent_task_id IN (${params}) AND d.target_task_id IS NULL AND json_extract(d.request_json,'$.action')='create'
      AND d.status NOT IN ('completed','cancelled','failed')
      AND NOT EXISTS (SELECT 1 FROM task_presentation t WHERE t.created_by_session_id=d.source_session_id AND t.idempotency_key='coordination:'||d.dispatch_id)
    ORDER BY d.created_at,d.rowid`,ids);
  for (const row of unbound) {
    const state = ["blocked","failed","unknown"].includes(row.status) ? "blocked" : row.status === "waiting_workspace" ? "waiting_dependency" : "preparing";
    placeholder(row.parent_task_id,row.dispatch_id,row.title || "子任务",
      {phase:"preparation",state,reason:String(row.error_message || row.error_code || "").slice(0,512)});
  }
  return {byTask,placeholders};
}
