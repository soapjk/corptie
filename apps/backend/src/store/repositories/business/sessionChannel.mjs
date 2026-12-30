export function createSessionChannelRecords(store) {
  return {
    deliveriesForMessages(ids) {
      return store.selectAll(
      `SELECT d.*, i.batch_id, b.status AS batch_status, op.status AS execution_status,
        (SELECT COUNT(*) FROM session_collaboration_batch_items bi WHERE bi.batch_id=i.batch_id) AS message_count
       FROM session_collaboration_deliveries d
       LEFT JOIN session_collaboration_batch_items i ON i.delivery_id=d.delivery_id
       LEFT JOIN session_collaboration_batches b ON b.batch_id=i.batch_id
       LEFT JOIN agent_operations op ON op.operation_id=b.operation_id
       WHERE d.message_id IN (${ids.map(() => "?").join(",")})`, ids
    );
    },

    messagePage(channelId, cursor, ascending, limit) {
      return store.selectAll(
      `SELECT m.*, o.sequence FROM session_collaboration_messages m
       JOIN session_collaboration_message_order o ON o.message_id=m.message_id
       WHERE m.channel_id=? ${cursor ? `AND o.sequence ${ascending ? ">" : "<"} ?` : ""}
       ORDER BY o.sequence ${ascending ? "ASC" : "DESC"} LIMIT ?`,
      [channelId, ...(cursor ? [Number(cursor)] : []), limit]
    );
    },

    memberPage(id, after, limit) {
      return store.selectAll(
        `SELECT * FROM session_collaboration_channels
         WHERE (session_a_id=? OR session_b_id=?) AND channel_id>?
         ORDER BY channel_id ASC LIMIT ?`, [id, id, after ?? "", limit]
      );
    },

    channelsWithStatuses(statuses, limit) {
      const placeholders = statuses.map(() => "?").join(",");
      return store.selectAll(
      `SELECT * FROM session_collaboration_channels
       WHERE status IN (${placeholders})
       ORDER BY updated_at DESC LIMIT ?`,
      [...statuses, limit]
    );
    },

    requestReceipt(logicalSessionId, idempotencyKey) {
      return store.selectOne("SELECT * FROM session_collaboration_channel_requests WHERE requesting_session_id=? AND idempotency_key=?", [logicalSessionId, idempotencyKey]);
    },

    authorizationPolicy(requestId) {
      return store.selectOne("SELECT json_extract(evidence_json,'$.type') AS policy FROM session_collaboration_channel_authorizations WHERE request_id=? AND json_extract(evidence_json,'$.type') IN ('direct_session','parent_child_policy','first_message_confirmation_disabled')", [requestId]);
    },

    insertRequest({ requestId, requestingSessionId, requestedRecipientSessionId, requestJson, idempotencyKey, createdAt }) {
      return store.db.run(`INSERT INTO session_collaboration_channel_requests (
         request_id, channel_id, requesting_session_id, requested_recipient_session_id,
         request_json, status, idempotency_key, first_message_id, failure_json, created_at, resolved_at
       ) VALUES (?, NULL, ?, ?, ?, 'pending', ?, NULL, NULL, ?, NULL)`, [requestId, requestingSessionId, requestedRecipientSessionId, requestJson, idempotencyKey, createdAt]);
    },

    revokedPair(a, b) {
      return store.selectOne("SELECT 1 FROM session_collaboration_channels WHERE session_a_id=? AND session_b_id=? AND status='revoked'", [a, b]);
    },

    requestById(requestId) {
      return store.selectOne("SELECT * FROM session_collaboration_channel_requests WHERE request_id=?", [requestId]);
    },

    pendingRequestRoutes() {
      return store.selectAll(`SELECT request_id AS requestId, requesting_session_id AS requestingSessionId,
        created_at AS createdAt FROM session_collaboration_channel_requests
        WHERE status='pending' ORDER BY created_at, rowid`);
    },

    pendingRequests(logicalSessionId) {
      return store.selectOne(`SELECT * FROM session_collaboration_channel_requests
       WHERE requesting_session_id=? AND status='pending'
       ORDER BY created_at DESC LIMIT 1`, [logicalSessionId]);
    },

    insertChannel({ channelId, sessionAId, sessionBId, requestedBySessionId, authorizedAt, createdAt, updatedAt }) {
      return store.db.run(`INSERT INTO session_collaboration_channels (
             channel_id, session_a_id, session_b_id, status, requested_by_session_id,
             authorized_at, revoked_at, revocation_reason, resource_version, created_at, updated_at
           ) VALUES (?, ?, ?, 'active', ?, ?, NULL, NULL, 1, ?, ?)`, [channelId, sessionAId, sessionBId, requestedBySessionId, authorizedAt, createdAt, updatedAt]);
    },

    insertAuthorization({ authorizationId, requestId, channelId, requestingSessionId, evidenceJson, decidedAt }) {
      return store.db.run(`INSERT INTO session_collaboration_channel_authorizations (
           authorization_id, request_id, channel_id, requesting_session_id, decision, evidence_json, decided_at
         ) VALUES (?, ?, ?, ?, 'confirmed', ?, ?)`, [authorizationId, requestId, channelId, requestingSessionId, evidenceJson, decidedAt]);
    },

    acceptRequest(channelId, logicalSessionId, messageId, timestamp, requestId) {
      return store.db.run(`UPDATE session_collaboration_channel_requests
         SET channel_id=?, requested_recipient_session_id=?, status='confirmed',
             first_message_id=?, resolved_at=?, failure_json=NULL WHERE request_id=? AND status='pending'`, [channelId, logicalSessionId, messageId, timestamp, requestId]);
    },

    rejectRequest(failure, resolvedAt, requestId) {
      return store.db.run(`UPDATE session_collaboration_channel_requests
         SET status='rejected', failure_json=?, resolved_at=? WHERE request_id=? AND status='pending'`, [failure, resolvedAt, requestId]);
    },

    recordRejectedAuthorization(authorizationId, requestId, requestingSessionId, evidenceJson, decidedAt) {
      return store.db.run(`INSERT INTO session_collaboration_channel_authorizations (
           authorization_id, request_id, channel_id, requesting_session_id, decision, evidence_json, decided_at
         ) VALUES (?, ?, NULL, ?, 'rejected', ?, ?)`, [authorizationId, requestId, requestingSessionId, evidenceJson, decidedAt]);
    },

    failRequest(failure, resolvedAt, requestId) {
      return store.db.run(`UPDATE session_collaboration_channel_requests
       SET status='failed', failure_json=?, resolved_at=? WHERE request_id=? AND status='pending'`, [failure, resolvedAt, requestId]);
    },

    activeChannel(sessionAId, sessionBId) {
      return store.selectOne(`SELECT * FROM session_collaboration_channels
       WHERE session_a_id=? AND session_b_id=? AND status='active'`, [sessionAId, sessionBId]);
    },

    channelForPair(sessionAId, sessionBId) {
      return store.selectOne("SELECT channel_id FROM session_collaboration_channels WHERE session_a_id=? AND session_b_id=? LIMIT 1", [sessionAId, sessionBId]);
    },

    channelById(channelId) {
      return store.selectOne("SELECT * FROM session_collaboration_channels WHERE channel_id=?", [channelId]);
    },

    messageReceipt(sessionId, key) {
      return store.selectOne("SELECT * FROM session_collaboration_messages WHERE sender_session_id=? AND idempotency_key=?", [sessionId, key]);
    },

    messageCount(channelId) {
      return store.selectOne(`SELECT COUNT(*) AS count FROM session_collaboration_deliveries d
       JOIN session_collaboration_messages m ON m.message_id=d.message_id
       WHERE m.channel_id=? AND d.status IN ('pending','queued')
       AND m.delivery_intent NOT IN ('notification','acknowledgement')`, [channelId]);
    },

    revoke(revokedAt, reason, updatedAt, channelId) {
      return store.db.run(`UPDATE session_collaboration_channels SET status='revoked', revoked_at=?,
         revocation_reason=?, resource_version=resource_version+1, updated_at=? WHERE channel_id=?`, [revokedAt, reason, updatedAt, channelId]);
    },

    recordRevokedAuthorization({ authorizationId, requestId, channelId, requestingSessionId, evidenceJson, decidedAt }) {
      return store.db.run(`INSERT INTO session_collaboration_channel_authorizations (
           authorization_id, request_id, channel_id, requesting_session_id, decision, evidence_json, decided_at
         ) VALUES (?, ?, ?, ?, 'revoked', ?, ?)`, [authorizationId, requestId, channelId, requestingSessionId, evidenceJson, decidedAt]);
    },

    latestRequest(channelId) {
      return store.selectOne("SELECT request_id FROM session_collaboration_channel_requests WHERE channel_id=? ORDER BY resolved_at ASC LIMIT 1", [channelId]);
    },

    pendingDeliveries(now, limit) {
      return store.selectAll(`SELECT * FROM session_collaboration_deliveries
       WHERE status='pending' AND attempt_count=0
         AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
       ORDER BY created_at ASC LIMIT ?`, [now, limit]);
    },

    queuedDeliveries(limit) {
      return store.selectAll("SELECT * FROM session_collaboration_deliveries WHERE status='queued' ORDER BY created_at ASC LIMIT ?", [limit]);
    },

    deliveryState(deliveryId) {
      return store.selectOne(`SELECT d.*, i.batch_id, b.status AS batch_status, op.status AS execution_status,
        (SELECT COUNT(*) FROM session_collaboration_batch_items bi WHERE bi.batch_id=i.batch_id) AS message_count
       FROM session_collaboration_deliveries d
       LEFT JOIN session_collaboration_batch_items i ON i.delivery_id=d.delivery_id
       LEFT JOIN session_collaboration_batches b ON b.batch_id=i.batch_id
       LEFT JOIN agent_operations op ON op.operation_id=b.operation_id WHERE d.delivery_id=?`, [deliveryId]);
    },

    deliveryForMessage(messageId) {
      return store.selectOne("SELECT * FROM session_collaboration_deliveries WHERE message_id=?", [messageId]);
    },

    updateDelivery({ status, attemptCount, nextAttemptAt, deliveredAt, targetTurnId, lastError, updatedAt, deliveryId }) {
      return store.db.run(`UPDATE session_collaboration_deliveries SET status=?, attempt_count=?, next_attempt_at=?,
       delivered_at=?, target_turn_id=?, last_error=?, updated_at=? WHERE delivery_id=?`, [status, attemptCount, nextAttemptAt, deliveredAt, targetTurnId, lastError, updatedAt, deliveryId]);
    },

    claimDelivery(now, deliveryId) {
      store.db.run(`UPDATE session_collaboration_deliveries SET status='delivering', updated_at=?
       WHERE delivery_id=? AND status IN ('pending', 'queued') AND attempt_count=0`, [now, deliveryId]);
      return store.db.getRowsModified();
    },

    deliveryRoute(deliveryId) {
      return store.selectOne(`SELECT d.*, m.channel_id, m.sender_session_id, m.recipient_session_id AS message_recipient_session_id,
              m.delivery_intent, m.message_kind, m.body, m.in_reply_to_message_id, m.resource_context_json,
              m.sender_operation_id,m.sender_turn_id,m.sender_provider_session_id,m.sender_binding_id,
              m.idempotency_key, m.created_at AS message_created_at,
              c.session_a_id, c.session_b_id, c.status AS channel_status,
              c.requested_by_session_id, c.authorized_at, c.resource_version
       FROM session_collaboration_deliveries d
       JOIN session_collaboration_messages m ON m.message_id=d.message_id
       JOIN session_collaboration_channels c ON c.channel_id=m.channel_id
       WHERE d.delivery_id=?`, [deliveryId]);
    },

    finalMessages(message_recipient_session_id, sender_provider_session_id, sender_turn_id, message_id) {
      return store.selectAll(`SELECT r.execution_session_id AS sessionId,r.turn_id AS turnId,
        r.final_message_id AS messageId,i.text FROM coordination_result_receipts r
        JOIN session_items i ON i.session_id=r.execution_session_id AND i.id=r.final_message_id AND i.turn_id=r.turn_id
        WHERE r.recipient_session_id=? AND r.execution_session_id=? AND r.turn_id=? AND r.channel_message_id=? LIMIT 8`, [message_recipient_session_id, sender_provider_session_id, sender_turn_id, message_id]);
    },

    channelForMessage(inReplyToMessageId) {
      return store.selectOne("SELECT channel_id FROM session_collaboration_messages WHERE message_id=?", [inReplyToMessageId]);
    },

    insertMessage({ messageId, channelId, senderSessionId, recipientSessionId, messageKind, deliveryIntent, body, inReplyToMessageId, resourceContextJson, idempotencyKey, createdAt }) {
      return store.db.run(`INSERT INTO session_collaboration_messages (
         message_id, channel_id, sender_session_id, recipient_session_id, message_kind, delivery_intent,
         body, in_reply_to_message_id, resource_context_json, idempotency_key, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [messageId, channelId, senderSessionId, recipientSessionId, messageKind, deliveryIntent, body, inReplyToMessageId, resourceContextJson, idempotencyKey, createdAt]);
    },

    attachSenderOperation(senderOperationId, senderTurnId, legacySessionId, senderBindingId, messageId) {
      return store.db.run(`UPDATE session_collaboration_messages SET sender_operation_id=?,sender_turn_id=?,
      sender_provider_session_id=?,sender_binding_id=? WHERE message_id=?`, [senderOperationId, senderTurnId, legacySessionId, senderBindingId, messageId]);
    },

    insertDelivery(deliveryId, messageId, recipientSessionId, createdAt, updatedAt) {
      return store.db.run(`INSERT INTO session_collaboration_deliveries (
         delivery_id, message_id, recipient_session_id, status, attempt_count,
         next_attempt_at, delivered_at, target_turn_id, last_error, created_at, updated_at
       ) VALUES (?, ?, ?, 'pending', 0, NULL, NULL, NULL, NULL, ?, ?)`, [deliveryId, messageId, recipientSessionId, createdAt, updatedAt]);
    },

    markDelivered(timestamp, updatedAt, deliveryId) {
      return store.db.run("UPDATE session_collaboration_deliveries SET status='delivered',delivered_at=?,updated_at=? WHERE delivery_id=?", [timestamp, updatedAt, deliveryId]);
    },

    markAdopted(timestamp, updatedAt, deliveryId) {
      return store.db.run("UPDATE session_mailbox_messages SET disposition='adopted',read_at=?,updated_at=? WHERE channel_delivery_id=?", [timestamp, updatedAt, deliveryId]);
    },

    markRead(timestamp, updatedAt, channelId, messageId) {
      return store.db.run("UPDATE session_mailbox_messages SET read_at=?,updated_at=? WHERE source_type='channel' AND source_id=? AND message_id=?", [timestamp, updatedAt, channelId, messageId]);
    },

    updateChannelTime(timestamp, channelId) {
      return store.db.run("UPDATE session_collaboration_channels SET updated_at=? WHERE channel_id=?", [timestamp, channelId]);
    },

    messageById(messageId) {
      return store.selectOne("SELECT * FROM session_collaboration_messages WHERE message_id=?", [messageId]);
    }
  };
}
