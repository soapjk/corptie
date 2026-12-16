// Stored in the startup journal's historical source_session_id column.
export const DESKTOP_TASK_CREATOR = "user:local-macos";

export function isDirectTaskCreator(source) {
  return source === DESKTOP_TASK_CREATOR || /^user:paired-device:[A-Za-z0-9_:-]{1,128}$/.test(source);
}

export const PROJECT_SESSION_START_FIELDS = Object.freeze([
  "taskId", "assigneeAgentId", "providerId", "title",
  "idempotencyKey", "sourceSessionId", "dispatchInitialTurn", "initialPrompt", "model", "reasoningLevel", "serviceTier"
]);

const FIELDS = new Set(PROJECT_SESSION_START_FIELDS);

export function decodeTaskAssigneeId(value) {
  const id = text(value);
  if (value == null || (typeof value === "string" && !id)) {
    throw startContractError("START_ASSIGNEE_REQUIRED", "assigneeAgentId is required.");
  }
  if (!id.startsWith("agent:") || id.length === "agent:".length) {
    throw startContractError("INVALID_AGENT_ID", "assigneeAgentId must be a valid role ID in the agent: namespace.");
  }
  return id;
}

/** Strict business-layer decoder for the one authoritative startup command. */
export function decodeProjectSessionStartCommand(input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw startContractError("UNKNOWN_START_FIELD", "Project Session start input must be an object.");
  }
  const unknown = Object.keys(input).filter((field) => !FIELDS.has(field));
  if (unknown.length > 0) {
    throw startContractError(
      "UNKNOWN_START_FIELD",
      `Unknown Project Session start field: ${unknown.sort().join(", ")}.`,
      { fields: unknown.sort() }
    );
  }
  const taskId = namespaced(input.taskId, "task:", "TASK_NOT_FOUND", "taskId");
  const assigneeAgentId = decodeTaskAssigneeId(input.assigneeAgentId);
  const sourceSessionId = text(input.sourceSessionId);
  if (!sourceSessionId || (!sourceSessionId.startsWith("session:") && !sourceSessionId.startsWith("logical:") && !isDirectTaskCreator(sourceSessionId))) {
    throw startContractError("SOURCE_SESSION_NOT_FOUND", "sourceSessionId must identify an authenticated logical Session.");
  }
  if (input.dispatchInitialTurn != null && typeof input.dispatchInitialTurn !== "boolean") {
    throw startContractError("INVALID_INPUT", "dispatchInitialTurn must be a boolean.");
  }
  const initialPrompt = optionalPrompt(input.initialPrompt);
  if (input.serviceTier != null && !["fast", "priority", "default"].includes(input.serviceTier)) {
    throw startContractError("INVALID_INPUT", "Invalid serviceTier.");
  }
  if (initialPrompt && input.dispatchInitialTurn === false) {
    throw startContractError(
      "INVALID_INPUT",
      "initialPrompt requires dispatchInitialTurn to be enabled."
    );
  }
  return Object.freeze({
    taskId,
    assigneeAgentId,

    providerId: requiredText(input.providerId, "PROVIDER_CAPABILITY_UNAVAILABLE", "providerId"),
    ...optionalSetting(input, "model"),
    ...optionalSetting(input, "reasoningLevel"),
    ...optionalSetting(input, "serviceTier"),
    ...(text(input.title) ? { title: text(input.title) } : {}),
    idempotencyKey: boundedText(input.idempotencyKey, "idempotencyKey", 200),
    sourceSessionId,
    dispatchInitialTurn: input.dispatchInitialTurn !== false,
    ...(initialPrompt ? { initialPrompt } : {})
  });
}

function optionalPrompt(value) {
  if (value == null) return null;
  if (typeof value !== "string") {
    throw startContractError("INVALID_INPUT", "initialPrompt must be a string.");
  }
  const normalized = value.trim();
  if (!normalized || normalized.length > 100_000) {
    throw startContractError(
      "INVALID_INPUT",
      "initialPrompt must be a non-empty string of at most 100000 characters."
    );
  }
  return normalized;
}

function optionalSetting(input, field) {
  if (input[field] == null) return {};
  if (typeof input[field] !== "string" || !input[field].trim() || input[field].length > 200) {
    throw startContractError("INVALID_INPUT", `${field} must be a non-empty string of at most 200 characters.`);
  }
  return { [field]: input[field].trim() };
}

export function startContractError(code, message, details = undefined) {
  const error = new Error(message);
  error.code = code;
  error.stage = "validation";
  error.statusCode = code.endsWith("_NOT_FOUND") ? 404 : code === "TASK_VERSION_CONFLICT" ? 409 : 400;
  error.retryable = false;
  if (details) error.details = details;
  return error;
}

function namespaced(value, prefix, code, field) {
  const normalized = text(value);
  if (!normalized || !normalized.startsWith(prefix)) {
    throw startContractError(code, `${field} must use the ${prefix} namespace.`);
  }
  return normalized;
}

function requiredText(value, code, field) {
  const normalized = text(value);
  if (!normalized) throw startContractError(code, `${field} is required.`);
  return normalized;
}

function boundedText(value, field, maximum) {
  const normalized = requiredText(value, "START_IDEMPOTENCY_REQUIRED", field);
  if (normalized.length > maximum) {
    throw startContractError("START_IDEMPOTENCY_INVALID", `${field} must not exceed ${maximum} characters.`);
  }
  return normalized;
}

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}
