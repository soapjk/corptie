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

// Record a direct turn when present. Ordinary Task creation also accepts
// collaboration, automation and work that outlives the initiating user turn.
export function currentDirectUserEventId(store, session, logical) {
  const binding = logical?.activeBinding;
  if (!session || binding?.state !== "active" || logical.legacySessionId !== session.id) return null;
  const activeId = session.external?.activeTurnId ?? session.rawStatus?.activeTurnId;
  const turns = store.listUnsettledSessionTurns(session.id).filter(row =>
    row.binding_id === binding.bindingId && row.routing_version === binding.routingVersion
    && (!activeId || row.turn_id === activeId));
  if (turns.length !== 1) return null;
  const delivery = store.getMessageDeliveryForProviderTurn(session.id, binding.bindingId, turns[0].turn_id);
  const event = delivery && store.getSessionEvent(`user-message:${delivery.messageId}`);
  return event && !directUserTaskCreationRejection(event) && matchesUserMessageDelivery(event, delivery, session.id)
    ? event.eventId : null;
}

// An independently spawned TaskSession has no parent link. Its persisted
// origin still identifies a second automatic generation, including via a shadow.
export function creationDenial(store, session, parentId, eventId) {
  const workerId = session?.workerSessionId;
  if (!workerId) return null;
  const worker = store.getWorkerSession(workerId);
  if (worker?.parent_logical_session_id && parentId) return "CHILD_TASK_MANAGEMENT_FORBIDDEN";
  if (eventId) return null;
  if (worker?.parent_logical_session_id || store.getWorkerSessionCreationOrigin(workerId)?.originType === "session")
    return "AUTOMATIC_TASK_RECURSION_FORBIDDEN";
  return null;
}

export function sessionCreationOrigin(store, input, parentId) {
  if (input?.originType !== "session") return input;
  const logical = store.getLogicalSession(input.creatorSessionId) ?? store.getLogicalSessionByLegacySessionId(input.creatorSessionId);
  const session = logical?.legacySessionId && store.getSession(logical.legacySessionId);
  const eventId = currentDirectUserEventId(store, session, logical);
  const code = creationDenial(store, session, parentId, eventId);
  if (code) throw Object.assign(new Error("An automatically assigned TaskSession cannot recursively create more tasks."), {code, statusCode:403});
  return {...input, creationContextMessageId:parentId ? null : eventId};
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
