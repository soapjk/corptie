import { ENTITY_TITLE_RULE, isValidEntityTitle } from "./entityTitlePolicy.mjs";

const PROJECT_CREATE_FIELDS = [
  "id", "name", "description", "avatarPath", "status", "profile", "tags",
  "workspaceId", "contributorAgentIds", "primaryAgentId"
];

const PROJECT_UPDATE_FIELDS = PROJECT_CREATE_FIELDS.filter(
  (field) => field !== "id"
);

const WORKER_SESSION_CREATE_FIELDS = [
  "id", "projectId", "title", "priority", "lifecycleState", "mainAgentId", "autoTitleEnabled", "parentWorkerSessionId"
];

const WORKER_SESSION_UPDATE_FIELDS = [...WORKER_SESSION_CREATE_FIELDS.filter(
  (field) => field !== "id" && field !== "projectId" && field !== "parentWorkerSessionId"
), "coordinationEnabled", "titleSessionId"];

export const ENTITY_FIELD_ALLOWLISTS = Object.freeze({
  projectCreate: Object.freeze(PROJECT_CREATE_FIELDS),
  projectUpdate: Object.freeze(PROJECT_UPDATE_FIELDS),
  workerSessionCreate: Object.freeze(WORKER_SESSION_CREATE_FIELDS),
  workerSessionUpdate: Object.freeze(WORKER_SESSION_UPDATE_FIELDS)
});

export class EntityValidationError extends TypeError {
  constructor(code, field, expected, received, message = null) {
    super(message ?? `Invalid value for field "${field}".`);
    this.name = "EntityValidationError";
    this.code = code;
    this.statusCode = code === "ASSOCIATION_OUT_OF_SCOPE" || code === "ASSOCIATION_INTEGRITY_ERROR" ? 409 : 400;
    this.field = field;
    this.expected = expected;
    this.received = summarizeReceived(received);
  }
}

export function validateProjectInput(input, operation = "create", { generatedName } = {}) {
  const allowed = operation === "update"
    ? ENTITY_FIELD_ALLOWLISTS.projectUpdate
    : ENTITY_FIELD_ALLOWLISTS.projectCreate;
  assertRecord(input, operation === "update" ? "patch" : "input");
  assertKnownFields(input, allowed, operation);

  const normalized = { ...input };
  if (has(input, "id")) normalized.id = string(input.id, "id", { nonEmpty: true });
  if (has(input, "name")) {
    // Only the host can supply this separately resolved directory name.
    normalized.name = operation === "create" && typeof generatedName === "string" && generatedName === input.name
      && /^[^/\\\x00-\x1f\x7f]{1,255}$/u.test(generatedName) && generatedName.trim()
      ? generatedName : validateEntityName(input.name, "name", "Project");
  }
  if (has(input, "description")) normalized.description = string(input.description, "description");
  if (has(input, "avatarPath")) normalized.avatarPath = optionalString(input.avatarPath, "avatarPath");
  if (has(input, "status")) normalized.status = string(input.status, "status", { nonEmpty: true, trim: true });
  if (has(input, "profile")) normalized.profile = string(input.profile, "profile", { nonEmpty: true, trim: true });
  if (has(input, "tags")) normalized.tags = stringArray(input.tags, "tags", { trim: true });
  if (has(input, "workspaceId")) normalized.workspaceId = optionalString(input.workspaceId, "workspaceId", { trim: true });
  if (has(input, "contributorAgentIds")) normalized.contributorAgentIds = stringArray(input.contributorAgentIds, "contributorAgentIds", { trim: true, nonEmpty: true });
  if (has(input, "primaryAgentId")) normalized.primaryAgentId = optionalString(input.primaryAgentId, "primaryAgentId", { trim: true });

  if (has(input, "status") && !["active", "archived"].includes(normalized.status)) {
    throw new EntityValidationError("INVALID_PROJECT_STATUS", "status", "active | archived", input.status);
  }
  if (has(input, "profile") && !["general", "software", "office", "data", "design"].includes(normalized.profile)) {
    throw new EntityValidationError(
      "INVALID_PROJECT_PROFILE", "profile", "general | software | office | data | design", input.profile
    );
  }

  if (operation === "create" && !has(input, "name")) {
    throw new EntityValidationError("INVALID_FIELD_TYPE", "name", "non-empty string", undefined, "Project name is required.");
  }
  if (operation === "create" && (!has(input, "contributorAgentIds") || normalized.contributorAgentIds.length === 0)) {
    throw new EntityValidationError(
      "PROJECT_CONTRIBUTOR_REQUIRED",
      "contributorAgentIds",
      "at least one assignable Agent ID",
      input.contributorAgentIds,
      "A Project requires at least one contributor Agent."
    );
  }
  if (normalized.primaryAgentId && has(input, "contributorAgentIds")
    && !normalized.contributorAgentIds.includes(normalized.primaryAgentId)) {
    throw new EntityValidationError(
      "PRIMARY_AGENT_OUTSIDE_PROJECT",
      "primaryAgentId",
      "Agent ID included in contributorAgentIds",
      normalized.primaryAgentId
    );
  }
  return normalized;
}

