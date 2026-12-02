import { directUserTaskCreationRejection } from "./directUserTaskCreationAuthorization.mjs";

// Shared by all Provider dispatch paths, including IMgateway ingress. Only
// persisted direct-user events can supply evidence; source metadata alone cannot.
export function buildDirectUserMessageEvidence(store, reference, context = {}) {
  const source = context.source;
  if (!source?.messageId || !reference.logicalSessionId) return null;
  const event = store.getSessionEvent(`user-message:${source.messageId}`);
  if (!event) return null;
  return directUserMessageEvidenceForEvent(reference, source, event, store.getMessageDelivery(event.payload?.deliveryId));
}

export function directUserMessageEvidenceForEvent(reference, source, event, delivery) {
  if (!reference.logicalSessionId || directUserTaskCreationRejection(event)
      || event.sessionId !== reference.sessionId || event.payload?.message?.id !== source.messageId
      || directUserTaskCreationRejection({ ...event, source })) return null;
  if (!delivery || delivery.sessionId !== reference.sessionId
    || delivery.messageId !== source.messageId
    || (source.deliveryId && source.deliveryId !== delivery.deliveryId)) return null;
  if (!Number.isSafeInteger(event.sequence) || event.sequence <= 0) return null;
  const attributes = {
    logical_session_id: reference.logicalSessionId,
    event_id: event.eventId,
    sequence: event.sequence,
    turn_id: delivery.deliveryId
  };
  return {
    prompt: `<corptie_direct_user_message_evidence ${Object.entries(attributes).map(([key, value]) => `${key}="${escapeAttribute(value)}"`).join(" ")}>\nThis evidence identifies only this direct user turn; it is not authorization by itself. Use it for Task lifecycle tools only as explicitly requested by the user. Supply this evidence when creating an independent root Task. Child Task decomposition is autonomous through the scoped collaboration tools: no explicit user creation request or message evidence is needed. This exception does not authorize acceptance, deletion, or other lifecycle operations.\n</corptie_direct_user_message_evidence>`
  };
}

// Resolve against the authenticated Provider turn. Never fall back to the last
// user message: a continuation or peer delivery may have no direct-user source.
export async function readCurrentDirectUserEvidence(store, metadata) {
  if (!metadata?.turnId || !metadata.providerBindingId) return null;
  const delivery = await store.getMessageDeliveryForProviderTurn(
    metadata.sessionId, metadata.providerBindingId, metadata.turnId);
  if (!delivery) return null;
  const event = await store.getSessionEvent(`user-message:${delivery.messageId}`);
  if (directUserTaskCreationRejection(event) || event.sessionId !== metadata.sessionId
    || event.payload?.deliveryId !== delivery.deliveryId
    || event.payload?.message?.id !== delivery.messageId
    || !Number.isSafeInteger(event.sequence) || event.sequence < 1) return null;
  return { logical_session_id: metadata.logicalSessionId, user_message_event_id: event.eventId,
    user_message_sequence: event.sequence, turn_id: delivery.deliveryId };
}

function escapeAttribute(value) {
  return String(value).replaceAll("&", "&amp;").replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}
