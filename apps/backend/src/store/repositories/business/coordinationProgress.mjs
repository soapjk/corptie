import { ordinaryWorker } from "../../coordinationWorkerSession.mjs";
import { sessionOwnershipJoinsSQL } from "../../storedSessionProjection.mjs";
export function createCoordinationProgressRecords(store) {
  return {
    historyScope(sessionId) {
      // Resolve both kinds of shadow through the same unambiguous, same-project
      // ownership projection as the sidebar. Never follow a caller-supplied owner.
      return store.selectOne(`SELECT sessions.id AS sessionId, projection_request.status AS requestStatus
        FROM sessions ${sessionOwnershipJoinsSQL}
        WHERE sessions.id=(SELECT legacy_session_id FROM logical_sessions WHERE logical_session_id=COALESCE(
          (SELECT logical_session_id FROM logical_sessions WHERE logical_session_id=?),
          (SELECT logical_session_id FROM logical_sessions WHERE legacy_session_id=?)))
          AND projection_main.logical_session_id IS NOT NULL
          AND projection_logical.session_kind='worker' AND projection_logical.deleted_at IS NULL
          AND projection_logical.archived=0 AND sessions.archived=0 AND sessions.deleted_at IS NULL`,
      [sessionId,sessionId]);
    },

    recentTurns({sessionId, requestStatus}) {
      // Read only the selected shadow's recent Turns. Never walk session_events
      // or synthesize chat items, timeline cursors or unread messages. GLOB
      // would favor the turn ID index and sort every match before LIMIT.
      return store.selectAll(`SELECT turn_id AS turnId, binding_id AS bindingId, execution_status AS status,
          started_at AS startedAt, ended_at AS endedAt,
          CASE WHEN json_valid(failure_json) THEN json_extract(failure_json,'$.code') END AS failureCode,
          CASE WHEN json_valid(failure_json) THEN substr(json_extract(failure_json,'$.message'),1,512) END AS reason
        FROM session_turns WHERE session_id=?
          ${requestStatus == null ? "AND instr(turn_id,'coordination:')=1" : ""}
        ORDER BY COALESCE(ended_at,started_at,updated_at) DESC,rowid DESC LIMIT 20`, [sessionId]);
    },

    batch(id) {
      return store.selectOne('SELECT * FROM coordination_progress_batches WHERE batch_id=?', [id]);
    },

    latestSnapshot(parentWorkerSessionId) {
      return store.selectOne('SELECT snapshot_json FROM coordination_progress_batches WHERE parent_worker_session_id=? AND snapshot_json IS NOT NULL ORDER BY created_at DESC,batch_id DESC LIMIT 1', [parentWorkerSessionId]);
    },

    sourceBatch(logicalSessionId, sourceTurnId) {
      return store.selectOne('SELECT * FROM coordination_progress_batches WHERE source_session_id=? AND source_turn_id=?', [logicalSessionId, sourceTurnId]);
    },

    createBatch(batchId, parentWorkerSessionId, sourceSessionId, sourceTurnId, createdAt) {
      return store.db.run('INSERT INTO coordination_progress_batches(batch_id,parent_worker_session_id,source_session_id,source_turn_id,created_at) VALUES(?,?,?,?,?)', [batchId, parentWorkerSessionId, sourceSessionId, sourceTurnId, createdAt]);
    },

    assignmentMatch(batch_id, target_worker_session_id, targetWorkerSessionId) {
      return store.selectOne('SELECT a.assignment_id FROM coordination_progress_assignments a LEFT JOIN session_coordination_dispatches d ON d.dispatch_id=a.dispatch_id WHERE a.batch_id=? AND (a.worker_session_id=? OR d.target_worker_session_id=?)', [batch_id, target_worker_session_id, targetWorkerSessionId]);
    },

    insertAssignment(batchId, assignmentId, dispatchId, workerSessionId, createdAt) {
      return store.db.run(`INSERT INTO coordination_progress_assignments(batch_id,assignment_id,dispatch_id,worker_session_id,created_at)
      VALUES(?,?,?,?,?) ON CONFLICT(batch_id,assignment_id) DO UPDATE SET
      summary=CASE WHEN dispatch_id<>excluded.dispatch_id THEN '' ELSE summary END,
      report_message_id=CASE WHEN dispatch_id<>excluded.dispatch_id THEN NULL ELSE report_message_id END,dispatch_id=excluded.dispatch_id`, [batchId, assignmentId, dispatchId, workerSessionId, createdAt]);
    },

    bindDispatch(batch_id, source_turn_id, dispatch_id) {
      return store.db.run('UPDATE session_coordination_dispatches SET progress_batch_id=COALESCE(progress_batch_id,?),source_turn_id=COALESCE(source_turn_id,?) WHERE dispatch_id=?', [batch_id, source_turn_id, dispatch_id]);
    },

    batchesForDispatch(id) {
      return store.selectAll('SELECT batch_id FROM coordination_progress_assignments WHERE dispatch_id=?', [id]);
    },

    assignments(batchId, limit, offset, excludedDispatches=null) {
      return store.selectAll(`SELECT a.*,charge.status AS verification_status,charge.created_at AS verification_at,json_extract(d.request_json,'$.action') AS request_action,cr.completed_at AS reclaimed_at,cr.dispatch_id AS reclaimed_dispatch,op.status AS mailbox_project_status,
      json_extract(d.request_json,'$.closeoutMode') AS review_mode,
      json_extract(report.authorization_json,'$.purpose') AS report_purpose,report.disposition AS report_disposition,
      review_turn.execution_status AS review_status,op.updated_at AS mailbox_updated_at,op.last_error AS mailbox_error,failed_task.logical_session_id AS failed_worker_session_id,cleanup.state AS cleanup_state,cleanup.error_message AS cleanup_error,d.status AS dispatch_state,d.created_at AS dispatched_at,d.target_worker_session_id,d.error_message,d.error_code,d.operation_id,d.updated_at,d.runtime_json,
      t.title,t.legacy_session_id,t.lifecycle_state,t.deletion_status,s.status AS session_status,
      adopted.execution_status AS adopted_status,execution.status AS operation_status,
      CASE WHEN d.status IN ('running','waiting_input') AND (adopted.execution_status='blocked' OR s.status='blocked') THEN EXISTS (
        SELECT 1 FROM session_items i WHERE i.session_id=s.id AND i.turn_id=COALESCE(adopted.turn_id,execution.target_turn_id)
        AND (adopted.binding_id IS NULL OR i.binding_id=adopted.binding_id)
        AND i.status='pending' AND i.type IN ('userInput','approval','choice')) ELSE 0 END AS pending_input,
      attention.notice_id,attention.reason AS notice_reason,attention.state AS notice_state,attention.session_id AS notice_session,
      CASE WHEN t.deletion_status='deleted' OR delivery.state='completed' THEN (
        SELECT json_group_array(json_object('artifactId',p.artifact_id,'title',file.title,'version',p.version))
        FROM artifact_consumer_pins p JOIN artifacts file ON file.artifact_id=p.artifact_id AND file.status!='revoked'
        WHERE p.kind='delivery' AND p.source_part=t.logical_session_id AND p.source_id=t.parent_logical_session_id) END AS files_json,
      json_extract(d.request_json,'$.creation.title') AS requested_title,
      delivery.operation_id AS delivery_id,delivery.state AS delivery_state,delivery.phase AS delivery_phase,delivery.error_code AS delivery_error_code,delivery.error_message AS delivery_error,delivery.updated_at AS delivery_updated_at,
      json_extract(mm.authorization_json,'$.purpose') AS mailbox_purpose,
      r.updated_at AS reclamation_updated_at,CASE WHEN cr.phase='completed' THEN NULL WHEN cr.phase='purge' THEN 'purge' WHEN cr.worker_session_id IS NOT NULL THEN 'delivery' ELSE r.phase END AS reclamation_phase,
      CASE WHEN cr.worker_session_id IS NOT NULL THEN cr.error_message ELSE r.last_error END AS reclamation_error,
      CASE WHEN d.operation_id IS NULL AND (json_extract(mm.authorization_json,'$.purpose')='shadow_requirement'
        OR json_extract(d.runtime_json,'$.managementExecutorSessionId') IS NOT NULL OR d.error_code='SHADOW_REVIEW_PENDING')
        THEN (SELECT op.status FROM agent_operations op WHERE op.session_id=t.legacy_session_id ORDER BY op.created_at DESC,op.rowid DESC LIMIT 1) ELSE NULL END AS latest_execution_status
      FROM coordination_progress_assignments a LEFT JOIN session_coordination_dispatches d ON d.dispatch_id=a.dispatch_id
      LEFT JOIN logical_sessions failed_task ON failed_task.rowid=(SELECT ft.rowid FROM logical_sessions ft
        WHERE d.status='failed' AND d.target_worker_session_id IS NULL AND ft.created_by_session_id=d.source_session_id
        AND ${ordinaryWorker('ft')} AND ft.parent_logical_session_id=d.parent_worker_session_id AND ft.creation_state='failed'
        AND ft.idempotency_key IN ('coordination:'||d.dispatch_id,'coordination:'||d.dispatch_id||':'||json_extract(d.request_json,'$.retryStartupOperationId'),
          (SELECT prev.idempotency_key FROM project_session_startup_operations so JOIN logical_sessions prev ON prev.logical_session_id=so.worker_session_id AND ${ordinaryWorker('prev')}
           WHERE so.startup_operation_id=json_extract(d.request_json,'$.retryStartupOperationId')))
        ORDER BY ft.rowid DESC LIMIT 1)
      LEFT JOIN session_deletion_operations cleanup ON cleanup.rowid=(SELECT cd.rowid FROM session_deletion_operations cd
        WHERE cd.worker_session_id=failed_task.logical_session_id ORDER BY cd.rowid DESC LIMIT 1)
      LEFT JOIN verification_budget_charges charge ON charge.rowid=(
        SELECT c.rowid FROM verification_budget_charges c WHERE c.operation_id IN (
          SELECT d.operation_id UNION ALL
          SELECT continuation.operation_id FROM agent_operations continuation
          -- Operation IDs in JSON are strings. Remove the column affinity so SQLite
          -- can seek the existing JSON expression index for each assignment.
          WHERE COALESCE(json_extract(continuation.source_json,'$.checklistContinuation.sourceOperationId'),
                         json_extract(continuation.source_json,'$.verificationContinuation.sourceOperationId'))=+d.operation_id
        ) AND (c.executor_worker_session_id IS NULL OR c.executor_worker_session_id=d.target_worker_session_id)
        ORDER BY c.created_at DESC,c.rowid DESC LIMIT 1)
      LEFT JOIN logical_sessions t ON t.logical_session_id=COALESCE(d.target_worker_session_id,a.worker_session_id) AND ${ordinaryWorker()}
      LEFT JOIN sessions s ON s.id=t.legacy_session_id LEFT JOIN agent_operations execution ON execution.operation_id=d.operation_id AND execution.session_id=s.id LEFT JOIN coordination_shadow_reclamation r ON r.worker_session_id=t.logical_session_id
      LEFT JOIN child_reclamation_receipts cr ON cr.worker_session_id=t.logical_session_id
      LEFT JOIN session_mailbox_messages mm ON mm.message_id=d.mailbox_message_id AND cr.worker_session_id IS NULL
      LEFT JOIN session_turns adopted ON mm.disposition='adopted' AND adopted.session_id=mm.adopted_provider_session_id
        AND adopted.binding_id=mm.adopted_binding_id AND adopted.turn_id=mm.adopted_turn_id
      LEFT JOIN session_mailbox_messages report ON report.message_id=d.report_message_id
      LEFT JOIN session_turns review_turn ON review_turn.session_id=report.adopted_provider_session_id
        AND review_turn.binding_id=report.adopted_binding_id AND review_turn.turn_id=report.adopted_turn_id
      LEFT JOIN agent_operations op ON op.operation_id=mm.operation_id
      LEFT JOIN child_session_delivery_operations delivery ON delivery.rowid=(SELECT recent.rowid FROM child_session_delivery_operations recent
        WHERE recent.child_worker_session_id=COALESCE(d.target_worker_session_id,a.worker_session_id) AND recent.state<>'superseded' AND (recent.created_at>=COALESCE(d.created_at,a.created_at) OR json_extract(d.request_json,'$.action')='request_reclamation'
          OR recent.operation_id=cr.operation_id)
        ORDER BY recent.created_at DESC,recent.rowid DESC LIMIT 1)
      LEFT JOIN child_progress_attention attention ON attention.owner_id=COALESCE(delivery.operation_id,a.dispatch_id,a.assignment_id)
      WHERE a.batch_id=? AND d.error_code IS NOT 'CHILD_NOT_STARTED' AND (a.dispatch_id IS NULL OR a.dispatch_id NOT IN (SELECT value FROM json_each(?)))
        AND (cr.completed_at IS NOT NULL OR json_extract(d.request_json,'$.action')='request_reclamation' OR json_extract(a.state_json,'$.reclamationRequested')=1 OR COALESCE(d.target_worker_session_id,a.worker_session_id) IS NULL OR (t.logical_session_id IS NOT NULL AND t.lifecycle_state<>'done' AND COALESCE(t.archived,0)=0) OR ((t.deletion_status='deleted' OR delivery.state='completed') AND EXISTS (SELECT 1 FROM artifact_consumer_pins p WHERE p.kind='delivery' AND p.source_part=t.logical_session_id AND p.source_id=t.parent_logical_session_id))) ORDER BY a.assignment_id LIMIT ? OFFSET ?`, [batchId, excludedDispatches, limit, offset]);
    },

    requestForMessage(sessionId, requestId, source_session_id, id) {
      return store.selectOne(`SELECT r.* FROM coordination_requests r
      JOIN session_items i ON i.session_id=? AND i.id=r.message_id AND i.type='userMessage'
      WHERE r.request_id=? AND r.main_session_id=? AND r.response_item_id=? AND r.status='completed'`, [sessionId, requestId, source_session_id, id]);
    },

    touchRequestMessage(sessionId, ownerId, requestId) {
      store.db.run(`UPDATE session_items SET status=status WHERE session_id=? AND type='userMessage'
      AND id=(SELECT message_id FROM coordination_requests WHERE main_session_id=? AND request_id=?)`, [sessionId, ownerId, requestId]);
      return store.db.getRowsModified();
    },

    requestTimelineItem(sessionId, requestId, ownerId) {
      return store.selectOne(`SELECT i.id,i.turn_id,i.created_at,i.binding_id
      FROM coordination_requests r JOIN session_items i ON i.session_id=? AND i.id=r.response_item_id
      WHERE r.request_id=? AND r.main_session_id=? AND i.type='agentMessage'`, [sessionId, requestId, ownerId]);
    },

    sourceTimelineItem(sessionId, turnId, bindingId, bindingIdAt4) {
      return store.selectOne(`SELECT id,turn_id,created_at,binding_id FROM session_items
      WHERE session_id=? AND turn_id=? AND (? IS NULL OR binding_id=?) AND type='agentMessage' AND presentation_role='final_answer'
      ORDER BY created_at DESC LIMIT 1`, [sessionId, turnId, bindingId, bindingIdAt4]);
    },

    recordResolvedNotice(notice_id, session_id, now) {
      return store.db.run('INSERT OR IGNORE INTO child_progress_resolved_notices VALUES(?,?,?)', [notice_id, session_id, now]);
    },

    pruneResolvedNotices() {
      return store.db.run("DELETE FROM child_progress_resolved_notices WHERE resolved_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-30 days')");
    },

    clearAttention(owner) {
      return store.db.run('DELETE FROM child_progress_attention WHERE owner_id=?', [owner]);
    },

    recordAttention({ ownerId, sessionId, reason, state, noticeId, title, occurredAt }) {
      store.db.run(`INSERT INTO child_progress_attention(owner_id,session_id,reason,state,notice_id,title,occurred_at)
          VALUES(?,?,?,?,?,?,?) ON CONFLICT(owner_id) DO UPDATE SET session_id=excluded.session_id,reason=excluded.reason,
          state=excluded.state,notice_id=excluded.notice_id,title=excluded.title,occurred_at=excluded.occurred_at
          WHERE reason<>excluded.reason OR state<>excluded.state`, [ownerId, sessionId, reason, state, noticeId, title, occurredAt]);
      return store.db.getRowsModified();
    },

    updateAssignment(data, workerSessionId, batchId, assignmentId) {
      return store.db.run('UPDATE coordination_progress_assignments SET state_json=?,worker_session_id=COALESCE(worker_session_id,?) WHERE batch_id=? AND assignment_id=?', [data, workerSessionId, batchId, assignmentId]);
    },

    updateSnapshot(revision, snapshot, batchId) {
      return store.db.run('UPDATE coordination_progress_batches SET revision=?,snapshot_json=? WHERE batch_id=?', [revision, snapshot, batchId]);
    },

    batchDispatches(batchId) {
      return store.selectAll('SELECT dispatch_id FROM coordination_progress_assignments WHERE batch_id=? AND dispatch_id IS NOT NULL',[batchId]);
    },

    planTask(planId) {
      return store.selectOne('SELECT worker_session_id FROM execution_checklist_plans WHERE plan_id=?', [planId]);
    },

    planBatches(planId, dispatchIds) {
      return store.selectAll(`SELECT b.* FROM execution_checklist_plans p JOIN coordination_progress_batches b
        ON b.parent_worker_session_id=p.worker_session_id AND b.source_session_id=p.owner_session_id
        WHERE p.plan_id=? AND b.batch_id IN (SELECT a.batch_id FROM coordination_progress_assignments a
          WHERE a.dispatch_id IN (SELECT value FROM json_each(?))) ORDER BY b.created_at,b.rowid`, [planId, dispatchIds]);
    },

    planRuntime(workerSessionId,operationId) {
      return store.selectOne(`SELECT r.* FROM execution_checklist_runtime r JOIN execution_checklist_plans p USING(plan_id)
        WHERE p.worker_session_id=? AND r.enabled=1 AND r.state NOT IN ('completed','cancelled')
          AND (? IS NULL OR json_extract(r.body_json,'$.sourceOperationId')=?)
        ORDER BY r.updated_at DESC LIMIT 1`, [workerSessionId,operationId,operationId]);
    },

    summaryReport(sessionId, sourceTurnId) {
      return store.selectOne("SELECT report_id,body FROM coordination_shadow_reports WHERE main_session_id=? AND source_turn_id=?", [sessionId, sourceTurnId]);
    },

    updateMilestones(milestones, batchId) {
      return store.db.run('UPDATE coordination_progress_batches SET milestones_json=? WHERE batch_id=?', [milestones, batchId]);
    },

    setAssignmentSummary(summary, batchId, workerSessionId, reportDispatchIds) {
      return store.db.run(`UPDATE coordination_progress_assignments SET summary=? WHERE batch_id=?
          AND (worker_session_id=? OR dispatch_id IN (SELECT dispatch_id FROM session_coordination_dispatches WHERE target_worker_session_id=?))
          AND (? IS NULL OR dispatch_id IN (SELECT value FROM json_each(?)))`,
        [summary,batchId,workerSessionId,workerSessionId,reportDispatchIds,reportDispatchIds]);
    },

    updateFocus(focus, decision, batchId) {
      return store.db.run('UPDATE coordination_progress_batches SET focus=?,decision=? WHERE batch_id=?', [focus, decision, batchId]);
    },

    setReportMessage(reportMessageId, dispatchId) {
      return store.db.run('UPDATE coordination_progress_assignments SET report_message_id=? WHERE dispatch_id=?', [reportMessageId, dispatchId]);
    },

    relatedBatches(workerSessionId) {
      return store.selectAll('SELECT DISTINCT a.batch_id FROM coordination_progress_assignments a LEFT JOIN session_coordination_dispatches d ON d.dispatch_id=a.dispatch_id WHERE COALESCE(d.target_worker_session_id,a.worker_session_id)=?', [workerSessionId]);
    },

    taskAssigned(workerSessionId) {
      return store.selectOne('SELECT 1 FROM coordination_progress_assignments WHERE worker_session_id=?', [workerSessionId]);
    },

    attachWorkerSession(batchId, assignmentId, workerSessionId, createdAt) {
      return store.db.run('INSERT OR IGNORE INTO coordination_progress_assignments(batch_id,assignment_id,worker_session_id,created_at) VALUES(?,?,?,?)', [batchId, assignmentId, workerSessionId, createdAt]);
    },

    dispatchesForReport(mailboxMessageId) {
      return store.selectAll('SELECT dispatch_id FROM session_coordination_dispatches WHERE report_message_id=?', [mailboxMessageId]);
    },

    scopedBatch(id, workerSessionId) {
      return store.selectOne("SELECT progress_batch_id FROM session_coordination_dispatches WHERE dispatch_id=? AND parent_worker_session_id=?", [id, workerSessionId]);
    },

    ownerBatches(related_request_id, ownerId, workerSessionId) {
      return store.selectAll(`SELECT DISTINCT d.progress_batch_id FROM session_coordination_dispatches d
        JOIN coordination_requests r ON r.shadow_session_id=d.executor_session_id
        WHERE r.request_id=? AND r.main_session_id=? AND d.parent_worker_session_id=?`, [related_request_id, ownerId, workerSessionId]);
    },

    dispatchSource(coordinationDispatchId) {
      return store.selectOne('SELECT progress_batch_id,source_session_id FROM session_coordination_dispatches WHERE dispatch_id=?', [coordinationDispatchId]);
    },

    batchForPlan(sessionId, workerSessionId) {
      return store.selectOne(`SELECT b.batch_id,b.parent_worker_session_id FROM coordination_progress_batches b
        JOIN coordination_progress_assignments a ON a.batch_id=b.batch_id WHERE b.source_session_id=? AND a.worker_session_id=?
        ORDER BY b.created_at DESC,b.batch_id DESC LIMIT 1`, [sessionId, workerSessionId]);
    },

    knownPlan(batchId) {
      return store.selectOne('SELECT plan_id FROM execution_checklist_plans WHERE plan_id=?', [batchId]);
    },

    summaryBody(sessionId, sourceTurnId) {
      return store.selectOne('SELECT body FROM coordination_shadow_reports WHERE main_session_id=? AND source_turn_id=?', [sessionId, sourceTurnId]);
    },

    reportMessages(batchId, assignmentId) {
      return store.selectOne(`SELECT a.report_message_id,COALESCE(d.target_worker_session_id,a.worker_session_id) AS worker_session_id
      FROM coordination_progress_assignments a LEFT JOIN session_coordination_dispatches d ON d.dispatch_id=a.dispatch_id
      WHERE a.batch_id=? AND a.assignment_id=?`, [batchId, assignmentId]);
    },

    storedReport(report_message_id, worker_session_id) {
      return store.selectOne(`SELECT i.session_id,i.id FROM session_items i JOIN logical_sessions t ON t.legacy_session_id=i.session_id
      WHERE i.id=? AND t.logical_session_id=? AND ${ordinaryWorker()} AND i.type='agentMessage' AND COALESCE(i.presentation_role,'') NOT IN ('commentary','reasoning') LIMIT 1`, [report_message_id, worker_session_id]);
    },

    // A newer dispatch can replace an assignment in place. Read historical
    // result cards through the original parent item and its exact child turn.
    childResult(parentSessionId, batchId, itemId) {
      return store.selectOne(`SELECT result.session_id, result.id
        FROM session_items notice JOIN logical_sessions parent ON parent.legacy_session_id=notice.session_id AND ${ordinaryWorker('parent')}
        JOIN session_coordination_dispatches d ON d.dispatch_id=json_extract(notice.raw_metadata_json,'$.resultSource.dispatchId')
          AND d.parent_worker_session_id=parent.logical_session_id AND d.progress_batch_id=?
        JOIN logical_sessions child ON child.logical_session_id=d.target_worker_session_id AND child.parent_logical_session_id=parent.logical_session_id
          AND ${ordinaryWorker('child')} AND child.project_id=parent.project_id
        JOIN sessions s ON s.id=child.legacy_session_id AND s.id=json_extract(notice.raw_metadata_json,'$.resultSource.childSessionId')
        JOIN session_items result ON result.session_id=s.id AND result.id=json_extract(notice.raw_metadata_json,'$.resultSource.finalMessageId')
          AND result.turn_id=json_extract(notice.raw_metadata_json,'$.resultSource.turnId')
        WHERE notice.session_id=? AND notice.id=? AND json_extract(notice.raw_metadata_json,'$.coordinationEvent.kind')='child_result'
          AND result.type='agentMessage' AND COALESCE(result.presentation_role,'') NOT IN ('commentary','reasoning')
          AND s.deleted_at IS NULL AND child.deletion_status IS NULL`, [batchId, parentSessionId, itemId]);
    },

    planOwner(batchId) {
      return store.selectOne('SELECT owner_session_id FROM execution_checklist_plans WHERE plan_id=?', [batchId]);
    }
  };
}