export function validateWorkerSessionInput(input, operation = "create") {
  if (operation === "create" && input && Object.hasOwn(input, "workId")) {
    const { workId, ...fields } = input;
    if (Object.hasOwn(fields, "projectId") && fields.projectId !== workId) {
      throw new EntityValidationError("PROJECT_SCOPE_CONFLICT", "projectId", "consistent project identity", fields.projectId);
    }
    input = { ...fields, projectId: workId };
  }
  if (operation === "update" && input && has(input, "parentWorkerSessionId")) {
    throw new EntityValidationError("TASK_REPARENT_UNSUPPORTED", "parentWorkerSessionId", "immutable parent", input.parentWorkerSessionId);
  }
  const allowed = operation === "update"
    ? ENTITY_FIELD_ALLOWLISTS.workerSessionUpdate
    : ENTITY_FIELD_ALLOWLISTS.workerSessionCreate;
  assertRecord(input, operation === "update" ? "patch" : "input");
  assertKnownFields(input, allowed, operation);

  const normalized = { ...input };
  if (has(input, "id")) normalized.id = string(input.id, "id", { nonEmpty: true });
  if (has(input, "id") && !/^session:\S{1,504}$/u.test(normalized.id)) {
    throw new EntityValidationError("INVALID_SESSION_ID", "id", "session:<identifier>", input.id);
  }
  if (has(input, "projectId")) normalized.projectId = string(input.projectId, "projectId", { nonEmpty: true, trim: true });
  if (has(input, "titleSessionId")) {
    if (!has(input, "title")) throw new EntityValidationError("TITLE_REQUIRED", "title", "Session title", input.title);
    normalized.titleSessionId = string(input.titleSessionId, "titleSessionId", { nonEmpty: true, trim: true });
  }
  if (has(input, "parentWorkerSessionId")) {
    normalized.parentWorkerSessionId = optionalString(input.parentWorkerSessionId, "parentWorkerSessionId", { trim: true });
    if (normalized.parentWorkerSessionId && !/^(?:logical|session):\S{1,504}$/u.test(normalized.parentWorkerSessionId)) {
      throw new EntityValidationError("TASK_PARENT_INVALID", "parentWorkerSessionId", "Worker logical Session ID", input.parentWorkerSessionId);
    }
  }
  if (has(input, "title")) normalized.title = validateEntityName(input.title, "title", "Worker Session");
  if (has(input, "priority")) normalized.priority = string(input.priority, "priority", { nonEmpty: true, trim: true });
  if (has(input, "lifecycleState")) normalized.lifecycleState = string(input.lifecycleState, "lifecycleState", { nonEmpty: true, trim: true });
  if (has(input, "priority") && !TASK_PRIORITIES.includes(normalized.priority)) {
    throw new EntityValidationError("INVALID_PRIORITY", "priority", TASK_PRIORITIES.join(" | "), input.priority);
  }
  if (has(input, "lifecycleState") && !TASK_LIFECYCLE_STATES.includes(normalized.lifecycleState)) {
    throw new EntityValidationError("INVALID_LIFECYCLE_STATE", "lifecycleState", TASK_LIFECYCLE_STATES.join(" | "), input.lifecycleState);
  }
  if (has(input, "mainAgentId")) normalized.mainAgentId = optionalString(input.mainAgentId, "mainAgentId", { trim: true });
  if (has(input, "autoTitleEnabled")) {
    if (typeof input.autoTitleEnabled !== "boolean") {
      throw new EntityValidationError("INVALID_FIELD_TYPE", "autoTitleEnabled", "boolean", input.autoTitleEnabled);
    }
    normalized.autoTitleEnabled = input.autoTitleEnabled;
  }
  if (has(input, "coordinationEnabled")) {
    if (typeof input.coordinationEnabled !== "boolean") throw new EntityValidationError("INVALID_FIELD_TYPE", "coordinationEnabled", "boolean", input.coordinationEnabled);
    normalized.coordinationEnabled = input.coordinationEnabled;
  }

  if (operation === "create" && !has(input, "projectId")) {
    throw new EntityValidationError("INVALID_FIELD_TYPE", "projectId", "non-empty string", undefined, "Worker Session projectId is required.");
  }
  if (operation === "create" && !has(input, "title")) {
    throw new EntityValidationError("INVALID_FIELD_TYPE", "title", "non-empty string", undefined, "Worker Session title is required.");
  }
  return normalized;
}

