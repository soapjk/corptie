import { readMessageInteractions, saveMessageInteraction, prepareInteractionSubmission } from "./messageInteractionState.mjs";
import { awaitingDispatchReceipt } from "../utils/dispatchDecision.mjs";
import { queueBlock, startQueueMessage } from "./messageQueue.mjs";
import { pinnedMessageGuard } from "./storeUserMessageDelivery.mjs";
import { stageDispatchAudits } from "./dispatchMemoryAudit.mjs";
import { withSubmittedUserInputAnswers } from "../application/interactionInput.mjs";
import { isDecisionItemType } from "../domain/timelineItemContract.mjs";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { sessionSyncRequestId } from "../contracts/sessionSyncWire.mjs";
import { parseJson } from "./storedJson.mjs";
import { sessionHasActiveRun } from "../utils/sessionPresentation.mjs";
import { isUserConversation } from "../application/conversationMessage.mjs";
import { voiceLabel } from "../application/voiceClip.mjs";
// Live dispatch already has a claim. Archive state belongs to this Session.
function liveDispatchSession(store, sessionId) {
  return store.selectOne(`SELECT s.status, (s.archived OR COALESCE(t.archived,0)) AS archived, t.deletion_status IS NOT NULL AS deleting
    FROM sessions s LEFT JOIN logical_sessions t ON t.legacy_session_id=s.id AND t.session_kind='worker'
    AND t.project_id=s.project_id WHERE s.id=? AND s.deleted_at IS NULL AND t.deleted_at IS NULL
    AND (s.session_kind IS NOT 'worker' OR t.logical_session_id IS NOT NULL)`, [sessionId]);
}

export function sessionDispatchBusy(store, session, sessionId, deliveryId) {
  return sessionHasActiveRun(session) || store.hasUnsettledSessionTurn(sessionId)
    || Boolean(store.selectOne(`SELECT delivery_id FROM message_deliveries
      WHERE session_id = ? AND delivery_id IS NOT ?
        AND status IN ('dispatching', 'accepted', 'processing') LIMIT 1`, [sessionId, deliveryId]));
}

const provenTurns = new Set(["running", "blocked", "completed", "failed", "cancelled"]);
const fail = (code, message = code, statusCode = 409) => { throw Object.assign(new Error(message), { code, statusCode }); };

// Older releases created a synthetic failed Turn on timeout. Only a receipt
// naming the original delivery AND a real terminal Turn on its exact route can
// supersede it. Never pair a failed message with the next reply by time.
function reconcileLegacyTimeout(store, delivery, task, reference, turn) {
  const {sessionId, bindingId, deliveryId, messageId, routingVersion} = delivery;
  const placeholder = store.getSessionTurn(sessionId, bindingId, `delivery:${deliveryId}`);
  if (!["completed", "failed", "cancelled"].includes(turn?.execution_status)
      || turn.routing_version !== routingVersion || turn.turn_id === placeholder?.turn_id
      || ["sessionId", "bindingId", "routingVersion", "providerId", "providerSessionId"].some(key => reference[key] !== delivery[key])
      || delivery.attemptCount !== 1 || delivery.providerAcknowledgedAt || delivery.pendingProviderTurnId
      || task?.sessionId !== sessionId || task.operationId !== messageId || task.source?.deliveryId !== deliveryId
      || task.status !== "failed" || task.targetTurnId || !task.lastError?.startsWith("PROVIDER_DISPATCH_TIMEOUT:")
      || placeholder?.execution_status !== "failed" || placeholder.routing_version !== routingVersion
      || placeholder.native_turn_id || placeholder.final_item_id
      || parseJson(placeholder.failure_json, {})?.code !== "PROVIDER_DISPATCH_TIMEOUT"
      || store.getMessageDeliveryForProviderTurn(sessionId, bindingId, turn.turn_id) || store.getAgentTaskForTurn(sessionId, turn.turn_id)
      || store.selectOne("SELECT 1 FROM message_deliveries WHERE session_id=? AND binding_id=? AND pending_provider_turn_id=?",
        [sessionId, bindingId, turn.turn_id])) {
    fail("PROVIDER_SEND_RECEIPT_CORRELATION_CONFLICT");
  }
  store.db.run("DELETE FROM session_turns WHERE session_id=? AND binding_id=? AND turn_id=?",
    [sessionId, bindingId, placeholder.turn_id]);
  store.db.run(`UPDATE session_items SET turn_status=?, raw_metadata_json=json_set(
      json_remove(COALESCE(raw_metadata_json,'{}'),'$.dispatchFailure','$.processingError'),'$.userMessageStatus',?)
    WHERE session_id=? AND id=? AND turn_id=? AND type='userMessage'`,
    [turn.execution_status, turn.execution_status === "completed" ? "consumed" : turn.execution_status,
      sessionId, messageId, placeholder.turn_id]);
}

