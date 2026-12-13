import { refreshMessageContribution } from "../quickMessageIndex.mjs";
import { createdAtFromOrNow } from "../../utils/timestamps.mjs";
import { parseJson } from "../storedJson.mjs";
import { requiredText } from "../validation.mjs";

const terminalStatuses = new Set(["completed", "failed", "cancelled"]);

export class MessageDeliveryRepository {
  constructor({ getDatabase, selectAll, selectOne, runInTransaction, notifyTimelineDirty }) {
    this.getDatabase = getDatabase;
    this.selectAll = selectAll;
    this.selectOne = selectOne;
    this.runInTransaction = runInTransaction;
    this.notifyTimelineDirty = notifyTimelineDirty;
  }

  get db() {
    return this.getDatabase();
  }

  getMessageDelivery(deliveryId) {
    const row = this.selectOne("SELECT * FROM message_deliveries WHERE delivery_id = ?", [deliveryId]);
    return row ? messageDeliveryFromRow(row) : null;
  }

  getMessageDeliveryForMessage(messageId) {
    const row = this.selectOne("SELECT * FROM message_deliveries WHERE message_id = ?", [messageId]);
    return row ? messageDeliveryFromRow(row) : null;
  }

  getMessageDeliveryForProviderTurn(sessionId, bindingId, providerTurnId) {
    if (!providerTurnId) return null;
    const row = this.selectOne(
      `SELECT * FROM message_deliveries
       WHERE session_id = ? AND binding_id = ? AND provider_turn_id = ?
       ORDER BY created_at DESC LIMIT 1`,
      [sessionId, bindingId, providerTurnId]
    );
    return row ? messageDeliveryFromRow(row) : null;
  }

  claimDispatchingMessageDeliveryForProviderTurn(
    sessionId,
    bindingId,
    providerTurnId,
    acknowledgedAt = createdAtFromOrNow()
  ) {
    if (!providerTurnId) return null;
    const existing = this.getMessageDeliveryForProviderTurn(sessionId, bindingId, providerTurnId);
    if (existing) return existing;
    const candidates = this.selectAll(
      `SELECT * FROM message_deliveries
       WHERE session_id = ? AND binding_id = ?
         AND provider_turn_id IS NULL AND pending_provider_turn_id IS NULL AND (
           status = 'dispatching'
           OR status = 'failed' AND (
             last_error IS NULL OR last_error = ''
             OR instr(last_error,'PROVIDER_RECEIPT_MISSING') > 0
             OR instr(last_error,'transport closed') > 0
             OR instr(last_error,'unconfirmed after application restart') > 0
           ))
       ORDER BY last_attempt_at ASC, created_at ASC, delivery_id ASC
       LIMIT 2`,
      [sessionId, bindingId]
    );
    if (candidates.length === 0) return null;
    if (candidates.length > 1) {
      const error = new Error("More than one dispatching Delivery can claim the Provider Turn.");
      error.code = "MESSAGE_DELIVERY_CORRELATION_AMBIGUOUS";
      throw error;
    }
    const delivery = messageDeliveryFromRow(candidates[0]);
    return this.updateMessageDelivery(delivery.deliveryId, {
      status: "processing",
      providerTurnId,
      providerAcknowledgedAt: acknowledgedAt,
      lastError: null,
      updatedAt: acknowledgedAt
    }, { receiptReconciliation: true });
  }