export function associationError(code, field, expected, received, message) {
  return new EntityValidationError(code, field, expected, received, message);
}

export function validateEntityName(value, field = "name", entity = "Entity") {
  string(value, field, { nonEmpty: true });
  if (!isValidEntityTitle(value)) {
    throw new EntityValidationError(
      "INVALID_ENTITY_NAME",
      field,
      ENTITY_TITLE_RULE,
      value,
      `${entity} ${field}: ${ENTITY_TITLE_RULE}.`
    );
  }
  return value;
}

function assertRecord(value, field) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new EntityValidationError("INVALID_FIELD_TYPE", field, "object", value);
  }
}

function assertKnownFields(input, allowed, operation) {
  const allowedSet = new Set(allowed);
  const unknown = Object.keys(input).find((field) => !allowedSet.has(field));
  if (!unknown) return;
  throw new EntityValidationError(
    operation === "update" ? "UNKNOWN_PATCH_FIELD" : "UNKNOWN_FIELD",
    unknown,
    `one of: ${allowed.join(", ")}`,
    input[unknown],
    `Unknown field "${unknown}".`
  );
}

function string(value, field, options = {}) {
  if (typeof value !== "string") {
    throw new EntityValidationError("INVALID_FIELD_TYPE", field, options.nonEmpty ? "non-empty string" : "string", value);
  }
  const normalized = options.trim ? value.trim() : value;
  if (options.nonEmpty && !normalized) {
    throw new EntityValidationError("INVALID_FIELD_TYPE", field, "non-empty string", value);
  }
  return normalized;
}

function optionalString(value, field, options = {}) {
  if (value == null || value === "") return null;
  return string(value, field, { ...options, nonEmpty: true });
}

function stringArray(value, field, options = {}) {
  if (!Array.isArray(value)) {
    throw new EntityValidationError("INVALID_FIELD_TYPE", field, "array of strings", value);
  }
  const normalized = value.map((entry, index) => string(entry, `${field}[${index}]`, options));
  return [...new Set(normalized)];
}

function summarizeReceived(value) {
  if (value === undefined) return { type: "undefined" };
  if (value === null) return { type: "null" };
  if (Array.isArray(value)) {
    return {
      type: "array",
      length: value.length,
      preview: value.slice(0, 3).map((entry) => scalarPreview(entry))
    };
  }
  if (typeof value === "object") {
    return { type: "object", keys: Object.keys(value).slice(0, 8) };
  }
  return { type: typeof value, value: scalarPreview(value) };
}

function scalarPreview(value) {
  if (typeof value === "string") return value.length > 120 ? `${value.slice(0, 117)}...` : value;
  if (["number", "boolean"].includes(typeof value) || value == null) return value;
  return `<${typeof value}>`;
}

function has(input, field) {
  return Object.prototype.hasOwnProperty.call(input, field);
}
import { TASK_PRIORITIES, TASK_LIFECYCLE_STATES } from "./taskToolSchema.mjs";
