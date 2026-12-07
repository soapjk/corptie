export function createManualChildStopRecords(store) {
  return {
    parentForSession(sessionId) {
      return store.selectOne("SELECT t.parent_task_id,t.current_session_id FROM sessions s JOIN tasks t ON t.id=s.task_id WHERE s.id=?", [sessionId]);
    },

    saveExecutionEvidence(evidence, taskId) {
      return store.db.run("UPDATE agent_operations SET execution_evidence_json=? WHERE task_id=?", [evidence, taskId]);
    },

    childHold(taskId) {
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
    ORDER BY stoppedAt DESC LIMIT 1`, [taskId]);
    }
  };
}