  insertUserMessageDelivery({ deliveryId, messageId, sessionId, binding, source, createdAt, dispatchStartedAt = null }) {
    this.db.run(
      `INSERT OR IGNORE INTO message_deliveries (
        delivery_id, message_id, session_id, binding_id, routing_version,
        provider_id, provider_session_id, status, attempt_count, last_attempt_at, source_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        deliveryId,
        messageId,
        sessionId,
        binding.bindingId,
        binding.routingVersion,
        binding.providerId,
        binding.providerSessionId,
        dispatchStartedAt ? "dispatching" : "queued",
        dispatchStartedAt ? 1 : 0,
        dispatchStartedAt,
        JSON.stringify(source),
        createdAt,
        createdAt
      ]
    );
    const inserted = this.db.getRowsModified() > 0;
    const existing = this.getMessageDelivery(deliveryId)
      ?? this.getMessageDeliveryForMessage(messageId);
    if (!existing) throw new Error("Message Delivery could not be persisted.");
    if (!inserted && (existing.sessionId !== sessionId || existing.messageId !== messageId)) {
      const error = new Error("Message Delivery idempotency key conflicts with another message.");
      error.code = "MESSAGE_DELIVERY_CONFLICT";
      throw error;
    }
    return { inserted, delivery: existing };
  }

  updateMessageDelivery(deliveryId, patch = {}, options = {}) {
    return this.runInTransaction(() => {
      const current = this.getMessageDelivery(deliveryId);
      if (!current) return null;
      // A late Provider Turn can reconcile a receipt-missing `failed` Delivery
      // into `processing` -- that is the original message being settled, not a
      // retry. Only the explicit claim path opts into this; ordinary callers
      // still cannot reopen a terminal Delivery.
      const receiptReconciliation = options.receiptReconciliation === true
        && current.status === "failed" && !current.providerTurnId && patch.status === "processing" && patch.providerTurnId;
      // Late lifecycle items and command acknowledgements may supplement the
      // correlation, but cannot reopen a settled Delivery or erase its failure.
      const manualRetry = options.manualBindingRetry === true && current.status === "failed" && patch.status === "queued"
        && !current.providerTurnId && !current.providerAcknowledgedAt;
      if (terminalStatuses.has(current.status) && !receiptReconciliation && !manualRetry) {
        patch = { ...patch, status: current.status, lastError: current.lastError,
          attemptCount: current.attemptCount, lastAttemptAt: current.lastAttemptAt,
          providerTurnId: current.providerTurnId ?? patch.providerTurnId ?? null,
          providerAcknowledgedAt: current.providerAcknowledgedAt ?? patch.providerAcknowledgedAt ?? null };
      }
      const value = (key, fallback) => Object.hasOwn(patch, key) ? patch[key] : fallback;
      const status = value("status", current.status);
      if (["status", "attemptCount", "providerTurnId", "lastAttemptAt", "providerAcknowledgedAt", "lastError"]
        .every(key => value(key, current[key]) === current[key]) && !this.selectOne(`SELECT 1 FROM session_items
          WHERE session_id=? AND id=? AND json_valid(raw_metadata_json)
            AND json_extract(raw_metadata_json,'$.executionBlock.code') IN ('PROCESS_RESTART_DELIVERY_UNKNOWN','PROVIDER_RECEIPT_PENDING_AFTER_RESTART','PROVIDER_RECEIPT_PENDING','RECEIPT_WAIT_ENDED')`,
          [current.sessionId, current.messageId])) return current;
      const updatedAt = value("updatedAt", createdAtFromOrNow());
      this.db.run(
        `UPDATE message_deliveries SET
          status = ?, attempt_count = ?, provider_turn_id = ?, last_attempt_at = ?,
          provider_acknowledged_at = ?, last_error = ?, updated_at = ?,
          pending_provider_turn_id = CASE WHEN ? IS NULL THEN pending_provider_turn_id ELSE NULL END
         WHERE delivery_id = ?`,
        [
          status,
          value("attemptCount", current.attemptCount),
          value("providerTurnId", current.providerTurnId),
          value("lastAttemptAt", current.lastAttemptAt),
          value("providerAcknowledgedAt", current.providerAcknowledgedAt),
          value("lastError", current.lastError),
          updatedAt,
          value("providerTurnId", current.providerTurnId),
          deliveryId
        ]
      );
      const messageStatus = status;
      this.db.run(
        `UPDATE session_items SET
           status = ?,
           queue_visibility = CASE WHEN queue_visibility=1 AND ? IN ('failed','unknown','accepted','completed','dispatching')
             THEN 0 ELSE queue_visibility END,
           turn_id = COALESCE(?, turn_id)
         WHERE session_id = ? AND id = ?
           AND (status IS NOT ? OR (? IS NOT NULL AND turn_id IS NOT ?))`,
        [
          messageStatus, messageStatus,
          value("providerTurnId", current.providerTurnId),
          current.sessionId,
          current.messageId,
          messageStatus,
          value("providerTurnId", current.providerTurnId),
          value("providerTurnId", current.providerTurnId)
        ]
      );
      const itemChanged = this.db.getRowsModified() > 0;
      // A late Provider fact resolves the restart-only waiting projection. Do
      // not retain its stale label after the authoritative delivery advances.
      let recoveryProjectionChanged = false;
      this.db.run(`UPDATE session_items SET raw_metadata_json=json_set(raw_metadata_json,
          '$.userMessageStatus', ?, '$.processingError', ?, '$.executionBlock', NULL), turn_status=?
        WHERE session_id=? AND id=? AND json_valid(raw_metadata_json)
          AND json_extract(raw_metadata_json,'$.executionBlock.code') IN ('PROCESS_RESTART_DELIVERY_UNKNOWN','PROVIDER_RECEIPT_PENDING_AFTER_RESTART','PROVIDER_RECEIPT_PENDING','RECEIPT_WAIT_ENDED')`,
      [messageStatus, value("lastError", current.lastError), messageStatus, current.sessionId, current.messageId]);
      recoveryProjectionChanged = this.db.getRowsModified() > 0;
      if (itemChanged || recoveryProjectionChanged) refreshMessageContribution(this.db, current.sessionId, current.messageId);
      if (itemChanged || recoveryProjectionChanged) this.notifyTimelineDirty(current.sessionId, {
        quickMessagesChanged: ["failed", "cancelled"].includes(current.status) !== ["failed", "cancelled"].includes(status)
      });
      return this.getMessageDelivery(deliveryId);
    });
  }

  settleMessageDeliveryFromTurn(deliveryId) {
    return this.runInTransaction(() => {
      const delivery = this.getMessageDelivery(deliveryId);
      if (!delivery?.providerTurnId) return delivery;
      const turn = this.selectOne(`SELECT execution_status, failure_json FROM session_turns
        WHERE session_id=? AND binding_id=? AND turn_id=?`,
      [delivery.sessionId, delivery.bindingId, delivery.providerTurnId]);
      if (!terminalStatuses.has(turn?.execution_status)) return delivery;
      return this.updateMessageDelivery(deliveryId, {
        status: turn.execution_status,
        lastError: turn.execution_status === "failed"
          ? parseJson(turn.failure_json, {})?.message ?? "Provider turn failed." : null
      });
    });
  }

  rerouteUnsentMessageDelivery(deliveryId, binding) {
    return this.runInTransaction(() => {
      const current = this.getMessageDelivery(deliveryId);
      if (!current) return null;
      if (current.status !== "queued" || current.attemptCount || current.lastAttemptAt
        || current.providerTurnId
        || current.providerAcknowledgedAt) {
        const error = new Error(`Message Delivery ${deliveryId} is no longer safe to reroute.`);
        error.code = "MESSAGE_DELIVERY_REROUTE_UNSAFE";
        throw error;
      }
      const bindingId = requiredText(binding?.bindingId, "binding.bindingId");
      const providerId = requiredText(binding?.providerId, "binding.providerId");
      const providerSessionId = requiredText(binding?.providerSessionId, "binding.providerSessionId");
      const routingVersion = Number(binding?.routingVersion);
      if (!Number.isInteger(routingVersion) || routingVersion < 1) {
        throw new TypeError("binding.routingVersion must be a positive integer.");
      }
      const updatedAt = createdAtFromOrNow();
      this.db.run(
        `UPDATE message_deliveries SET
           binding_id = ?, routing_version = ?, provider_id = ?, provider_session_id = ?, updated_at = ?
         WHERE delivery_id = ?`,
        [bindingId, routingVersion, providerId, providerSessionId, updatedAt, deliveryId]
      );
      return this.getMessageDelivery(deliveryId);
    });
  }
}

function messageDeliveryFromRow(row) {
  return {
    deliveryId: row.delivery_id,
    messageId: row.message_id,
    sessionId: row.session_id,
    bindingId: row.binding_id,
    routingVersion: Number(row.routing_version),
    providerId: row.provider_id,
    providerSessionId: row.provider_session_id,
    status: row.status,
    attemptCount: Number(row.attempt_count ?? 0),
    providerTurnId: row.provider_turn_id ?? null,
    ...(row.pending_provider_turn_id && { pendingProviderTurnId: row.pending_provider_turn_id }),
    lastAttemptAt: row.last_attempt_at ?? null,
    providerAcknowledgedAt: row.provider_acknowledged_at ?? null,
    lastError: row.last_error ?? null,
    source: parseJson(row.source_json, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}
