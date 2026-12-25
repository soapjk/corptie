import { commitInteractionSubmission } from "./messageInteractionState.mjs";
import { createSessionAbilityDomain } from "./sessionAbilityDomain.mjs";
import { isUserConversation, hasAbilityMention, assertAbilityMentionSource } from "../application/conversationMessage.mjs";
import { fileDisplayText } from "../application/conversationFile.mjs";
import { attachmentPin, managedImagePin } from "../application/attachmentPin.mjs";
import { directUserMessageEvidenceForEvent } from "../application/directUserMessageEvidence.mjs";
import { isDeepStrictEqual } from "node:util";
import { isDirectUserMessageSource } from "../application/directUserTaskCreationAuthorization.mjs";
import { createdAtFromOrNow } from "../utils/timestamps.mjs";

// Fold the fixed-image check into the existing deletion guard. At most eight
// pins share one statement, with point lookups on the three Artifact keys.
// No metadata enters the message before the authenticated route is current.
export function pinnedMessageGuard(store, sessionId, messageId, binding, images) {
  const pins = [];
  let mismatch = false;
  for (const image of images ?? []) {
    const pin = attachmentPin(image, { strict: true });
    if (!isDeepStrictEqual(managedImagePin(image?.managedPath), pin)) mismatch = true;
    if (pin) pins.push(pin);
  }
  if (!pins.length) return { denied: mismatch, deleted: !!store.selectOne(
    "SELECT 1 FROM deleted_user_messages WHERE session_id=? AND message_id=?", [sessionId, messageId]) };
  const row = store.selectOne(`SELECT
    EXISTS(SELECT 1 FROM deleted_user_messages WHERE session_id=? AND message_id=?) AS deleted,
    (SELECT COUNT(*) FROM json_each(?) p
      JOIN artifact_references r ON r.reference_id=json_extract(p.value,'$.referenceId')
      JOIN artifacts a ON a.artifact_id=r.artifact_id AND a.artifact_id=json_extract(p.value,'$.artifactId')
      JOIN artifact_versions v ON v.artifact_id=r.artifact_id AND v.version=r.pinned_version
      JOIN sessions s ON s.id=? AND s.deleted_at IS NULL AND s.archived=0
      JOIN logical_sessions l ON l.legacy_session_id=s.id AND l.logical_session_id=? AND l.deleted_at IS NULL AND l.archived=0
      JOIN provider_thread_bindings b ON b.provider_thread_id=l.active_thread_id AND b.logical_session_id=l.logical_session_id
        AND b.state='active' AND b.binding_id=? AND b.routing_version=l.routing_version AND b.routing_version=?
        AND json(b.permission_snapshot_json)=json(?)
      WHERE r.revoked_at IS NULL AND r.version_policy='fixed' AND a.status<>'revoked'
        AND r.pinned_version=json_extract(p.value,'$.version') AND r.project_id IS a.project_id
        AND a.project_id IS l.project_id AND l.project_id IS s.project_id
        AND l.session_kind=s.session_kind
        AND (l.session_kind<>'worker' OR ((l.role_id IS NULL OR l.role_id=s.agent_id) AND l.deletion_status IS NULL))
        AND l.transition_state IS NULL
        AND NOT EXISTS(SELECT 1 FROM coordination_shadow_sessions sh WHERE sh.shadow_session_id=l.logical_session_id)
        AND NOT EXISTS(SELECT 1 FROM coordination_requests rq WHERE rq.shadow_session_id=l.logical_session_id)
        AND (s.session_kind='projectChat' OR r.session_id=s.id
          OR (r.session_id IS NULL AND r.authorized_by_actor_id='system:work-scope-read'
            AND (a.scope='project' OR a.bound_session_id=s.id)))) AS permitted`,
    [sessionId, messageId, JSON.stringify(pins), sessionId, binding.logicalSessionId, binding.bindingId, binding.routingVersion,
      JSON.stringify(binding.permissionSnapshot ?? {})]);
  return { deleted: row?.deleted, denied: mismatch || row?.permitted !== pins.length };
}