// Pure database handlers. Only the central database Worker invokes these in
// production; no Provider, filesystem, callback, event publication or scheduling
// is allowed here. The central executor owns their transaction and notifications.
export const messageDomainHandlers = Object.freeze({
  readMessageInteractions, saveMessageInteraction, prepareInteractionSubmission,
  transitionClientInteraction(store, sessionId, expected, next, answers) {
    if (!expected?.id || next?.id !== expected.id) fail("INVALID_INTERACTION");
    const current = store.getSessionItem(sessionId, expected.id);
    if (expected.type === "userInput") {
      if (current?.type !== "userInput" || current.status !== expected.status) return false;
      const item = answers ? withSubmittedUserInputAnswers(current, answers) : current;
      store.upsertTimelineItemProjection(sessionId, { ...item, status: next.status });
      return true;
    }
    // The worker read omits undefined presentation fields. Compare the actual
    // request inside the transaction, preserving all unrelated projection data.
    if (!isDecisionItemType(expected.type) || current?.type !== expected.type
        || current.status !== expected.status || current.bindingId !== expected.bindingId
        || current.turnId !== expected.turnId || current.title !== expected.title || current.text !== expected.text
        || current.rawMetadataJSON !== expected.rawMetadataJSON || !isDeepStrictEqual(current.options, expected.options)) return false;
    store.upsertTimelineItemProjection(sessionId, { ...current, status: next.status, rawMetadataJSON: next.rawMetadataJSON });
    return true;
  },
  initializeReliableMessageSchema(store) {
    store.db.run(`CREATE TABLE IF NOT EXISTS client_message_receipts (
      device_id TEXT NOT NULL, request_id TEXT NOT NULL, session_id TEXT NOT NULL,
      payload_hash TEXT NOT NULL, accepted_at TEXT NOT NULL, expires_at TEXT NOT NULL,
      PRIMARY KEY(device_id, request_id))`);
    store.db.run("CREATE INDEX IF NOT EXISTS client_message_receipts_expiry ON client_message_receipts(expires_at)");
    store.db.run(`CREATE INDEX IF NOT EXISTS idx_ended_receipt_wait ON agent_operations(session_id)
      WHERE status='failed' AND target_turn_id IS NULL AND json_extract(source_json,'$.dispatchBlock.code')='RECEIPT_WAIT_ENDED'`);
    store.db.run("CREATE INDEX IF NOT EXISTS idx_agent_operations_session_admission ON agent_operations(session_id, created_at)");
    store.db.run(`CREATE TABLE IF NOT EXISTS client_command_receipts (
      device_id TEXT NOT NULL, request_id TEXT NOT NULL, session_id TEXT NOT NULL,
      kind TEXT NOT NULL, payload_hash TEXT NOT NULL, status TEXT NOT NULL,
      error_code TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      result_json TEXT, detail_request_hash TEXT,
      PRIMARY KEY(device_id, request_id))`);
    const columns = store.selectAll("PRAGMA table_info(client_command_receipts)");
    for (const column of ["result_json", "detail_request_hash"]) {
      if (!columns.some(existing => existing.name === column)) {
        store.db.run(`ALTER TABLE client_command_receipts ADD COLUMN ${column} TEXT`);
      }
    }
    return { ready: true };
  },
  readClientCommandReceipt(store, principal, requestId) {
    return store.selectOne("SELECT * FROM client_command_receipts WHERE device_id=? AND request_id=?", [principal, requestId]);
  },
  claimClientCommandReceipt(store, {principal, requestId, sessionId, kind, fingerprint, requestHash = null, strictSessionScope = false}) {
    // The device creation adapter keeps its original request fingerprint. Store
    // only the command kind used by ownership recovery and device receipts.
    if (kind === "create_task") kind = "create_worker_session";
    const existing = messageDomainHandlers.readClientCommandReceipt(store, principal, requestId);
    if (existing) {
      if (strictSessionScope && existing.session_id !== sessionId) fail("COMMAND_NOT_FOUND", "Command not found.", 404);
      if (existing.kind !== kind || (requestHash ? existing.detail_request_hash !== requestHash : existing.payload_hash !== fingerprint)) fail("IDEMPOTENCY_CONFLICT");
      return { inserted: false };
    }
    if (store.selectOne("SELECT 1 FROM client_message_receipts WHERE device_id=? AND request_id=?", [principal, requestId])) fail("IDEMPOTENCY_CONFLICT");
    if (store.selectOne("SELECT COUNT(*) AS count FROM client_command_receipts").count >= 10000) fail("COMMAND_JOURNAL_FULL", "Command journal is full.", 503);
    const now = new Date().toISOString();
    store.db.run(`INSERT INTO client_command_receipts
      (device_id,request_id,session_id,kind,payload_hash,status,created_at,updated_at,detail_request_hash)
      VALUES (?,?,?,?,?,'dispatching',?,?,?)`, [principal, requestId, sessionId, kind, fingerprint, now, now, requestHash]);
    return { inserted: true };
  },
  settleClientCommandReceipt(store, principal, requestId, status, errorCode, result) {
    store.db.run(`UPDATE client_command_receipts SET status=?,error_code=?,updated_at=?,result_json=?
      WHERE device_id=? AND request_id=? AND (status='dispatching' OR (status='unknown' AND kind='send' AND ?='accepted'))`,
      [status, errorCode, new Date().toISOString(), result == null ? null : JSON.stringify(result), principal, requestId, status]);
    return { changed: store.db.getRowsModified() > 0 };
  },
  readReliableMessageIntent(store, deviceId, requestId, syncTarget = false, { reconcileCompleted = false } = {}) {
    const messageId = `client:${createHash("sha256").update(`${deviceId}:${requestId}`).digest("hex")}`;
    const record = syncTarget ? store.selectOne(`SELECT r.*, json_extract(op.source_json,'$.syncSessionId') AS syncSessionId,
        CASE WHEN op.status='failed' AND op.target_turn_id IS NULL
          AND json_extract(op.source_json,'$.dispatchBlock.code')='SESSION_BINDING_CHANGED'
          AND d.status='failed' AND d.provider_turn_id IS NULL AND d.provider_acknowledged_at IS NULL
          THEN d.updated_at END AS rejectedAt
      FROM client_message_receipts r LEFT JOIN agent_operations op ON op.operation_id=? AND op.session_id=r.session_id
      LEFT JOIN message_deliveries d ON d.message_id=op.operation_id AND d.session_id=op.session_id
      WHERE r.device_id=? AND r.request_id=?`, [messageId, deviceId, requestId])
      : store.selectOne("SELECT * FROM client_message_receipts WHERE device_id=? AND request_id=?", [deviceId, requestId]);
    const deleted = Boolean(record && store.selectOne("SELECT 1 FROM deleted_user_messages WHERE session_id=? AND message_id=?", [record.session_id, messageId]));
    const commandConflict = Boolean(store.selectOne("SELECT request_id FROM client_command_receipts WHERE device_id=? AND request_id=?", [deviceId, requestId]));
    // The receipt journal expires after seven days. A read-only sync lookup can
    // still prove acceptance from the exact device's completed delivery. Never
    // recreate a receipt row or extend the admission / manual retry window.
    if (syncTarget && reconcileCompleted && !record && !commandConflict) {
      const completed = store.selectOne(`SELECT op.created_at, json_extract(op.source_json,'$.syncSessionId') AS owner,
          json_extract(op.source_json,'$.syncCommandId') AS commandId
        FROM agent_operations op JOIN message_deliveries d ON d.message_id=op.operation_id AND d.session_id=op.session_id
        JOIN sessions s ON s.id=op.session_id AND s.deleted_at IS NULL AND s.status!='deleted'
        WHERE op.operation_id=? AND op.kind='user' AND op.status='completed' AND d.status='completed'
          AND d.provider_turn_id=op.target_turn_id AND json_extract(op.source_json,'$.messageId')=op.operation_id
          AND NOT COALESCE(json_extract(op.source_json,'$.deleted'),0)
          AND NOT EXISTS (SELECT 1 FROM deleted_user_messages x WHERE x.session_id=op.session_id AND x.message_id=op.operation_id)`,
        [messageId]);
      if (completed?.owner && completed.commandId && sessionSyncRequestId(completed.commandId) === requestId) {
        return { record, deleted, commandConflict, receipt: { schemaVersion: 1, requestId, sessionId: completed.owner,
          kind: "send", status: "accepted", errorCode: null, updatedAt: completed.created_at, messageId } };
      }
    }
    return { record, deleted, commandConflict, receipt: record ? {
      schemaVersion: 1, requestId, sessionId: record.syncSessionId ?? record.session_id, kind: "send", status: record.rejectedAt ? "rejected" : "accepted",
      errorCode: record.rejectedAt ? "SESSION_BINDING_CHANGED" : null, updatedAt: record.rejectedAt ?? record.accepted_at, messageId
    } : null };
  },
  pruneExpiredReliableMessageReceipts(store, cutoff) {
    store.db.run(`DELETE FROM client_message_receipts WHERE rowid IN
      (SELECT rowid FROM client_message_receipts WHERE expires_at < ? LIMIT 100)`, [cutoff]);
    return { removed: store.db.getRowsModified() };
  },
  admitUserMessage(store, input, { dispatchStartedAt = null } = {}, admitIdle = null) {
    if (!input || typeof input !== "object") fail("MESSAGE_INPUT_INVALID", "Message input is required.", 400);
    if (input.source?.clientReceipt) {
      const receipt = input.source.clientReceipt;
      const previous = messageDomainHandlers.readReliableMessageIntent(store, receipt.deviceId, receipt.requestId, Boolean(receipt.retryRejectedAt));
      if (previous.deleted) fail("MESSAGE_DELETED", "Message was deleted.", 410);
      if (previous.commandConflict || previous.record && (previous.record.payload_hash !== receipt.payloadHash
          || previous.record.session_id !== input.sessionId)) fail("IDEMPOTENCY_CONFLICT");
      if (previous.record) {
        // The transport fingerprint proves the original intent even if a retry
        // imported identical image bytes under another temporary managed path.
        const delivery = store.getMessageDeliveryForMessage(previous.receipt.messageId);
        const task = store.getAgentTask(previous.receipt.messageId);
        if (!delivery || !task) fail("MESSAGE_RECEIPT_INCONSISTENT", "Committed message receipt has no durable work.", 500);
        if (receipt.retryRejectedAt) {
          if (receipt.retryRejectedAt !== previous.record.rejectedAt || task.source?.deleted || task.source?.withdrawnMessage
              || delivery.bindingId !== input.binding.bindingId) fail("MESSAGE_RETRY_STATE_CHANGED");
          const route = input.binding?.logicalSessionId ? store.getLogicalSession(input.binding.logicalSessionId)
            : store.getLogicalSessionByLegacySessionId(input.sessionId);
          const owner = store.getSession(input.sessionId);
          if (!owner || owner.deleting || owner.archived || owner.deletedAt || route?.legacySessionId !== input.sessionId || route?.archived || route?.transitionState
              || route?.activeBinding?.state !== "active" || route.activeBinding.bindingId !== delivery.bindingId
              || route.activeBinding.routingVersion !== input.binding.routingVersion) fail("STALE_WORKSPACE_ROUTE");
          const images = task.source?.messageContent?.images;
          if (images?.some(image => image.referenceId)) {
            const pin = pinnedMessageGuard(store, input.sessionId, previous.receipt.messageId, input.binding, images);
            if (pin.deleted || pin.denied) fail("MESSAGE_IMAGE_UNAVAILABLE", "Attachment is unavailable.", 404);
          }
          const {dispatchBlock, liveDispatchReserved, runtimeDispatchAttempted, ...source} = task.source;
          const queued = store.updateAgentTask(task.operationId, {status:"queued", startedAt:null, completedAt:null, lastError:null, source});
          // This failure occurred before Provider submission. Release the old
          // dispatch claim so the ordinary dispatcher can claim this same row.
          const reopened = store.updateMessageDelivery(delivery.deliveryId,
            {status:"queued", attemptCount:0, lastAttemptAt:null, lastError:null}, {manualBindingRetry:true});
          if (isUserConversation(queued)) {
            store.db.run("UPDATE session_items SET queue_visibility=1 WHERE session_id=? AND id=? AND queue_visibility=0",
              [queued.sessionId, queued.operationId]);
            store.notifyTimelineDirty(queued.sessionId);
          }
          return {inserted:true, delivery:reopened, task:queued, outbox:null};
        }
        return { inserted: false, delivery, task, ...(input.source.syncCommandId ? {} : { message: store.getSessionItem(input.sessionId, previous.receipt.messageId) }), outbox: null };
      }
    }
    const session = dispatchStartedAt ? liveDispatchSession(store, input.sessionId) : store.getSession(input.sessionId);
    const route = input.binding?.logicalSessionId ? store.getLogicalSession(input.binding.logicalSessionId)
            : store.getLogicalSessionByLegacySessionId(input.sessionId);
    if (!session || session.deleting || route?.deleting || session.deletedAt || session.archived || session.status === "deleted") fail("SESSION_UNAVAILABLE");
    const recoveryAdmission = isUserConversation({ kind: "user", source: input.source });
    if (route?.legacySessionId !== input.sessionId || route?.archived || route?.activeBinding?.state !== "active"
        || ["bindingId", "routingVersion", "providerId", "providerSessionId"].some(key => route?.activeBinding?.[key] !== input.binding?.[key])
        || (route?.transitionState && !recoveryAdmission)) fail("STALE_WORKSPACE_ROUTE");
    const created = store.createUserMessageDelivery(input, { includeMessage: !input.source?.syncCommandId, dispatchStartedAt: dispatchStartedAt ?? (admitIdle?.(session, route) ? input.createdAt : null) });
    if (!input.source?.clientReceipt || !created.inserted || created.task.status === "running" || input.source.syncCommandId) return created;
    // The reliable sender receives its position at admission. Only active rows
    // for this Session can precede a direct user operation; parent reports run last.
    const slot = store.selectOne(`SELECT
      EXISTS(SELECT 1 FROM agent_operations WHERE session_id=? AND status='running') AS busy,
      1 + (SELECT count(*) FROM agent_operations WHERE session_id=? AND status='queued'
        AND (priority > ? OR (priority = ? AND (created_at, operation_id) < (?, ?)))
        AND json_extract(source_json, '$.coordinationPurpose') IS NOT 'parent_report') AS position`,
      [input.sessionId, input.sessionId, created.task.priority, created.task.priority, created.task.createdAt, created.task.operationId]);
    return { ...created, hasRunningTask: Boolean(slot.busy), queuePosition: slot.position };
  },
  stageActiveMessageAudits(store, { sessionId, deliveryId, startedAt, auditRecords }) {
    const session = store.getSession(sessionId);
    const delivery = store.getMessageDelivery(deliveryId);
    if (!session || session.deleting || session.archived || session.deletedAt || delivery?.sessionId !== sessionId
        || !delivery.attemptCount || delivery.lastAttemptAt !== startedAt) fail("MESSAGE_DELIVERY_CLOSED");
    stageDispatchAudits(store, auditRecords, session, delivery, startedAt);
    return true;
  },
  beginMessageDispatch(store, { sessionId, deliveryId, reference, startedAt, auditRecords, rerouteUnsent }) {
    const session = store.getSession(sessionId);
    if (!session || session.deleting || session.deletedAt || session.archived) return { allowed: false, code: "SESSION_UNAVAILABLE" };
    const route = store.getLogicalSessionByLegacySessionId(sessionId);
    if (!route?.activeBinding || route.archived || (route.activeBinding.state !== "active"
        || reference.bindingId && route.activeBinding.bindingId !== reference.bindingId
        || reference.routingVersion != null && route.activeBinding.routingVersion !== reference.routingVersion)) {
      return { allowed: false, code: "STALE_WORKSPACE_ROUTE" };
    }
    if (route.transitionState) return { allowed: false, code: "WORKSPACE_TRANSITION_IN_PROGRESS" };
    if (sessionDispatchBusy(store, session, sessionId, deliveryId)) {
      return { allowed: false, code: "SESSION_BUSY" };
    }
    let delivery = deliveryId ? store.getMessageDelivery(deliveryId) : null;
    if (rerouteUnsent && delivery?.bindingId && reference.bindingId && delivery.bindingId !== reference.bindingId) {
      if (delivery.sessionId !== sessionId || delivery.status !== "queued" || delivery.attemptCount !== 0
          || delivery.lastAttemptAt || delivery.providerAcknowledgedAt || delivery.providerTurnId) {
        return { allowed: false, code: "MESSAGE_DELIVERY_REROUTE_UNSAFE" };
      }
      delivery = store.rerouteUnsentMessageDelivery(deliveryId, reference);
    }
    if (deliveryId && !delivery) return { allowed: false, code: "MESSAGE_DELIVERY_NOT_FOUND" };
    if (delivery) {
      if (delivery.sessionId !== sessionId) return { allowed: false, code: "STALE_WORKSPACE_ROUTE" };
      const attempted = delivery.attemptCount || delivery.lastAttemptAt || delivery.providerTurnId || delivery.providerAcknowledgedAt;
      if (attempted || delivery.status !== "queued") {
        return { allowed: false, code: attempted ? "MESSAGE_DELIVERY_ALREADY_CLAIMED" : "MESSAGE_DELIVERY_CLOSED", delivery };
      }
      if (reference.bindingId && delivery.bindingId !== reference.bindingId) {
        store.rerouteUnsentMessageDelivery(deliveryId, route.activeBinding);
      } else if (reference.routingVersion != null && delivery.routingVersion !== reference.routingVersion) {
        return { allowed: false, code: "STALE_WORKSPACE_ROUTE" };
      }
      // Legacy send/recovery paths can reach this boundary without the
      // runtime dispatch claim. Only an unclaimed user input may be parked.
      if (store.selectOne("SELECT 1 FROM pending_user_messages WHERE session_id=? AND operation_id=?",
          [sessionId, delivery.messageId])) {
        const operation = store.getAgentTask(delivery.messageId);
        const code = queueBlock(store, operation, route?.logicalSessionId);
        if (code) return { allowed: false, code };
        startQueueMessage(store, operation, startedAt);
      }
      const updated = store.updateMessageDelivery(deliveryId, { status: "dispatching",
        attemptCount: delivery.attemptCount + 1, lastAttemptAt: startedAt, lastError: null });
      stageDispatchAudits(store, auditRecords, session, updated, startedAt);
      return { allowed: true, delivery: updated };
    }
    return { allowed: true, delivery: null };
  },
  recordMessageDispatchFailure(store, { sessionId, deliveryId, status, message }) {
    if (!["queued", "failed"].includes(status)) fail("INVALID_DELIVERY_STATUS");
    const current = deliveryId ? store.getMessageDelivery(deliveryId) : null;
    if (!current) return { delivery: null };
    if (current.sessionId !== sessionId) fail("MESSAGE_DELIVERY_CONFLICT");
    if (["completed", "cancelled"].includes(current.status)) return { delivery: current };
    const turn = current.providerTurnId && store.getSessionTurn(sessionId, current.bindingId, current.providerTurnId);
    const delivery = provenTurns.has(turn?.execution_status)
      ? store.settleMessageDeliveryFromTurn(deliveryId)
      : store.updateMessageDelivery(deliveryId, { status, lastError: message });
    return { delivery };
  },
  recordMessageDispatchReceipt(store, { sessionId, deliveryId, reference, result, timestamp, operation = null }) {
    const current = deliveryId ? store.getMessageDelivery(deliveryId) : null;
    if (deliveryId && !current) fail("MESSAGE_DELIVERY_NOT_FOUND");
    if (current && (current.sessionId !== sessionId || ["sessionId", "bindingId", "routingVersion", "providerId", "providerSessionId"].some(
      key => result[key] != null && result[key] !== current[key]) || current.providerTurnId && current.providerTurnId !== result.turnId
      || current.pendingProviderTurnId && (current.pendingProviderTurnId !== result.turnId
        || reference.bindingId !== current.bindingId || reference.routingVersion !== current.routingVersion))) {
      fail("PROVIDER_SEND_RECEIPT_CORRELATION_CONFLICT", "The Provider send receipt conflicts with the Delivery correlation.");
    }
    const bindingId = current?.bindingId ?? reference.bindingId;
    const binding = bindingId ? store.getAgentSessionBinding(bindingId) : null;
    const accepted = result.delivery === "accepted";
    let turn = bindingId ? store.getSessionTurn(sessionId, bindingId, result.turnId) : null;
    const operationId = operation?.operationId ?? current?.messageId;
    const task = operationId ? store.getAgentTask(operationId) : null;
    const legacyTimeout = current?.status === "failed" && !current.providerTurnId
      && current.lastError?.startsWith("PROVIDER_DISPATCH_TIMEOUT:");
    if (legacyTimeout) {
      if (!accepted) fail("PROVIDER_SEND_RECEIPT_CORRELATION_CONFLICT");
      reconcileLegacyTimeout(store, current, task, reference, turn);
    }
    if (accepted && bindingId && !turn) {
      store.upsertSessionTurn({ sessionId, bindingId, routingVersion: binding?.routingVersion ?? reference.routingVersion,
        turnId: result.turnId, nativeTurnId: result.nativeTurnId, executionStatus: "running", startedAt: timestamp, updatedAt: timestamp });
      turn = store.getSessionTurn(sessionId, bindingId, result.turnId);
    }
    const endedWait = legacyTimeout || (task?.sessionId === sessionId && task.source?.deliveryId === deliveryId
      && task.status === "failed" && task.source.dispatchBlock?.code === "RECEIPT_WAIT_ENDED");
    let delivery = current;
    if (current) {
      const status = ({ completed: "completed", failed: "failed", cancelled: "cancelled", running: "processing", blocked: "processing" }[turn?.execution_status])
        ?? (accepted ? "accepted" : "failed");
      if (endedWait && (accepted || turn) && current.status === "failed" && !current.providerTurnId) {
        store.updateMessageDelivery(deliveryId, { status: "processing", providerTurnId: result.turnId,
          providerAcknowledgedAt: timestamp, lastError: null }, { receiptReconciliation: true });
      }
      store.updateMessageDelivery(deliveryId, { status, providerTurnId: result.turnId,
        providerAcknowledgedAt: accepted || turn ? current.providerAcknowledgedAt ?? timestamp : null,
        lastError: status === "failed" && turn ? parseJson(turn.failure_json, {})?.message ?? "Provider turn failed." : null });
      delivery = store.settleMessageDeliveryFromTurn(deliveryId);
    }
    if (endedWait && (accepted || turn)) {
      const terminal = ["completed", "failed", "cancelled"].includes(turn?.execution_status);
      store.updateAgentTask(operationId, { targetTurnId: result.turnId,
        ...(terminal ? { status: turn.execution_status, lastError: delivery?.lastError ?? null } : {}) });
    }
    let operationBound = false;
    // Bind the still-owned claim in this same COMMIT. If the acknowledgement
    // disappears, the runtime can reconcile its operation through the Turn.
    // A later claim or terminal operation must never be overwritten.
    if (task && task.sessionId === sessionId && task.source?.deliveryId === deliveryId
        && task.status === "running" && (operation?.startedAt == null || task.startedAt === operation.startedAt)
        && (!task.targetTurnId || task.targetTurnId === result.turnId)
        && (accepted || provenTurns.has(turn?.execution_status))) {
      const terminal = ["completed", "failed", "cancelled"].includes(turn?.execution_status);
      store.updateAgentTask(operationId, { targetTurnId: result.turnId,
        ...(terminal ? {status: turn.execution_status, lastError: delivery?.lastError ?? null} : {}) });
      operationBound = true;
    }
    const execution = binding && ["running", "blocked"].includes(turn?.execution_status) ? {
      sessionId, logicalSessionId: binding.logicalSessionId ?? reference.logicalSessionId,
      providerId: binding.providerId ?? reference.providerId, providerSessionId: binding.providerSessionId ?? reference.providerSessionId,
      bindingId, routingVersion: binding.routingVersion ?? reference.routingVersion,
      turnId: result.turnId, startedAt: timestamp
    } : null;
    return { delivery, accepted, execution, operationBound, turnStatus: turn?.execution_status ?? null };
  },
  completeParentStopMessage(store, { sessionId, operationId, deliveryId, item }) {
    const operation = store.getAgentTask(operationId);
    if (!operation || operation.sessionId !== sessionId) fail("MESSAGE_DELIVERY_CONFLICT");
    const ownedDelivery = deliveryId ? store.getMessageDelivery(deliveryId) : null;
    if (deliveryId && (!ownedDelivery || ownedDelivery.sessionId !== sessionId)) fail("MESSAGE_DELIVERY_CONFLICT");
    const published = !store.getSessionItem(sessionId, item.id);
    if (published) store.upsertTimelineItemProjection(sessionId, item);
    store.updateAgentTask(operationId, { status: "completed", lastError: null });
    if (deliveryId) store.updateMessageDelivery(deliveryId, { status: "completed", lastError: null });
    return { published, delivery: deliveryId ? store.getMessageDelivery(deliveryId) : null };
  },
  cancelQueuedUserMessage(store, { sessionId, operationId }) {
    const current = store.getAgentTask(operationId);
    if (!current || current.sessionId !== sessionId || !isUserConversation(current) || current.status !== "queued" || current.startedAt || current.targetTurnId
        || current.source?.runtimeDispatchAttempted || awaitingDispatchReceipt(current)) return null;
    const delivery = current.source?.deliveryId ? store.getMessageDelivery(current.source.deliveryId) : null;
    if (delivery && (delivery.sessionId !== sessionId || delivery.status !== "queued" || delivery.attemptCount !== 0
        || delivery.providerTurnId || delivery.providerAcknowledgedAt || delivery.lastAttemptAt)) return null;
    const task = store.cancelQueuedUserAgentTask(sessionId, operationId);
    if (task?.source?.deliveryId) store.updateMessageDelivery(task.source.deliveryId, { status: "cancelled" });
    return task;
  },
  userMessageWithdrawalEligibility(store, sessionId, messageId) {
    return publicEligibility(withdrawalEligibility(store, sessionId, messageId));
  },
  userMessageDeletionEligibility(store, sessionId, messageId) {
    return publicEligibility(deletionEligibility(store, sessionId, messageId));
  },
  withdrawUnreceivedUserMessage: withdrawCommand,
  deleteUnreceivedUserMessage: deleteCommand
});

