import { isUserConversation } from "../application/conversationMessage.mjs";
import { directUserMessageEvidenceForEvent } from "../application/directUserMessageEvidence.mjs";
import { isDeepStrictEqual } from "node:util";
import { isDirectUserMessageSource } from "../application/directUserTaskCreationAuthorization.mjs";
import { createdAtFromOrNow } from "../utils/timestamps.mjs";

// One transaction commits the user message projection, event, outbox and work.
export function createUserMessageDelivery(store, {
  deliveryId,
  messageId,
  sessionId,
  binding,
  agentId,
  text,
  content = null,
  title = "User",
  source = {},
  priority = 100,
  createdAt = createdAtFromOrNow()
}, { dispatchStartedAt = null, includeMessage = true } = {}) {
  return store.runInTransaction(() => {
    if (store.selectOne("SELECT 1 FROM deleted_user_messages WHERE session_id=? AND message_id=?", [sessionId, messageId])) {
      throw Object.assign(new Error("Message was deleted."), { code: "MESSAGE_DELETED", status: 410 });
    }
    if (store.selectOne(`SELECT 1 FROM session_items WHERE session_id=? AND id=?
      AND CASE WHEN json_valid(raw_metadata_json) THEN json_type(raw_metadata_json, '$.withdrawnMessage') END = 'object'`,
      [sessionId, messageId])) {
      throw Object.assign(new Error("Message was withdrawn."), { code: "MESSAGE_WITHDRAWN", status: 410 });
    }
    const previous = store.getMessageDelivery(deliveryId) ?? store.getMessageDeliveryForMessage(messageId);
    if (previous) {
      const task = store.getAgentTask(messageId);
      const original = task?.source?.messageContent ?? {text:task?.text,images:[]};
      const incoming = content ?? {text,images:[]};
      if (previous.sessionId !== sessionId || previous.messageId !== messageId || previous.deliveryId !== deliveryId
          || !task || !isDeepStrictEqual(original,incoming)) {
        throw Object.assign(new Error("Message identity conflicts with an existing submission."),
          {code:"MESSAGE_DELIVERY_CONFLICT",statusCode:409});
      }
      return {inserted:false,delivery:previous,...(includeMessage && { message: store.getSessionItem(sessionId, messageId) }),task,outbox:null};
    }
    if (source.clientReceipt) {
      const receipt = source.clientReceipt;
      store.db.run(`INSERT INTO client_message_receipts
        (device_id, request_id, session_id, payload_hash, accepted_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)`,
      [receipt.deviceId, receipt.requestId, sessionId, receipt.payloadHash, receipt.acceptedAt, receipt.expiresAt]);
      // Transport audit data is private; never project it into ordinary messages.
      source = { ...source };
      delete source.clientReceipt;
      // Millisecond collisions must not let task-ID lexical order reorder
      // consecutive instructions admitted by the reliable sender.
      const last = store.selectOne("SELECT MAX(created_at) AS timestamp FROM agent_operations WHERE session_id=?", [sessionId]);
      const previous = Date.parse(last?.timestamp);
      createdAt = new Date(Math.max(Date.parse(createdAt), Number.isFinite(previous) ? previous + 1 : 0)).toISOString();
    }
    const { inserted, delivery: existing } = store.messageDeliveryRepository.insertUserMessageDelivery({
      deliveryId, messageId, sessionId, binding, source, createdAt, dispatchStartedAt
    });
    const work = store.enqueueAgentTaskWithResult({
      taskId: messageId,
      agentId,
      sessionId,
      kind: "user",
      priority,
      text,
      source: { ...source, messageId, deliveryId,
        ...(content?.images?.length && !source.messageContent ? {messageContent:content} : {}),
        ...(dispatchStartedAt && { runtimeDispatchAttempted: true }) },
      localVisibility: "normal",
      createdAt
    }, dispatchStartedAt).task;
    if (!work) throw Object.assign(new Error("Session already owns a running operation."), { code: "SESSION_BUSY" });
    let outbox = null, directUserIntentContext;
    if (inserted) {
      const images = Array.isArray(content?.images) ? content.images : [];
      const event = store.appendSessionEvent({
        eventId: `user-message:${messageId}`,
        logicalSessionId: binding.logicalSessionId,
        sessionId,
        type: "SessionUserMessageCreated",
        producer: "user",
        surface: true,
        source,
        payload: {
          sessionId,
          message: { id: messageId, type: "userMessage", title, text, images, createdAt },
          deliveryId,
          bindingId: binding.bindingId,
          routingVersion: binding.routingVersion
        },
        createdAt
      });
      if (dispatchStartedAt) {
        directUserIntentContext = directUserMessageEvidenceForEvent({ sessionId, logicalSessionId: binding.logicalSessionId },
          work.source, event, existing);
      }
      store.upsertTimelineItemProjection(sessionId, {
        logicalSessionId: binding.logicalSessionId,
        id: messageId,
        bindingId: binding.bindingId,
        turnId: `delivery:${deliveryId}`,
        turnStatus: "inProgress",
        type: "userMessage",
        title,
        text,
        rawMetadataJSON: source.syncCommandId || images.length ? JSON.stringify({
          ...(images.length && {images}), ...(source.syncCommandId && {
            commandId: source.syncCommandId, clientMessageId: source.syncClientMessageId
          })
        }) : null,
        queuePending: !dispatchStartedAt && isUserConversation(work),
        status: dispatchStartedAt ? "dispatching" : "queued",
        createdAt
      });
      if (!dispatchStartedAt) outbox = store.enqueueEventOutbox({
        outboxId: `message-delivery:${deliveryId}:queued`,
        topic: "provider-commands",
        sessionId,
        eventType: "MessageDeliveryQueued",
        payload: { deliveryId, messageId, sessionId },
        createdAt
      });
      if (isDirectUserMessageSource(source.type) && !source.taskId && !source.automationId && !source.scheduledTaskId) {
        store.enqueueCommittedMemoryMessage(sessionId, event.sequence);
      }
    }
    return {
      inserted,
      delivery: existing,
      ...(includeMessage && { message: store.getSessionItem(sessionId, messageId) }),
      task: work,
      ...(dispatchStartedAt && { directUserIntentContext }),
      outbox: outbox ?? null
    };
  });
}
