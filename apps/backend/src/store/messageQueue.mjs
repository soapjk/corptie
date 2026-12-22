import { refreshMessageContribution } from "./quickMessageIndex.mjs";
import { redactInlineSecrets } from "../utils/providerRawMetadata.mjs";
import { isUserConversation } from "../application/conversationMessage.mjs";

export function queueSummary(row) {
  return { schemaVersion: 1, revision: row?.revision ?? 0, count: row?.pending_count ?? 0,
    paused: row?.paused === 1, generation: row?.generation ?? 0 };
}

export function readMessageQueue(store, sessionId, after = null) {
  const summary = queueSummary(store.selectOne("SELECT * FROM session_message_queues WHERE session_id=?", [sessionId]));
  if (!summary.count) return { ...summary, items: [], next: null };
  // Resolve the cursor in SQL. No raw paths, authorization, message metadata
  // or diagnostics leave the worker, even for image-only messages.
  const rows = store.selectAll(`SELECT q.operation_id, q.created_at, substr(a.text,1,513) AS preview,
      COALESCE(json_array_length(a.source_json,'$.messageContent.images'),0) AS images
    FROM pending_user_messages q INDEXED BY pending_user_messages_order
    CROSS JOIN agent_operations a ON a.operation_id=q.operation_id AND a.session_id=q.session_id
    WHERE q.session_id=? ${after ? `AND (q.sort_priority,q.created_at,q.operation_id) >
      (SELECT sort_priority,created_at,operation_id FROM pending_user_messages WHERE session_id=? AND operation_id=?)` : ""}
    ORDER BY q.sort_priority,q.created_at,q.operation_id LIMIT 41`, after ? [sessionId, sessionId, after] : [sessionId]);
  const items = rows.slice(0,40).map(row => {
    const text = redactInlineSecrets(row.preview ?? "");
    return { operationId: row.operation_id, createdAt: row.created_at, imageCount: row.images,
      text: text.length > 512 ? text.slice(0,512) + "…" : text };
  });
  return { ...summary, items, next: rows.length > 40 ? items.at(-1).operationId : null };
}

// Both the ordinary dispatcher and Super Mode use the same head. A mode
// change while paused must not let either executor skip the other one.
export function queueHead(store, sessionId) {
  return store.selectOne(`SELECT s.paused, q.operation_id,r.request_id,r.attempt FROM session_message_queues s
    LEFT JOIN pending_user_messages q ON q.session_id=s.session_id AND q.operation_id=(
      SELECT operation_id FROM pending_user_messages WHERE session_id=s.session_id
      ORDER BY sort_priority,created_at,operation_id LIMIT 1)
    LEFT JOIN coordination_requests r ON r.message_id=q.operation_id AND r.status='accepted'
      AND r.main_session_id=(SELECT logical_session_id FROM logical_sessions WHERE legacy_session_id=s.session_id)
    WHERE s.session_id=?`, [sessionId]);
}

export function queueBlock(store, task, logicalId) {
  if (!isUserConversation(task)) return null;
  const guard = store.selectOne(`SELECT
    EXISTS(SELECT 1 FROM session_message_queues WHERE session_id=? AND paused=1) AS paused,
    EXISTS(SELECT 1 FROM verification_budgets WHERE session_id IN (?,?)
      AND enabled=1 AND pause_reason='budget') AS budget,
    (SELECT operation_id FROM pending_user_messages WHERE session_id=?
      ORDER BY sort_priority,created_at,operation_id LIMIT 1) AS head`,
    [task.sessionId,logicalId ?? null,task.sessionId,task.sessionId]);
  if (guard.paused) return "MESSAGE_QUEUE_PAUSED";
  if (guard.budget) return "VERIFICATION_BUDGET_EXHAUSTED";
  if (guard.head && task.source?.deliveryId && task.operationId !== guard.head) return "MESSAGE_QUEUE_PREDECESSOR";
  const block = task.source?.dispatchBlock;
  if (block?.kind === "paused" &&
      !["PROVIDER_DISABLED","CHILD_PAUSED_BY_USER","MESSAGE_QUEUE_PAUSED","VERIFICATION_BUDGET_EXHAUSTED"].includes(block.code)) {
    return block.code;
  }
  return null;
}

export function startQueueMessage(store, task, startedAt = new Date().toISOString()) {
  if (!isUserConversation(task)) return;
  store.db.run(`UPDATE session_items SET queue_visibility=0, created_at=?,status='dispatching',turn_status='preparing',
      raw_metadata_json=CASE WHEN json_valid(raw_metadata_json) THEN
        json_remove(raw_metadata_json,'$.userMessageStatus','$.queuePosition','$.executionBlock','$.processingError')
        ELSE raw_metadata_json END
    WHERE session_id=? AND id=? AND queue_visibility=1`, [startedAt,task.sessionId,task.operationId]);
  if (store.db.getRowsModified()) {
    refreshMessageContribution(store.db,task.sessionId,task.operationId);
    store.notifyTimelineDirty(task.sessionId, { quickMessagesChanged:true });
    return true;
  }
}