// One transaction commits the user message projection, event, outbox and work.
export function createUserMessageDelivery(store, {
  interactionSubmission,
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
    const guard = pinnedMessageGuard(store, sessionId, messageId, binding, content?.images);
    if (guard.deleted) {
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
          || !task || task.operationId !== messageId || task.sessionId !== sessionId
          || task.source?.deliveryId !== deliveryId || !isDeepStrictEqual(original,incoming)) {
        throw Object.assign(new Error("Message identity conflicts with an existing submission."),
          {code:"MESSAGE_DELIVERY_CONFLICT",statusCode:409});
      }
      if (guard.denied) throw attachmentDenied();
      return {inserted:false,delivery:previous,...(includeMessage && { message: store.getSessionItem(sessionId, messageId) }),task,outbox:null};
    }
    if (guard.denied) throw attachmentDenied();
    if (interactionSubmission) commitInteractionSubmission(store, sessionId, interactionSubmission, messageId, text);
    // Only a fresh authenticated admission may change grants. Commit the
    // activation with the delivery so a duplicate or rollback cannot enable it.
    let abilityReceipt;
    if (hasAbilityMention(content)) {
      assertAbilityMentionSource({ kind: "user", source });
      abilityReceipt = createSessionAbilityDomain(store).activateSessionAbilityMentions(sessionId, content.mentions);
    }
    if (source.clientReceipt) {
      const receipt = source.clientReceipt;
      store.db.run(`INSERT INTO client_message_receipts
        (device_id, request_id, session_id, payload_hash, accepted_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)`,
      [receipt.deviceId, receipt.requestId, sessionId, receipt.payloadHash, receipt.acceptedAt, receipt.expiresAt]);
      // Transport audit data is private; never project it into ordinary messages.
      source = { ...source };
      delete source.clientReceipt;
      // Millisecond collisions must not let operation-ID lexical order reorder
      // consecutive instructions admitted by the reliable sender.
      const last = store.selectOne("SELECT MAX(created_at) AS timestamp FROM agent_operations WHERE session_id=?", [sessionId]);
      const previous = Date.parse(last?.timestamp);
      createdAt = new Date(Math.max(Date.parse(createdAt), Number.isFinite(previous) ? previous + 1 : 0)).toISOString();
    }
    const { inserted, delivery: existing } = store.messageDeliveryRepository.insertUserMessageDelivery({
      deliveryId, messageId, sessionId, binding, source, createdAt, dispatchStartedAt
    });
    const { task: work, inserted: queued } = store.enqueueAgentTaskWithResult({
      operationId: messageId,
      agentId,
      sessionId,
      kind: "user",
      priority,
      text,
      source: { ...source, messageId, deliveryId,
        ...((content?.images?.length || content?.audio || content?.files?.length || content?.mentions?.length) && !source.messageContent ? {messageContent:content} : {}),
        ...(dispatchStartedAt && { runtimeDispatchAttempted: true }) },
      localVisibility: "normal",
      createdAt
    }, dispatchStartedAt);
    if (!work) throw Object.assign(new Error("Session already owns a running operation."), { code: "SESSION_BUSY" });
    // A genuine retry already matched its delivery above. Never attach a new
    // message to a pre-existing operation with the same key.
    if (!queued) throw Object.assign(new Error("Message identity conflicts with an existing operation."),
      { code: "MESSAGE_DELIVERY_CONFLICT", statusCode: 409 });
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
        text: fileDisplayText(text, content?.files),
        rawMetadataJSON: source.syncCommandId || images.length || content?.audio || content?.files ? JSON.stringify({
          ...(content?.files && { files: content.files }),
          ...(content?.audio && { audio: content.audio }), ...(images.length && {images}), ...(source.syncCommandId && {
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
      if (isDirectUserMessageSource(source.type) && !source.workerSessionId && !source.automationId) {
        store.enqueueCommittedMemoryMessage(sessionId, event.sequence);
      }
    }
    return {
      inserted,
      delivery: existing,
      ...(abilityReceipt && { abilityReceipt }),
      ...(includeMessage && { message: store.getSessionItem(sessionId, messageId) }),
      task: work,
      ...(dispatchStartedAt && { directUserIntentContext }),
      outbox: outbox ?? null
    };
  });
}

function attachmentDenied() {
  return Object.assign(new Error("Attachment is unavailable."), { code: "MESSAGE_IMAGE_UNAVAILABLE", statusCode: 404 });
}
