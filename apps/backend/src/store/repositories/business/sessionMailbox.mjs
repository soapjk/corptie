import { readMailboxDispatchPage } from "../../dispatchReadQueries.mjs";

function mailboxProjection(body) {
    return `SELECT mm.sequence,mm.message_id,mm.recipient_session_id,mm.source_type,mm.source_id,mm.intent,mm.priority,
      mm.disposition,mm.manual_requested,mm.read_at,mm.adopted_turn_id,mm.created_at, ${body ? "COALESCE(m.body,mm.body)" : "substr(COALESCE(m.body,mm.body),1,240)"} AS content,
      COALESCE(m.sender_session_id,json_extract(mm.authorization_json,'$.sourceSessionId')) AS sender_session_id,m.message_id AS original_message_id,m.created_at AS sent_at,
      d.status AS delivery_status,d.target_turn_id,b.batch_id,b.status AS batch_status,
      COALESCE(adopted.execution_status,external_turn.execution_status,op.status,cop.status) AS execution_status,
      COALESCE(mm.adopted_provider_session_id,external_delivery.session_id,op.session_id,cop.session_id) AS execution_session_id,
      COALESCE(mm.adopted_binding_id,external_delivery.binding_id) AS execution_binding_id,
      COALESCE(op.target_turn_id,cop.target_turn_id,external_delivery.provider_turn_id) AS execution_turn_id,
      json_extract(op.source_json,'$.mailboxDispatchAttempted') AS dispatch_attempted,
      json_extract(op.source_json,'$.dispatchBlock') AS dispatch_block,COALESCE(op.last_error,d.last_error) AS last_error,
      (SELECT COUNT(*) FROM session_collaboration_batch_items bi WHERE bi.batch_id=b.batch_id) AS batch_count
      FROM session_mailbox_messages mm
      LEFT JOIN session_collaboration_deliveries d ON d.delivery_id=mm.channel_delivery_id
      LEFT JOIN session_collaboration_messages m ON m.message_id=d.message_id
      LEFT JOIN session_collaboration_batch_items i ON i.delivery_id=d.delivery_id
      LEFT JOIN session_collaboration_batches b ON b.batch_id=i.batch_id
      LEFT JOIN agent_operations op ON op.operation_id=mm.operation_id
      LEFT JOIN agent_operations cop ON cop.operation_id=b.operation_id
      LEFT JOIN session_turns adopted ON adopted.session_id=mm.adopted_provider_session_id
        AND adopted.binding_id=mm.adopted_binding_id AND adopted.turn_id=mm.adopted_turn_id
      LEFT JOIN message_deliveries external_delivery ON external_delivery.delivery_id=json_extract(op.source_json,'$.deliveryId')
      LEFT JOIN session_turns external_turn ON external_turn.session_id=external_delivery.session_id
        AND external_turn.binding_id=external_delivery.binding_id AND external_turn.turn_id=external_delivery.provider_turn_id`;
  }

