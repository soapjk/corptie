import { DIRECT_MESSAGE_SOURCES } from "../application/directUserTaskCreationAuthorization.mjs";

const durableWork = [
  ["active_session_turns", "session_turns", "execution_status IN ('running', 'blocked')"],
  ["agent_work_queue", "agent_operations", "status IN ('queued', 'running')"],
  ["scheduled_tasks", "scheduled_session_runs", "status IN ('claimed', 'queued', 'running', 'retry_wait')"],
  ["worktree_integrations", "worktree_integration_jobs", "status IN ('queued', 'running', 'cancellation_requested', 'replanning')"],
  ["artifact_writes", "artifact_content_operations", "status IN ('prepared', 'file_committed')"]
];

// Only exclude ordinary messages that startup recovery can retain with their
// original identity. A queued status alone is not proof of an unsent delivery.
const sources = JSON.stringify([...DIRECT_MESSAGE_SOURCES]);
const retainedMessage = `w.status='queued' AND w.kind='user' AND w.started_at IS NULL
  AND w.target_turn_id IS NULL AND json_extract(w.execution_evidence_json,'$.restartRecovery') IS NULL
  AND json_extract(w.execution_evidence_json,'$.cancellation') IS NULL
  AND json_extract(w.source_json,'$.mailboxMessageId') IS NULL
  AND json_extract(w.source_json,'$.automationId') IS NULL
  AND json_extract(w.source_json,'$.runtimeDispatchAttempted') IS NULL
  AND json_extract(w.source_json,'$.mailboxDispatchAttempted') IS NULL
  AND json_extract(w.source_json,'$.liveDispatchReserved') IS NULL
  AND json_extract(w.source_json,'$.batchId') IS NULL
  AND json_extract(w.source_json,'$.type') IN (SELECT value FROM json_each(?))
  AND EXISTS (SELECT 1 FROM message_deliveries d WHERE d.message_id=w.operation_id
    AND d.session_id=w.session_id AND d.delivery_id=json_extract(w.source_json,'$.deliveryId')
    AND d.status='queued' AND d.attempt_count=0 AND d.last_attempt_at IS NULL
    AND d.provider_turn_id IS NULL AND d.pending_provider_turn_id IS NULL AND d.provider_acknowledged_at IS NULL)`;

const sessionJoin = `LEFT JOIN sessions s ON s.id=w.session_id
  LEFT JOIN logical_sessions l ON l.legacy_session_id=s.id
  LEFT JOIN projects p ON p.id=COALESCE(l.project_id,s.project_id)`;
const details = {
  active_session_turns: [sessionJoin, "COALESCE(NULLIF(l.title,''),s.title)", "w.execution_status", "w.started_at"],
  agent_work_queue: [sessionJoin, "COALESCE(NULLIF(l.title,''),s.title)", `CASE
    WHEN json_extract(w.source_json,'$.dispatchBlock.code')='PROVIDER_RECEIPT_PENDING'
      OR json_extract(w.execution_evidence_json,'$.restartRecovery.state')='awaiting_provider_receipt' THEN 'receipt_pending'
    WHEN w.status='queued' AND w.kind='collaboration' THEN 'collaboration'
    WHEN w.status='queued' THEN 'queued'
    WHEN w.target_turn_id IS NULL THEN 'dispatching' ELSE 'running' END`, "COALESCE(w.started_at,w.created_at)"],
  scheduled_tasks: [`LEFT JOIN session_automations a ON a.automation_id=w.automation_id
    LEFT JOIN logical_sessions l ON l.logical_session_id=a.logical_session_id
    LEFT JOIN projects p ON p.id=l.project_id`, "l.title", "w.status", "COALESCE(w.started_at,w.created_at)"],
  worktree_integrations: [`LEFT JOIN git_repositories r ON r.repository_id=w.repository_id
    LEFT JOIN projects p ON p.workspace_id=r.workspace_id`, "NULL", "w.status", "w.created_at"],
  artifact_writes: [`LEFT JOIN artifacts a ON a.artifact_id=w.artifact_id
    LEFT JOIN logical_sessions l ON l.logical_session_id=a.source_session_id
    LEFT JOIN projects p ON p.id=a.project_id`, "l.title", "w.status", "w.created_at"]
};

function readBlockers(store, upgrade, includeDetails) {
  const blockers = [];
  let remaining = includeDetails ? 6 : 0;
  for (const [kind, table, predicate] of durableWork) {
    const queue = upgrade && kind === "agent_work_queue";
    const where = queue ? `${predicate} AND NOT COALESCE((${retainedMessage}),0)` : predicate;
    const args = queue ? [sources] : [];
    const count = Number(store.selectOne(`SELECT COUNT(*) AS count FROM ${table} w WHERE ${where}`, args).count);
    if (!count) continue;
    const blocker = { kind, count };
    if (remaining) {
      const [joins, session, reason, since] = details[kind];
      // Limit before joining names. No message body, raw error or path leaves the owner.
      blocker.details = store.selectAll(`SELECT substr(p.name,1,48) AS project, substr(${session},1,64) AS session,
        ${reason} AS reason, max(0,unixepoch()-unixepoch(${since})) AS elapsedSeconds
        FROM (SELECT * FROM ${table} w WHERE ${where} LIMIT ${remaining}) w ${joins}`, args);
      remaining -= blocker.details.length;
    }
    blockers.push(blocker);
  }
  return blockers;
}

export function readDataRootMigrationBlockers(store) {
  return readBlockers(store, false, false);
}

export function readBackendUpgradeBlockers(store, includeDetails = false) {
  return readBlockers(store, true, includeDetails);
}
