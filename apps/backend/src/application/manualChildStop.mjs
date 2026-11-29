export const MANUAL_CHILD_STOP = "CHILD_PAUSED_BY_USER";
export const MANUAL_CHILD_STOP_MESSAGE = "用户已暂停子任务的自动推进。可直接操作子会话；发送「恢复自动推进」后继续自动处理。";
const directUserSources = new Set(["desktop", "remote-client", "user", "local_user", "legacy-task-api"]);

export function isDirectUserOperation(operation) {
  return operation.kind === "user" && directUserSources.has(operation.source?.type);
}

export function recordManualChildStop(store, sessionId, turnId, source) {
  if (!directUserSources.has(source?.type)) return;
  const child = store.selectOne("SELECT t.parent_task_id,t.current_session_id FROM sessions s JOIN tasks t ON t.id=s.task_id WHERE s.id=?", [sessionId]);
  if (!child?.parent_task_id || child.current_session_id !== sessionId) return;
  const running = store.getRunningAgentTaskForSession(sessionId);
  const operation = store.getAgentTaskForTurn(sessionId, turnId)
    ?? (running && (!turnId || !running.targetTurnId || running.targetTurnId === turnId) ? running : null);
  if (!operation) return;
  const evidence = { ...operation.executionEvidence,
    manualChildStop: { actor: "user", turnId: turnId ?? operation.targetTurnId ?? null, occurredAt: new Date().toISOString() } };
  store.db.run("UPDATE agent_operations SET execution_evidence_json=? WHERE task_id=?", [JSON.stringify(evidence), operation.taskId]);
  store.scheduleSave();
  return true;
}

export function manualChildHold(store, taskId) {
  if (!taskId) return null;
  // Read operations through the relevant Sessions' indexes, including past bindings.
  return store.selectOne(`WITH child AS (SELECT id,parent_task_id FROM tasks WHERE id=? AND parent_task_id IS NOT NULL),
    stops AS (
      SELECT op.task_id AS operationId,json_extract(op.execution_evidence_json,'$.manualChildStop.occurredAt') AS stoppedAt
      FROM child CROSS JOIN sessions s ON s.task_id=child.id CROSS JOIN agent_operations op ON op.session_id=s.id
      WHERE json_extract(op.execution_evidence_json,'$.manualChildStop.actor')='user'
      UNION ALL
      SELECT op.task_id,json_extract(op.execution_evidence_json,'$.parentChildStop.occurredAt')
      FROM child CROSS JOIN sessions s ON s.task_id=child.parent_task_id CROSS JOIN agent_operations op ON op.session_id=s.id
      WHERE EXISTS (SELECT 1 FROM json_each(json_extract(op.execution_evidence_json,'$.parentChildStop.taskIds')) target WHERE target.value=child.id)
    )
    SELECT operationId,stoppedAt FROM stops,child
    WHERE stoppedAt IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM sessions target CROSS JOIN agent_operations resumed ON resumed.session_id=target.id
        WHERE target.task_id=child.id AND resumed.kind='user'
          AND resumed.status IN ('running','completed')
          AND json_extract(resumed.source_json,'$.type') IN ('desktop','remote-client','user','local_user','legacy-task-api')
          AND trim(resumed.text, ' 。！.!')='恢复自动推进'
          AND resumed.created_at>stops.stoppedAt
      )
    ORDER BY stoppedAt DESC LIMIT 1`, [taskId]) ?? null;
}

export function assertChildAutomationAllowed(store, taskId) {
  if (manualChildHold(store, taskId)) {
    throw Object.assign(new Error(MANUAL_CHILD_STOP_MESSAGE), { code: MANUAL_CHILD_STOP, statusCode: 409 });
  }
}