export function createSessionMailboxRecords(store) {
  return {
    dispatchPage: options => readMailboxDispatchPage(store.db, options),
    messageDetail(messageId, id) {
      return store.selectOne(`${mailboxProjection(true)} WHERE mm.message_id=? AND mm.recipient_session_id=?`, [messageId, id]);
    },

    listMessages(recipientId, filter, sourceType, beforeCursor, limit) {
    const where = ["mm.recipient_session_id=?"], args = [recipientId];
    if (sourceType) { where.push("mm.source_type=?"); args.push(sourceType); }
    if (beforeCursor) { where.push("mm.sequence < ?"); args.push(Number(beforeCursor)); }
    if (filter === "pending") where.push("mm.disposition='pending' AND COALESCE(d.status,'pending') IN ('pending','queued') AND (op.status IS NULL OR op.status='queued') AND (mm.intent IN ('action_required','response_required','notification') OR mm.manual_requested=1)");
    if (filter === "abnormal") where.push("(d.status='failed' OR b.status='unknown' OR op.status='failed' OR (op.status='cancelled' AND json_extract(op.source_json,'$.mailboxDispatchAttempted')=1))");
    return store.selectAll(`${mailboxProjection(false)} WHERE ${where.join(" AND ")} ORDER BY mm.sequence DESC LIMIT ?`, [...args, limit]);
    },

    settings(id) {
      return store.selectOne("SELECT paused FROM session_mailbox_settings WHERE recipient_session_id=?", [id]);
    },

    setPaused(recipientSessionId, paused, updatedAt) {
      return store.db.run(`INSERT INTO session_mailbox_settings(recipient_session_id,paused,updated_at) VALUES(?,?,?)
      ON CONFLICT(recipient_session_id) DO UPDATE SET paused=excluded.paused,updated_at=excluded.updated_at`, [recipientSessionId, paused, updatedAt]);
    },

    finalMessage(execution_session_id, turnId, execution_binding_id, bindingId) {
      return store.selectOne(`SELECT id FROM session_items WHERE session_id=? AND turn_id=?
        AND (? IS NULL OR binding_id=?) AND type NOT IN ('userMessage','automationEvent')
        ORDER BY created_at,id LIMIT 1`, [execution_session_id, turnId, execution_binding_id, bindingId]);
    },

    recipientMessage(id, messageId) {
      return store.selectOne("SELECT * FROM session_mailbox_messages WHERE recipient_session_id=? AND message_id=?", [id, messageId]);
    },

    pendingSummary(id) {
      return store.selectOne(`SELECT
      SUM(CASE WHEN mm.disposition='pending' AND (mm.intent IN ('action_required','response_required','notification') OR mm.manual_requested=1)
        AND COALESCE(d.status,'pending') IN ('pending','queued') AND (op.status IS NULL OR op.status='queued') THEN 1 ELSE 0 END) AS pending,
      SUM(CASE WHEN mm.read_at IS NULL THEN 1 ELSE 0 END) AS unread
      FROM session_mailbox_messages mm LEFT JOIN session_collaboration_deliveries d ON d.delivery_id=mm.channel_delivery_id
      LEFT JOIN agent_operations op ON op.operation_id=mm.operation_id WHERE mm.recipient_session_id=?`, [id]);
    },

    markRead(readAt, updatedAt, messageId) {
      return store.db.run("UPDATE session_mailbox_messages SET read_at=?,updated_at=? WHERE message_id=?", [readAt, updatedAt, messageId]);
    },

    pendingOperation(messageId) {
      return store.selectOne("SELECT 1 FROM session_mailbox_pending_operations WHERE message_id=?", [messageId]);
    },

    setOperation(operationId, messageId) {
      return store.db.run("UPDATE session_mailbox_messages SET operation_id=? WHERE message_id=?", [operationId, messageId]);
    },

    prioritizeOperation(updatedAt, operationId) {
      return store.db.run("UPDATE agent_operations SET priority=90,updated_at=? WHERE operation_id=?", [updatedAt, operationId]);
    },

    requestManual(updatedAt, messageId) {
      return store.db.run("UPDATE session_mailbox_messages SET manual_requested=1,priority=90,updated_at=? WHERE message_id=?", [updatedAt, messageId]);
    },

    ignore(updatedAt, messageId) {
      return store.db.run("UPDATE session_mailbox_messages SET disposition='ignored',updated_at=? WHERE message_id=?", [updatedAt, messageId]);
    },

    batchedDelivery(channel_delivery_id) {
      return store.selectOne("SELECT 1 FROM session_collaboration_batch_items WHERE delivery_id=?", [channel_delivery_id]);
    },

    deletedSession(sessionId) {
      return store.selectOne("SELECT deleted_at FROM sessions WHERE id=?", [sessionId]);
    },

    byId(messageId) {
      return store.selectOne("SELECT * FROM session_mailbox_messages WHERE message_id=?", [messageId]);
    },

    rebindDelivery({ legacySessionId, bindingId, routingVersion, providerId, providerSessionId, deliveryId }) {
      return store.db.run(`UPDATE message_deliveries SET session_id=?,binding_id=?,routing_version=?,provider_id=?,provider_session_id=?
          WHERE delivery_id=?`, [legacySessionId, bindingId, routingVersion, providerId, providerSessionId, deliveryId]);
    },

    rebindRecipient(logicalSessionId, auth, updatedAt, messageId) {
      return store.db.run("UPDATE session_mailbox_messages SET recipient_session_id=?,authorization_json=?,updated_at=? WHERE message_id=?", [logicalSessionId, auth, updatedAt, messageId]);
    },

    adopt({ turnId, bindingId, legacySessionId, readAt, updatedAt, messageId }) {
      return store.db.run(`UPDATE session_mailbox_messages SET disposition='adopted',adopted_turn_id=?,adopted_binding_id=?,adopted_provider_session_id=?,read_at=?,updated_at=? WHERE message_id=?`, [turnId, bindingId, legacySessionId, readAt, updatedAt, messageId]);
    },

    channelMessage(deliveryId) {
      return store.selectOne("SELECT * FROM session_mailbox_messages WHERE channel_delivery_id=?", [deliveryId]);
    },

    retryDelivery(updatedAt, deliveryId, messageId, sessionId) {
      return store.db.run(`UPDATE message_deliveries SET status='queued',last_error=NULL,updated_at=?
      WHERE delivery_id=? AND message_id=? AND session_id=? AND status='failed'
        AND attempt_count=0 AND last_attempt_at IS NULL AND provider_turn_id IS NULL AND provider_acknowledged_at IS NULL`, [updatedAt, deliveryId, messageId, sessionId]);
    },

    insertMessage({ messageId, recipientSessionId, sourceType, sourceId, body, intent, priority, authorizationJson, createdAt, updatedAt }) {
      store.db.run(`INSERT INTO session_mailbox_messages
        (message_id,recipient_session_id,source_type,source_id,body,intent,priority,authorization_json,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(message_id) DO NOTHING`, [messageId, recipientSessionId, sourceType, sourceId, body, intent, priority, authorizationJson, createdAt, updatedAt]);
      return store.db.getRowsModified();
    },

    stageOperation(messageId, descriptorJson) {
      return store.db.run("INSERT INTO session_mailbox_pending_operations(message_id,descriptor_json) VALUES(?,?)", [messageId, descriptorJson]);
    },

    pendingMessage(messageId) {
      return store.selectOne(`SELECT m.*,p.descriptor_json FROM session_mailbox_pending_operations p
      JOIN session_mailbox_messages m USING(message_id) WHERE p.message_id=?`, [messageId]);
    },

    clearPending(messageId) {
      return store.db.run("DELETE FROM session_mailbox_pending_operations WHERE message_id=?", [messageId]);
    },

    pendingPage(after, limit) {
      return store.selectAll(`SELECT rowid,message_id FROM session_mailbox_pending_operations
      WHERE rowid>? ORDER BY rowid LIMIT ?`, [after, limit]);
    },

    dispatchState(sourceType, sourceId, logicalSessionId, idempotencyKey) {
      return store.selectOne(`SELECT m.message_id,COALESCE(m.operation_id,
      json_extract(p.descriptor_json,'$.operationId')) AS operation_id FROM session_mailbox_messages m
      LEFT JOIN session_mailbox_pending_operations p USING(message_id)
      WHERE m.source_type=? AND m.source_id=? AND m.recipient_session_id=?
      AND json_extract(m.authorization_json,'$.idempotencyKey')=?`, [sourceType, sourceId, logicalSessionId, idempotencyKey]);
    },

    insertRecovered({ messageId, recipientSessionId, sourceType, sourceId, body, intent, authorizationJson, createdAt, updatedAt }) {
      return store.db.run(`INSERT INTO session_mailbox_messages
      (message_id,recipient_session_id,source_type,source_id,body,intent,authorization_json,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?)`, [messageId, recipientSessionId, sourceType, sourceId, body, intent, authorizationJson, createdAt, updatedAt]);
    },

    markAdopted(readAt, updatedAt, messageId) {
      return store.db.run("UPDATE session_mailbox_messages SET disposition='adopted',read_at=?,updated_at=? WHERE message_id=?", [readAt, updatedAt, messageId]);
    },

    pendingDispatches() {
      return store.selectAll(`SELECT operation_id FROM agent_operations WHERE status IN ('queued','running')
      AND json_extract(source_json,'$.type')='scheduled_session_task'
      AND json_extract(source_json,'$.mailboxMessageId') IS NULL`);
    },

    operationDisposition(operation_id) {
      return store.selectOne("SELECT disposition,recipient_session_id FROM session_mailbox_messages WHERE operation_id=?", [operation_id]);
    },

    adoptedOperations(logicalSessionId, turnId) {
      return store.selectAll(`SELECT operation_id FROM session_mailbox_messages
      WHERE recipient_session_id=? AND adopted_turn_id=? AND (source_type='automation'
        OR json_extract(authorization_json,'$.coordinationDispatchId') IS NOT NULL)`, [logicalSessionId, turnId]);
    }
  };
}
