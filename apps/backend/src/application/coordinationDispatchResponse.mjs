// A progress card can answer its originating request. Later instructions can
// share that card, but need a receipt at their own position in the conversation.
export function dispatchResponse(store, sessionId, request, batchId, dispatches, createdAt) {
  const batch = batchId && store.records.coordinationDispatchResponse.batchPlan(batchId, request.main_session_id, request.parent_worker_session_id);
  const progressId = batch && `coordination-progress:${batch.plan_id ?? batchId}`;
  const ownsCard = batch && (batch.plan_id
    ? Boolean(batch.instruction_id) && (batch.instruction_id === request.message_id || batch.instruction_id === request.operation_id)
    : batch.source_turn_id === `coordination:${request.request_id}:${request.attempt}`);
  const replyId = `${request.request_id}:reply`;
  if (ownsCard && !dispatches.some(item=>item.delivered===false) && store.records.coordinationDispatchResponse.progressItem(sessionId, progressId) && !store.records.coordinationDispatchResponse.timelineItem(sessionId, replyId)) {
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
    store.records.coordinationDispatchResponse.attachResponse(response.id, request.request_id);
}
