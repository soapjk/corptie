export function createSessionChannelMailboxRecords(store) {
  return {
    eligibleDeliveries(recipientSessionId, barrier, deliveryId, sequence, limit) {
      return store.selectAll(`SELECT d.delivery_id, o.sequence FROM session_collaboration_deliveries d
      JOIN session_collaboration_messages m ON m.message_id=d.message_id
      JOIN session_collaboration_message_order o ON o.message_id=m.message_id
      LEFT JOIN session_collaboration_batch_items i ON i.delivery_id=d.delivery_id
      LEFT JOIN session_mailbox_messages mm ON mm.channel_delivery_id=d.delivery_id
      WHERE COALESCE(mm.disposition,'pending')='pending'
      AND (NOT EXISTS(SELECT 1 FROM session_mailbox_settings ms WHERE ms.recipient_session_id=m.recipient_session_id AND ms.paused=1) OR mm.manual_requested=1)
      AND m.recipient_session_id=?
      AND d.status IN ('pending','queued') AND i.delivery_id IS NULL
      ${barrier ? "AND (m.created_at < ? OR d.delivery_id=?)" : ""}
      ORDER BY (o.sequence >= ?) DESC, o.sequence LIMIT ?`, [recipientSessionId, ...(barrier ? [barrier, deliveryId] : []), sequence, limit]);
    },

    incompleteBatches() {
      return store.selectAll("SELECT * FROM session_collaboration_batches WHERE status IN ('prepared','dispatching')");
    },

    rejectedOutbox() {
      return store.selectAll(`SELECT b.batch_id, b.operation_id, e.outbox_id
        FROM event_outbox e JOIN session_collaboration_batches b
          ON b.batch_id=json_extract(e.payload_json,'$.input.batchId')
        JOIN agent_operations op ON op.operation_id=b.operation_id
        WHERE e.topic='coordination-effects:v1' AND e.event_type='channel.delivery'
          AND e.status='failed' AND e.last_error='MESSAGE_DELIVERY_NOT_FOUND'
          AND json_extract(e.payload_json,'$.phase')='unknown'
          AND json_extract(e.payload_json,'$.input.deliveryId')=op.channel_delivery_id
          AND json_extract(e.payload_json,'$.input.route.providerSessionId')=op.session_id
          AND json_extract(op.source_json,'$.batchId')=b.batch_id
          AND b.status='unknown' AND b.target_turn_id IS NULL
          AND op.status IN ('running','failed') AND op.target_turn_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM message_deliveries WHERE delivery_id=op.channel_delivery_id)
          AND NOT EXISTS (SELECT 1 FROM session_collaboration_batch_items i
            JOIN session_collaboration_deliveries d ON d.delivery_id=i.delivery_id
            WHERE i.batch_id=b.batch_id AND (d.target_turn_id IS NOT NULL OR d.status='delivered'))`);
    },

    markOutboxRejected(outbox_id) {
      return store.db.run(`UPDATE event_outbox SET payload_json=json_set(payload_json,'$.phase','rejected')
          WHERE outbox_id=?`, [outbox_id]);
    },

    markExecutionRejected(operation_id) {
      return store.db.run(`UPDATE agent_operations SET execution_evidence_json=json_set(
          COALESCE(execution_evidence_json,'{}'),'$.restartRecovery.state','not_sent'),
          source_json=json_remove(source_json,'$.dispatchBlock') WHERE operation_id=?`, [operation_id]);
    },

    unknownBatches() {
      return store.selectAll("SELECT * FROM session_collaboration_batches WHERE status='unknown' ORDER BY updated_at LIMIT 100");
    },

    deliveryHeads(maxAttempts, now, after, limit) {
      return store.selectAll(`WITH heads AS (
      SELECT d.delivery_id, o.sequence,
        ROW_NUMBER() OVER (PARTITION BY m.channel_id,m.sender_session_id,m.recipient_session_id,
          COALESCE(b.batch_id,'unbatched') ORDER BY COALESCE(mm.manual_requested,0) DESC,o.sequence) AS position
      FROM session_collaboration_deliveries d
      JOIN session_collaboration_messages m ON m.message_id=d.message_id
      JOIN session_collaboration_message_order o ON o.message_id=m.message_id
      LEFT JOIN session_collaboration_batch_items i ON i.delivery_id=d.delivery_id
      LEFT JOIN session_collaboration_batches b ON b.batch_id=i.batch_id
      LEFT JOIN session_mailbox_messages mm ON mm.channel_delivery_id=d.delivery_id
      WHERE (m.delivery_intent != 'acknowledgement' OR mm.manual_requested=1)
      AND COALESCE(mm.disposition,'pending')='pending' 
      AND d.status IN ('pending','queued','failed') AND d.attempt_count < ?
      AND (d.next_attempt_at IS NULL OR d.next_attempt_at <= ?)
      AND (b.batch_id IS NULL OR b.status='prepared')
    ) SELECT delivery_id, sequence FROM heads WHERE position=1 AND sequence>? ORDER BY sequence LIMIT ?`, [maxAttempts, now, after, limit]);
    },

    lastBatchTime(channelId, recipientSessionId) {
      return store.selectOne(`SELECT MAX(created_at) AS timestamp FROM session_collaboration_batches
      WHERE channel_id=? AND recipient_session_id=?`, [channelId, recipientSessionId]);
    },

    manualRequest(deliveryId) {
      return store.selectOne("SELECT manual_requested FROM session_mailbox_messages WHERE channel_delivery_id=?", [deliveryId]);
    },

    queuedOperation(sessionId, channelId, senderSessionId) {
      return store.selectOne(`SELECT operation_id FROM agent_operations
      WHERE session_id=? AND kind='collaboration' AND status='queued'
      AND json_extract(source_json,'$.type')='session_channel'
      AND json_extract(source_json,'$.channelId')=?
      AND json_extract(source_json,'$.senderSessionId')=?
      AND json_extract(source_json,'$.batchId') IS NULL ORDER BY created_at,operation_id LIMIT 1`, [sessionId, channelId, senderSessionId]);
    },

    batchForDelivery(deliveryId) {
      return store.selectOne(`SELECT b.* FROM session_collaboration_batches b
      JOIN session_collaboration_batch_items i ON i.batch_id=b.batch_id WHERE i.delivery_id=?`, [deliveryId]);
    },

    batchDeliveries(batchId) {
      return store.selectAll(`SELECT delivery_id FROM session_collaboration_batch_items
      WHERE batch_id=? ORDER BY batch_order`, [batchId]);
    },

    cutoff(operationId, candidateOperationId) {
      return store.selectOne(`SELECT MIN(created_at) AS cutoff FROM agent_operations
      WHERE session_id=(SELECT session_id FROM agent_operations WHERE operation_id=?)
      AND status='queued' AND kind!='collaboration'
      AND created_at >= (SELECT created_at FROM agent_operations WHERE operation_id=?)`, [operationId, candidateOperationId]);
    },

    messageOrder(messageId) {
      return store.selectOne("SELECT sequence FROM session_collaboration_message_order WHERE message_id=?", [messageId]);
    },

    insertBatch({ batchId, operationId, channelId, recipientSessionId, createdAt, updatedAt }) {
      return store.db.run(`INSERT INTO session_collaboration_batches
        (batch_id,operation_id,channel_id,recipient_session_id,status,created_at,updated_at)
        VALUES(?,?,?,?,'prepared',?,?)`, [batchId, operationId, channelId, recipientSessionId, createdAt, updatedAt]);
    },

    operationForDelivery(deliveryId) {
      return store.selectOne("SELECT operation_id FROM agent_operations WHERE channel_delivery_id=?", [deliveryId]);
    },

    insertBatchItem(batchId, deliveryId, batchOrder) {
      return store.db.run(`INSERT INTO session_collaboration_batch_items(batch_id,delivery_id,batch_order) VALUES(?,?,?)`, [batchId, deliveryId, batchOrder]);
    },

    mailboxMessage(id) {
      return store.selectOne("SELECT * FROM session_mailbox_messages WHERE message_id=?", [id]);
    },

    relatedMessages(recipientId, messageIds) {
      return store.selectAll(`SELECT mm.* FROM session_mailbox_messages mm
        JOIN agent_operations op ON op.operation_id=mm.operation_id
        WHERE mm.recipient_session_id=? AND mm.disposition='pending' AND op.status='queued'
        AND json_extract(mm.authorization_json,'$.purpose') IN ('parent_report','shadow_report')
        AND NOT EXISTS(SELECT 1 FROM agent_operations user_op WHERE user_op.session_id=op.session_id
          AND user_op.status='queued' AND user_op.kind='user'
          AND COALESCE(json_extract(user_op.source_json,'$.type'),'') NOT IN ('mailbox_event','scheduled_session_task'))
        ORDER BY mm.sequence LIMIT ?`, [recipientId, messageIds]);
    },

    updateBatch(status, turnId, error, timestamp, batchId) {
      return store.db.run(`UPDATE session_collaboration_batches SET status=?,target_turn_id=?,last_error=?,updated_at=?
        WHERE batch_id=?`, [status, turnId, error, timestamp, batchId]);
    },

    batchById(batchId) {
      return store.selectOne("SELECT * FROM session_collaboration_batches WHERE batch_id=?", [batchId]);
    },

    adoptMessages({ turnId, adoptedBindingId, legacySessionId, timestamp, updatedAt, message_id }) {
      return store.db.run(`UPDATE session_mailbox_messages SET disposition='adopted',adopted_turn_id=?,adopted_binding_id=?,adopted_provider_session_id=?,read_at=?,updated_at=? WHERE message_id=?`, [turnId, adoptedBindingId, legacySessionId, timestamp, updatedAt, message_id]);
    }
  };
}
