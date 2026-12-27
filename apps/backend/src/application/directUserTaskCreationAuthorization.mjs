// Direct user message sources are categorized into two semantic tiers:
// - local: locally-running clients (e.g. macOS desktop app, desktop client)
// - remote: remote clients (e.g. mobile remote-client, IM gateway, feishu adapter)
export const LOCAL_MESSAGE_SOURCES = Object.freeze(new Set(["local", "desktop", "macos"]));
export const REMOTE_MESSAGE_SOURCES = Object.freeze(new Set(["remote", "remote-client", "imgateway", "feishu"]));
export const DIRECT_MESSAGE_SOURCES = Object.freeze(new Set([
  ...LOCAL_MESSAGE_SOURCES,
  ...REMOTE_MESSAGE_SOURCES
]));

export function resolveDirectMessageSourceCategory(sourceType) {
  const normalized = String(sourceType ?? "").trim();
  if (LOCAL_MESSAGE_SOURCES.has(normalized)) return "local";
  if (REMOTE_MESSAGE_SOURCES.has(normalized)) return "remote";
  return null;
}

export function isDirectUserMessageSource(sourceType) {
  return resolveDirectMessageSourceCategory(sourceType) !== null;
}

// Resolve the authenticated binding's current turn on the database worker.
// A previous direct user message cannot authorize a different turn.
export function authorizeDirectUserTaskCreation({ store, session, logical, ttlMs = 30 * 60_000, now = () => new Date() }) {
  const binding = logical?.activeBinding;
  if (!session || logical?.legacySessionId !== session.id || binding?.state !== "active"
      || binding.routingVersion !== logical.routingVersion) {
    throw coded("STALE_SESSION_ROUTE", "Task creation requires the current Session binding.", 409);
  }
  const activeId = session.external?.activeTurnId ?? session.rawStatus?.activeTurnId;
  const turns = store.listUnsettledSessionTurns(session.id).filter(row =>
    row.binding_id === binding.bindingId && row.routing_version === binding.routingVersion
    && (!activeId || row.turn_id === activeId));
  const turnId = turns.length === 1 ? turns[0].turn_id : null;
  const delivery = turnId && store.getMessageDeliveryForProviderTurn(session.id, binding.bindingId, turnId);
  const event = delivery && store.getSessionEvent(`user-message:${delivery.messageId}`);
  const sourceRejection = directUserTaskCreationRejection(event);
  if (sourceRejection) throw coded(sourceRejection.code, sourceRejection.message, 403);
  if (!matchesUserMessageDelivery(event, delivery, session.id)) {
    throw coded("USER_MESSAGE_TURN_MISMATCH", "The direct user message does not belong to the current turn.", 403);
  }
  const eventAge = now().getTime() - Date.parse(event.createdAt);
  if (!Number.isFinite(eventAge) || eventAge < -5_000 || eventAge > ttlMs) {
    throw coded("TASK_CREATION_INTENT_EXPIRED", "The direct user message is outside the allowed Task-creation window.", 410);
  }
  return { logicalSessionId: logical.logicalSessionId, eventId: event.eventId, sequence: event.sequence, turnId };
}

export function matchesUserMessageDelivery(event, delivery, sessionId) {
  return event?.sessionId === sessionId && event.payload?.deliveryId === delivery.deliveryId
    && event.payload?.message?.id === delivery.messageId && Number.isSafeInteger(event.sequence) && event.sequence > 0;
}

export function directUserTaskCreationRejection(event) {
  const sourceType = String(event?.source?.type ?? "");
  const direct = event?.type === "SessionUserMessageCreated"
    && event.producer === "user"
    && event.surface === true
    && isDirectUserMessageSource(sourceType)
    && !event.source?.workerSessionId
    && !event.source?.interactionOrigin
    && !event.source?.automationId;
  if (direct) return null;
  if (event?.source?.workerSessionId || sourceType === "collaboration") {
    return {
      code: "COLLABORATION_MESSAGE_NOT_AUTHORIZED",
      message: "Collaboration and peer messages cannot authorize creation of a new Task."
    };
  }
  if (event?.source?.automationId
    || ["automation", "scheduled_session_task", "scheduled_task"].includes(sourceType)) {
    return {
      code: "AUTOMATION_MESSAGE_NOT_AUTHORIZED",
      message: "Automation and scheduled messages cannot authorize creation of a new Task."
    };
  }
  if (event && (event.producer !== "user" || event.surface !== true)) {
    return {
      code: "NON_USER_MESSAGE_NOT_AUTHORIZED",
      message: "Assistant, system, Provider, and Tool events cannot authorize creation of a new Task."
    };
  }
  return {
    code: "DIRECT_USER_MESSAGE_REQUIRED",
    message: "Task creation evidence is not a direct user message."
  };
}

function coded(code, message, statusCode = 400) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
}
