import {
  normalizeCodexApprovalPolicy,
  normalizeCodexSandbox
} from "./codexPermissions.mjs";

export function normalizeNewSessionDefaults(input = {}) {
  return {
    sandbox: normalizeCodexSandbox(input.sandbox),
    approvalPolicy: normalizeCodexApprovalPolicy(input.approvalPolicy),
    ...(input.permissionOverrides && { permissionOverrides: input.permissionOverrides }),
    codexModel: nonEmptyText(input.codexModel),
    codexReasoningLevel: nonEmptyText(input.codexReasoningLevel)?.toLowerCase() ?? null,
    claudeModel: nonEmptyText(input.claudeModel),
    ...(input.taskCreation ? { taskCreation: normalizeTaskCreationDefaults(input.taskCreation) } : {})
  };
}

export const creationScenes = Object.freeze(["chat", "childTask", "shadow", "projectChat", "temporaryProcessing"]);

export function taskCreationScene(task) {
  if (task?.processing_source || task?.processingSource) return "temporaryProcessing";
  return task?.parent_logical_session_id || task?.parentWorkerSessionId ? "childTask" : "task";
}

export function normalizeSelection(input = {}) {
  input ??= {};
  return { providerId: nonEmptyText(input.providerId), model: nonEmptyText(input.model),
    reasoningLevel: nonEmptyText(input.reasoningLevel)?.toLowerCase() ?? null,
    ...(["fast", "priority", "default"].includes(input.serviceTier) && { serviceTier: input.serviceTier }) };
}

// The ordinary task selection and permission overrides are independent.
export function creationPermissions(defaults = {}, scene) {
  const value = defaults.permissionOverrides?.[scene] ?? defaults;
  return { sandbox: normalizeCodexSandbox(value.sandbox), approvalPolicy: normalizeCodexApprovalPolicy(value.approvalPolicy) };
}
export function normalizeTaskCreationDefaults(input = {}) {
  const scenes = {};
  for (const scene of creationScenes) {
    if (input?.scenes?.[scene]) scenes[scene] = normalizeSelection(input.scenes[scene]);
  }
  return { ...normalizeSelection(input), ...(Object.keys(scenes).length && { scenes }) };
}

export function creationSelection(defaults, scene) {
  const saved = defaults?.taskCreation;
  return normalizeSelection(saved?.scenes?.[scene] ?? (scene === "shadow" ? null : saved));
}

// Capture the selection in the durable request. A legacy shadow follows its
// owner, including an owner's explicit model, until configured independently.
export function shadowCreationDefaults(defaults, providerId, external) {
  const selection = defaults?.taskCreation?.scenes?.shadow;
  // Both kinds of shadow execute under the owner's delegation.
  const permissions = external?.sandbox && external?.approvalPolicy
    ? { sandbox: external.sandbox, approvalPolicy: external.approvalPolicy } : {};
  if (selection?.providerId) return { ...normalizeSelection(selection), ...permissions };
  return { providerId, ...permissions, model: external?.currentModel ?? null,
    reasoningLevel: external?.currentReasoningLevel ?? null,
    ...(external?.currentServiceTier && { serviceTier: external.currentServiceTier }) };
}

// Never carry one Provider's model into another Provider's explicit override.
export function resolveTaskCreationDefaults(request = {}, defaults = {}, fallbackProviderId = null, scene = "task") {
  const saved = creationSelection(defaults, scene);
  const providerId = nonEmptyText(request.providerId) ?? saved.providerId ?? fallbackProviderId;
  const sameProvider = providerId === saved.providerId;
  const sameModel = !nonEmptyText(request.model) || request.model.trim() === saved.model;
  const serviceTier = nonEmptyText(request.serviceTier) ?? (sameProvider && sameModel ? saved.serviceTier : null);
  return { providerId,
    ...((defaults.sandbox || defaults.permissionOverrides?.[scene]) && { permissions: creationPermissions(defaults, scene) }),
    model: nonEmptyText(request.model) ?? (sameProvider ? saved.model : null),
    reasoningLevel: nonEmptyText(request.reasoningLevel) ?? (sameProvider && sameModel ? saved.reasoningLevel : null),
    ...(serviceTier && { serviceTier }) };
}

export function resolveNewCodexRuntimeConfig({
  request = {},
  defaults = {},
  currentConfig = {},
  models = []
} = {}) {
  const normalizedDefaults = normalizeNewSessionDefaults(defaults);
  const model = firstText(
    request.model,
    normalizedDefaults.codexModel,
    currentConfig.model,
    models[0]?.id
  );
  const selectedModel = models.find((candidate) => candidate?.id === model) ?? null;
  const reasoningLevels = Array.isArray(selectedModel?.reasoningLevels)
    ? selectedModel.reasoningLevels.map((level) => nonEmptyText(level)?.toLowerCase()).filter(Boolean)
    : [];
  const requestedReasoning = firstText(
    request.reasoningLevel,
    normalizedDefaults.codexReasoningLevel,
    currentConfig.reasoningLevel
  )?.toLowerCase() ?? null;
  const defaultReasoning = nonEmptyText(selectedModel?.defaultReasoningLevel)?.toLowerCase() ?? null;

  let reasoningLevel = requestedReasoning;
  if (reasoningLevels.length > 0 && !reasoningLevels.includes(reasoningLevel)) {
    reasoningLevel = reasoningLevels.includes(defaultReasoning)
      ? defaultReasoning
      : (reasoningLevels.includes("medium") ? "medium" : reasoningLevels[0]);
  } else if (!reasoningLevel) {
    reasoningLevel = defaultReasoning;
  }

  return {
    model,
    reasoningLevel
  };
}

function firstText(...values) {
  for (const value of values) {
    const normalized = nonEmptyText(value);
    if (normalized) return normalized;
  }
  return null;
}

function nonEmptyText(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}
