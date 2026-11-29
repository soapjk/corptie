// A progress card can answer its originating request. Later instructions can
// share that card, but need a receipt at their own position in the conversation.
export function dispatchResponse(store, sessionId, request, batchId, dispatches, createdAt) {
  const batch = batchId && store.selectOne(`SELECT b.source_turn_id,p.plan_id,p.instruction_id
    FROM coordination_progress_batches b LEFT JOIN execution_plan_batches link USING(batch_id)
    LEFT JOIN execution_checklist_plans p ON p.plan_id=link.plan_id AND p.task_id=b.parent_task_id
    WHERE b.batch_id=? AND b.source_session_id=? AND b.parent_task_id=?`,
  [batchId, request.main_session_id, request.parent_task_id]);
  const progressId = batch && `coordination-progress:${batch.plan_id ?? batchId}`;
  const ownsCard = batch && (batch.plan_id
    ? Boolean(batch.instruction_id) && (batch.instruction_id === request.message_id || batch.instruction_id === request.operation_id)
    : batch.source_turn_id === `coordination:${request.request_id}:${request.attempt}`);
  const replyId = `${request.request_id}:reply`;
  if (ownsCard && !dispatches.some(item=>item.delivered===false) && store.selectOne("SELECT 1 FROM session_items WHERE session_id=? AND id=? AND type='coordinationProgress'",
    [sessionId, progressId]) && !store.selectOne("SELECT 1 FROM session_items WHERE session_id=? AND id=?", [sessionId, replyId])) {
    return { id: progressId };
  }
  const reused = dispatches.filter(dispatch => dispatch.reused).length;
  const rejected = dispatches.filter(item => item.delivered === false);
  const text = rejected.length ? `本次有 ${rejected.length} 项指令未投递。${rejected[0].errorMessage}其余受理 ${dispatches.length-rejected.length} 项。` : reused
    ? `本次新增 ${dispatches.length - reused} 项子任务指令，复用 ${reused} 项已有指令。`
    : `本次已受理 ${dispatches.length} 项子任务指令。`;
  const item = { id: replyId, turnId: request.request_id, type: "agentMessage", presentationRole: "final_answer",
    status: "completed", turnStatus: "completed", createdAt, text,
    rawMetadataJSON: JSON.stringify({ executionMode: "coordination-request", requestId: request.request_id,
      replyToMessageId: request.message_id, sourceSessionId: request.shadow_session_id,
      coordinationEvent: { kind: "receipt", requestId: request.request_id, sessionId: request.main_session_id, batchId: batch?.plan_id ?? batchId } }) };
  return { id: replyId, item };
}

export function repairDispatchResponse(store, sessionId, request, batchId, dispatches) {
  const response = dispatchResponse(store, sessionId, request, batchId, dispatches, request.created_at);
  if (response.item) store.upsertTimelineItemProjection(sessionId, response.item);
  if (response.id !== request.response_item_id)
    store.db.run("UPDATE coordination_requests SET response_item_id=? WHERE request_id=?", [response.id, request.request_id]);
}