function publicEligibility({ available, reason, withdrawn, deleted }) {
  return { available, ...(reason ? { reason } : {}), ...(withdrawn ? { withdrawn } : {}), ...(deleted ? { deleted } : {}) };
}


const withdrawalFailure = code => Object.assign(new Error({
  MESSAGE_MAY_HAVE_BEEN_RECEIVED: "消息已经开始处理，无法撤回。",
  MESSAGE_NOT_FOUND: "找不到这条消息，请刷新后重试。",
  MESSAGE_DELIVERY_UNPROVEN: "尚不能确认消息是否送达，请刷新状态后重试。"
}[code] ?? "撤回失败，请刷新后重试。"), { code, status: code === "INVALID_MESSAGE_ID" ? 400 : 409 });

// Provider-neutral: only work which has provably never entered dispatch may
// be withdrawn. The same transaction serializes this check with task claims.
function withdrawalEligibility(store, sessionId, messageId) {
  const item = store.getSessionItem(sessionId, messageId);
  if (!item || item.type !== "userMessage") return { available: false, reason: "MESSAGE_NOT_FOUND" };
  if (item.withdrawnMessage) return { available: false, withdrawn: true, item };
  const delivery = store.getMessageDeliveryForMessage(messageId);
  if (!delivery || delivery.sessionId !== sessionId) return { available: false, reason: "MESSAGE_DELIVERY_UNPROVEN" };
  if (!["queued", "failed", "cancelled"].includes(delivery.status) || delivery.attemptCount !== 0
      || delivery.lastAttemptAt || delivery.providerTurnId || delivery.providerAcknowledgedAt) {
    return { available: false, reason: "MESSAGE_MAY_HAVE_BEEN_RECEIVED" };
  }
  const tasks = store.selectAll(`SELECT * FROM agent_operations WHERE session_id=?
    AND (operation_id=? OR json_extract(source_json, '$.messageId')=?)`, [sessionId, messageId, messageId]);
  if (!tasks.length || tasks.some(task => task.kind !== "user" || !["queued", "failed", "cancelled"].includes(task.status)
      || task.started_at || task.target_turn_id)) return { available: false, reason: "MESSAGE_MAY_HAVE_BEEN_RECEIVED" };
  return { available: true, item, delivery, tasks };
}

