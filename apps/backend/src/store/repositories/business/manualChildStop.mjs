import { ordinaryWorker } from "../../coordinationWorkerSession.mjs";
export function createManualChildStopRecords(store) {
  return {
    parentForSession(sessionId) {
      return store.selectOne(`SELECT t.parent_logical_session_id,t.legacy_session_id FROM logical_sessions t
        WHERE t.legacy_session_id=? AND ${ordinaryWorker()}`, [sessionId]);
    },

    saveExecutionEvidence(evidence, operationId) {
      return store.db.run("UPDATE agent_operations SET execution_evidence_json=? WHERE operation_id=?", [evidence, operationId]);
    },

    childHold(workerSessionId) {
      return store.selectOne(`WITH child AS (SELECT t.logical_session_id AS id,t.legacy_session_id,parent.legacy_session_id AS parent_session
      FROM logical_sessions t JOIN logical_sessions parent ON parent.logical_session_id=t.parent_logical_session_id
      WHERE t.logical_session_id=? AND ${ordinaryWorker()} AND ${ordinaryWorker('parent')} AND parent.project_id=t.project_id),
    stops AS (
      SELECT op.operation_id AS operationId,json_extract(op.execution_evidence_json,'$.manualChildStop.occurredAt') AS stoppedAt
      FROM child CROSS JOIN agent_operations op ON op.session_id=child.legacy_session_id
      WHERE json_extract(op.execution_evidence_json,'$.manualChildStop.actor')='user'
      UNION ALL
      SELECT op.operation_id,json_extract(op.execution_evidence_json,'$.parentChildStop.occurredAt')
      FROM child CROSS JOIN agent_operations op ON op.session_id=child.parent_session
      WHERE EXISTS (SELECT 1 FROM json_each(json_extract(op.execution_evidence_json,'$.parentChildStop.workerSessionIds')) target WHERE target.value=child.id)
    )
    SELECT operationId,stoppedAt FROM stops,child
    WHERE stoppedAt IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM agent_operations resumed WHERE resumed.session_id=child.legacy_session_id AND resumed.kind='user'
          AND resumed.status IN ('running','completed')
          AND json_extract(resumed.source_json,'$.type') IN ('desktop','remote-client','user','local_user','legacy-task-api')
          AND trim(resumed.text, ' 。！.!')='恢复自动推进'
          AND resumed.created_at>stops.stoppedAt
      )
    ORDER BY stoppedAt DESC LIMIT 1`, [workerSessionId]);
    }
  };
}
