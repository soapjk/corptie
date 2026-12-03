import { validateMemoryClassification } from "./memoryTaxonomy.mjs";

// 记忆字段校验：ownerType/ownerId/kind/content 必填，缺失即 400（防 owner_id=null 撞 NOT NULL）。
export function validateMemoryInput(input = {}, store) {
  rejectUnknownFields(input, new Set(["ownerType", "ownerId", "kind", "content", "tags", "sourceSessionId",
    "primaryTopic", "secondaryTopics", "keywords", "appliesTo", "deliveryMode", "preferenceScope"]));
  const required = [
    ["ownerType", input.ownerType],
    ["ownerId", input.ownerId],
    ["kind", input.kind],
    ["content", input.content]
  ];
  for (const [field, value] of required) {
    if (value == null || String(value).trim() === "") {
      throw apiError("INVALID_INPUT", `Field "${field}" is required.`, 400);
    }
  }
  if (!["global", "agent", "project", "task"].includes(input.ownerType)) {
    throw apiError("INVALID_MEMORY_SCOPE", `Unsupported memory ownerType: ${input.ownerType}`, 400);
  }
  if (!["skill", "procedure", "dev_experience", "fact", "lesson", "preference", "feedback", "episodic"].includes(input.kind)) {
    throw apiError("INVALID_MEMORY_KIND", `Unsupported memory kind: ${input.kind}`, 400);
  }
  if (input.tags != null && (!Array.isArray(input.tags)
    || input.tags.some((tag) => typeof tag !== "string" || !tag.trim()))) {
    throw apiError("INVALID_INPUT", "tags must be an array of non-empty strings.", 400);
  }
  validateMemoryClassification(input);
  validateMemoryOwnerReference(store, input.ownerType, input.ownerId);
  if (input.ownerType === "task" && (typeof input.sourceSessionId !== "string" || !input.sourceSessionId.trim())) {
    throw apiError(
      "INVALID_MEMORY_SOURCE_SESSION",
      "sourceSessionId is required for task memories.",
      400
    );
  }
  if (input.ownerType === "task"
    && store.getTask(input.ownerId).current_session_id !== input.sourceSessionId.trim()) {
    throw apiError(
      "INVALID_MEMORY_SOURCE_SESSION",
      "sourceSessionId must be the Task's current bound Worker Session.",
      400
    );
  }
}

export function validateMemoryOwnerReference(store, ownerType, ownerId) {
  const normalizedOwnerId = typeof ownerId === "string" ? ownerId.trim() : "";
  if (!normalizedOwnerId) throw apiError("INVALID_INPUT", "ownerId is required.", 400);
  if (ownerType === "global") {
    if (normalizedOwnerId !== "user:local") throw apiError("INVALID_MEMORY_SCOPE", "Invalid global Memory owner.", 400);
    return;
  }
  const record = ownerType === "agent"
    ? store.getAgent(normalizedOwnerId)
    : ownerType === "project"
      ? store.getProject(normalizedOwnerId)
      : ownerType === "task"
        ? store.getTask(normalizedOwnerId)
        : null;
  if (!record) {
    const code = ownerType === "agent" ? "AGENT_NOT_FOUND"
      : ownerType === "project" ? "PROJECT_NOT_FOUND"
        : ownerType === "task" ? "TASK_NOT_FOUND" : "INVALID_MEMORY_SCOPE";
    throw apiError(code, `${ownerType} owner not found: ${normalizedOwnerId}`, code.endsWith("NOT_FOUND") ? 404 : 400);
  }
}

export function validateMemoryRecallScope(store, scope) {
  if (!scope.agentId) throw apiError("INVALID_INPUT", "agentId is required.", 400);
  validateMemoryOwnerReference(store, "agent", scope.agentId);
  if (scope.projectId) validateMemoryOwnerReference(store, "project", scope.projectId);
  if (scope.taskId) {
    validateMemoryOwnerReference(store, "task", scope.taskId);
    const task = store.getTask(scope.taskId);
    if (!scope.projectId || task.project_id !== scope.projectId) {
      throw apiError("MEMORY_SCOPE_MISMATCH", "Task does not belong to the requested Project.", 400);
    }
  }
  if (scope.sessionId) {
    const session = store.getSession(scope.sessionId);
    if (!session) throw apiError("SESSION_NOT_FOUND", `Session not found: ${scope.sessionId}`, 404);
    if (session.agentId !== scope.agentId || (scope.projectId && session.projectId !== scope.projectId)
      || (scope.taskId && session.taskId !== scope.taskId)) {
      throw apiError("MEMORY_SCOPE_MISMATCH", "Session does not match the requested Memory scope.", 400);
    }
  }
}


function rejectUnknownFields(input, allowed) {
  for (const field of Object.keys(input ?? {})) if (!allowed.has(field)) throw apiError("INVALID_INPUT", `Unknown field "${field}".`, 400);
}
function apiError(code, message, statusCode) { return Object.assign(new Error(message), { code, statusCode }); }