function withdrawCommand(store, sessionId, messageId) {
  if (typeof messageId !== "string" || !messageId || messageId.length > 512) throw withdrawalFailure("INVALID_MESSAGE_ID");
  return store.runInTransaction(() => {
    const eligibility = withdrawalEligibility(store, sessionId, messageId);
    if (eligibility.withdrawn) return { schemaVersion: 1, messageId, status: "withdrawn" };
    if (!eligibility.available) throw withdrawalFailure(eligibility.reason);
    const { item, delivery, tasks } = eligibility;
    redactSubmittedRecord(store,sessionId,messageId);
    const metadata = parseJson(item.rawMetadataJSON, {}) ?? {};
    // Only the synthesized duration is omitted. Preserve the user's caption.
    const withdrawnMessage = { text: metadata.audio && item.text === voiceLabel(metadata.audio) ? "" : item.text,
      images: item.images ?? metadata.images ?? [] };
    const now = new Date().toISOString();
    for (const task of tasks) {
      const source = { ...parseJson(task.source_json, {}), withdrawnMessage };
      store.db.run(`UPDATE agent_operations SET status='cancelled', text='', source_json=?,
        last_error=NULL, completed_at=?, updated_at=? WHERE session_id=? AND operation_id=?`,
      [JSON.stringify(source), now, now, sessionId, task.operation_id]);
    }
    store.db.run("UPDATE message_deliveries SET status='cancelled', last_error=NULL WHERE delivery_id=?", [delivery.deliveryId]);
    store.db.run(`UPDATE event_outbox SET status='published', last_error=NULL
      WHERE session_id=? AND (json_extract(payload_json,'$.messageId')=? OR json_extract(payload_json,'$.deliveryId')=?)`,
    [sessionId, messageId, delivery.deliveryId]);
    store.upsertTimelineItemProjection(sessionId, { ...item, text: "已撤回", status: "cancelled", turnStatus: "cancelled",
      presentationText: "已撤回", rawMetadataJSON: JSON.stringify({ ...metadata,
        withdrawnMessage, withdrawalAvailable: false, deletionAvailable: false, images: [],
        userMessageStatus: "cancelled", queuePosition: null, processingError: null }) });
    store.scheduleSave();
    return { schemaVersion: 1, messageId, status: "withdrawn" };
  });
}

