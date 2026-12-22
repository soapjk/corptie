export function createCoordinationDispatchResponseRecords(store) {
  return {
    batchPlan(batchId, main_session_id, parent_worker_session_id) {
      return store.selectOne(`SELECT b.source_turn_id,p.plan_id,p.instruction_id
    FROM coordination_progress_batches b LEFT JOIN execution_plan_batches link USING(batch_id)
    LEFT JOIN execution_checklist_plans p ON p.plan_id=link.plan_id AND p.worker_session_id=b.parent_worker_session_id
    WHERE b.batch_id=? AND b.source_session_id=? AND b.parent_worker_session_id=?`, [batchId, main_session_id, parent_worker_session_id]);
    },

    progressItem(sessionId, progressId) {
      return store.selectOne("SELECT 1 FROM session_items WHERE session_id=? AND id=? AND type='coordinationProgress'", [sessionId, progressId]);
    },

    timelineItem(sessionId, replyId) {
      return store.selectOne("SELECT 1 FROM session_items WHERE session_id=? AND id=?", [sessionId, replyId]);
    },

    attachResponse(id, request_id) {
      return store.db.run("UPDATE coordination_requests SET response_item_id=? WHERE request_id=?", [id, request_id]);
    }
  };
}
