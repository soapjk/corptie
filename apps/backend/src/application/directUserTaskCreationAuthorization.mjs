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

export function authorizeDirectUserTaskCreation(input = {}) {
  const logicalSessionId = required(input.logicalSessionId, "logical_session_id");
  if (logicalSessionId !== input.expectedLogicalSessionId) {
    throw coded("LOGICAL_SESSION_MISMATCH", "The authenticated logical Session does not match the Task-creation evidence.", 403);
  }
  const eventId = required(input.userMessageEventId, "user_message_event_id");
  const sequence = positiveInteger(input.userMessageSequence, "user_message_sequence");
  const event = input.store.getSessionEventByIdentity(input.providerSessionId, eventId, sequence);
  const sourceRejection = directUserTaskCreationRejection(event);
  if (sourceRejection) throw coded(sourceRejection.code, sourceRejection.message, 403);
  const now = input.now?.() ?? new Date();
  const eventAge = now.getTime() - Date.parse(event.createdAt);
  const ttlMs = input.ttlMs ?? 30 * 60_000;
  if (!Number.isFinite(eventAge) || eventAge < -5_000 || eventAge > ttlMs) {
    throw coded("TASK_CREATION_INTENT_EXPIRED", "The direct user message is outside the allowed Task-creation window.", 410);
  }
  const turnId = required(input.turnId, "turn_id");
  const delivery = input.store.getMessageDelivery(event.payload?.deliveryId);
  const authoritativeTurnIds = new Set([delivery?.providerTurnId, event.payload?.deliveryId].filter(Boolean));
  if (!delivery || !authoritativeTurnIds.has(turnId)) {
    throw coded("USER_MESSAGE_TURN_MISMATCH", "The direct user message does not belong to the supplied current turn.", 403);
  }
  return { logicalSessionId, eventId: event.eventId, sequence: event.sequence, turnId };
}

export function directUserTaskCreationRejection(event) {
  const sourceType = String(event?.source?.type ?? "");
  const direct = event?.type === "SessionUserMessageCreated"
    && event.producer === "user"
    && event.surface === true
    && isDirectUserMessageSource(sourceType)
    && !event.source?.taskId
    && !event.source?.automationId
    && !event.source?.scheduledTaskId;
  if (direct) return null;
  if (event?.source?.taskId || sourceType === "collaboration") {
    return {
      code: "COLLABORATION_MESSAGE_NOT_AUTHORIZED",
      message: "Collaboration and peer messages cannot authorize creation of a new Task."
    };
  }
  if (event?.source?.automationId || event?.source?.scheduledTaskId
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

function required(value, field) {
  const result = typeof value === "string" ? value.trim() : "";
  if (!result) throw coded("INVALID_INPUT", `${field} is required.`);
  return result;
}

function positiveInteger(value, field) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) {
    throw coded("INVALID_INPUT", `${field} must be a positive integer.`);
  }
  return number;
}

function coded(code, message, statusCode = 400) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
}