const deletionFailure = (code, status = 409) => Object.assign(new Error(code), { code, status });

/** Only proven never-dispatched messages. Provider history is never rewritten. */
function deletionEligibility(store, sessionId, messageId) {
  const deleted = store.selectOne("SELECT 1 FROM deleted_user_messages WHERE session_id=? AND message_id=?", [sessionId, messageId]);
  if (deleted) return { available: true, deleted: true };
  const item = store.getSessionItem(sessionId, messageId);
  if (!item || item.type !== "userMessage") return { available: false, reason: "MESSAGE_NOT_FOUND" };
  const delivery = store.getMessageDeliveryForMessage(messageId);
  if (!delivery || delivery.sessionId !== sessionId) return { available: false, reason: "MESSAGE_DELIVERY_UNPROVEN" };
  if (!["failed", "cancelled"].includes(delivery.status)
      || delivery.attemptCount !== 0 || delivery.lastAttemptAt
      || delivery.providerTurnId || delivery.providerAcknowledgedAt) {
    return { available: false, reason: "MESSAGE_MAY_HAVE_BEEN_RECEIVED" };
  }
  const tasks = store.selectAll(`SELECT * FROM agent_operations WHERE session_id=?
    AND (operation_id=? OR json_extract(source_json, '$.messageId')=?)`, [sessionId, messageId, messageId]);
  if (!tasks.length || tasks.some(task => task.kind !== "user" || !["failed", "cancelled"].includes(task.status)
      || task.started_at || task.target_turn_id)) return { available: false, reason: "MESSAGE_MAY_HAVE_BEEN_RECEIVED" };
  return { available: true, delivery, tasks };
}

function redactSubmittedRecord(store, sessionId, messageId) {
  // Keep the submission lock when the associated formal message is removed.
  store.db.run(`UPDATE message_interaction_states SET values_json='{"items":{},"extras":{}}',
    revision=revision+1, updated_at=? WHERE session_id=? AND submitted_message_id=?`,[new Date().toISOString(),sessionId,messageId]);
}

function deleteCommand(store, sessionId, messageId) {
  if (typeof messageId !== "string" || !messageId || messageId.length > 512) throw deletionFailure("INVALID_MESSAGE_ID", 400);
  return store.runInTransaction(() => {
    const eligibility = deletionEligibility(store, sessionId, messageId);
    if (!eligibility.available) throw deletionFailure(eligibility.reason);
    if (eligibility.deleted) return { schemaVersion: 1, messageId, status: "deleted" };
    const { delivery, tasks } = eligibility;
    const now = new Date().toISOString();
    redactSubmittedRecord(store,sessionId,messageId);
    store.db.run("INSERT INTO deleted_user_messages VALUES (?, ?, ?, ?)", [sessionId, messageId, tasks[0].operation_id, now]);
    // Retain terminal operation/delivery identity for at-most-once admission,
    // but remove all message content and attachment references from these rows.
    for (const task of tasks) {
      store.db.run("UPDATE agent_operations SET text='', source_json=?, last_error=NULL, status='cancelled' WHERE operation_id=? AND session_id=?",
        [JSON.stringify({ messageId, deliveryId: delivery.deliveryId, deleted: true }), task.operation_id, sessionId]);
    }
    store.db.run("UPDATE message_deliveries SET status='cancelled', source_json='{}', last_error=NULL WHERE delivery_id=?",
      [delivery.deliveryId]);
    // Keep event sequence/identity, not its original user content. No Provider
    // event can exist for a message admitted by the conservative guard above.
    store.db.run(`UPDATE session_events SET source_json='{}', payload_json=?, surface=0
      WHERE session_id=? AND (event_id=? OR json_extract(payload_json,'$.message.id')=?
        OR json_extract(payload_json,'$.deliveryId')=? OR json_extract(source_json,'$.messageId')=?
        OR json_extract(payload_json,'$.task.source.messageId')=?)`,
      [JSON.stringify({ messageId, deleted: true }), sessionId, `user-message:${messageId}`, messageId,
        delivery.deliveryId, messageId, messageId]);
    store.db.run(`UPDATE event_outbox SET payload_json=?, status='published', last_error=NULL
      WHERE session_id=? AND (json_extract(payload_json,'$.messageId')=? OR json_extract(payload_json,'$.deliveryId')=?)`,
      [JSON.stringify({ messageId, deleted: true }), sessionId, messageId, delivery.deliveryId]);
    store.removeItem(sessionId, messageId); // Existing revisioned delta records removal.
    store.scheduleSave();
    return { schemaVersion: 1, messageId, status: "deleted" };
  });
}
