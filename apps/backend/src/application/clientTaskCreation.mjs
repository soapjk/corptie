import { validPermissions } from "../contracts/sessionPermissions.mjs";
import { createHash } from "node:crypto";
import { requireSessionOwner } from "./clientSessionOwnershipCommands.mjs";
import { deviceError, pairedDeviceActor } from "./clientDeviceAuthority.mjs";
import { validateWorkerSessionInput } from "../domain/projectTaskValidation.mjs";
import { taskHierarchyCapabilities } from "./taskHierarchyService.mjs";
import { normalizeSelection } from "../utils/newSessionDefaults.mjs";

const legacyTaskFields = ["projectId", "title", "mainAgentId"];
const taskFields = [...legacyTaskFields, "parentLogicalSessionId"];
const providerFields = ["providerId", "model", "reasoningLevel"];
const legacyFields = ["requestId", ...legacyTaskFields, ...providerFields];
const fields = [...legacyFields, "parentLogicalSessionId"];

// Resolve the public parent once. Only its current worker can own the child.
export async function resolveCreationParent(store, input) {
  const { parentLogicalSessionId, ...task } = input;
  if (Object.hasOwn(task, "parentWorkerSessionId")) throw deviceError("INVALID_TASK_CREATION", 400);
  if (parentLogicalSessionId == null) return task;
  const parent = await requireSessionOwner(store, parentLogicalSessionId, { creationParent: true });
  if (parent.logicalSessionId !== parentLogicalSessionId || parent.projectId !== task.projectId || !parent.isCurrentWorker)
    throw deviceError("SESSION_PARENT_SCOPE_MISMATCH", 403);
  return { ...task, parentWorkerSessionId: parent.logicalSessionId };
}

/** Read-only, Project-scoped choices; never expose configuration, paths, or Provider envelopes. */
export async function clientWorkerSessionCreationCatalog(api, identity, sourceID, query, projectID = null) {
  if ([...query.keys()].some(key => key !== "providerId") || query.getAll("providerId").length > 1) {
    throw deviceError("INVALID_QUERY", 400);
  }
  const providerId = query.get("providerId");
  if (providerId !== null && (!providerId.trim() || providerId.length > 512)) throw deviceError("INVALID_PROVIDER_ID", 400);
  if (!api.taskCreation?.options) throw deviceError("CAPABILITY_UNSUPPORTED", 409);
  if (projectID === "") throw deviceError("INVALID_PROJECT_ID", 400);
  const source = projectID === null ? await api.session(sourceID) : null;
  const sessionId = source?.sessionId ?? "";
  const projectId = projectID ?? source.session.projectId;
  const project = projectId ? await api.store.getProject(projectId) : null;
  if (!project) throw deviceError("PROJECT_REQUIRED", 409);
  const options = await api.taskCreation.options(sessionId, providerId);
  if (source) {
    const current = await api.session(sourceID);
    if (current.sessionId !== sessionId || current.session.projectId !== project.id) throw deviceError("SOURCE_SESSION_CHANGED", 409);
  }
  const currentProject = await api.store.getProject(project.id);
  if (!currentProject) throw deviceError("PROJECT_REQUIRED", 409);
  const providers = (options.providers ?? []).filter(row => typeof row.id === "string").map(row => ({
    id: row.id, name: typeof row.name === "string" ? row.name : row.id,
    available: row.available === true, reason: row.available === true ? null : "PROVIDER_CAPABILITY_UNAVAILABLE",
    supportsModels: row.supportsModels === true,
    supportsReasoning: row.supportsReasoning === true,
    supportsServiceTier: row.supportsServiceTier === true,
    supportsAccountUsage: row.supportsAccountUsage === true,
    ...(projectID !== null && row.supportsPermissions === true && { supportsPermissions: true })
  }));
  if (providerId !== null && !providers.some(row => row.id === providerId && row.available)) {
    throw deviceError("PROVIDER_CAPABILITY_UNAVAILABLE", 409);
  }
  const models = (options.models ?? []).filter(row => typeof row.id === "string").map(row => ({
    id: row.id, name: typeof row.name === "string" ? row.name : row.id,
    serviceTiers: Array.isArray(row.serviceTiers) ? row.serviceTiers
      .filter(tier => typeof tier?.id === "string" && typeof tier.name === "string")
      .map(({ id, name }) => ({ id, name })) : [],
    reasoningLevels: Array.isArray(row.reasoningLevels) ? row.reasoningLevels.filter(value => typeof value === "string") : [],
    defaultReasoningLevel: typeof row.defaultReasoningLevel === "string" ? row.defaultReasoningLevel : null
  }));
  const agents = (await Promise.all((currentProject.contributorAgentIds ?? []).map(id => api.store.getAgent(id)))).filter(Boolean)
    .map(agent => ({ id: agent.agentId ?? agent.id, name: agent.name }));
  const result = { schemaVersion: 1, sourceSessionId: sessionId, taskHierarchyCapabilities,
    project: { id: currentProject.id, name: currentProject.name }, agents, providers, providerId,
    ...(projectID !== null && options.permissionDefaults && { permissionDefaults: {
      sandbox: options.permissionDefaults.sandbox, approvalPolicy: options.permissionDefaults.approvalPolicy
    } }),
    ...(projectID !== null && options.childPermissionDefaults && { childPermissionDefaults: {
      sandbox: options.childPermissionDefaults.sandbox, approvalPolicy: options.childPermissionDefaults.approvalPolicy
    } }),
    ...(options.taskDefaults && { taskDefaults: normalizeSelection(options.taskDefaults) }),
    ...(options.childTaskDefaults && { childTaskDefaults: normalizeSelection(options.childTaskDefaults) }),
    defaultProviderId: options.configuredDefaultProviderId
      ?? (providers.some(row => row.id === options.defaultProviderId && row.available) ? options.defaultProviderId : null),
    models, currentModel: typeof options.currentModel === "string" ? options.currentModel : null,
    currentReasoningLevel: typeof options.currentReasoningLevel === "string" ? options.currentReasoningLevel : null };
  if (Buffer.byteLength(JSON.stringify(result)) > 1024 * 1024) throw deviceError("CATALOG_TOO_LARGE", 413);
  return result;
}

/** Device boundary only; creation and Provider operations remain in the shared application service. */
export async function createClientWorkerSession(api, identity, sourceID, input, revalidateIdentity = null, projectID = null) {
  // Only the authenticated Project route supplies projectID. A direct user has
  // no source Session. Keep that absence explicit in the receipt and journal.
  const direct = projectID !== null;
  if (direct && (!projectID || projectID !== input?.projectId)) throw deviceError("TASK_OUTSIDE_PROJECT", 403);
  if (identity?.kind === "local_user" || typeof identity?.deviceId !== "string" || !/^[A-Za-z0-9_:-]{1,128}$/.test(identity.deviceId))
    throw deviceError("INVALID_CREDENTIAL", 401);
  if (!input || typeof input !== "object" || Array.isArray(input)
      || Object.keys(input).some(key => !fields.includes(key) && key !== "permissions" && !(direct && key === "initialMessage"))
      || (input.permissions !== undefined && (!direct || !validPermissions(input.permissions, { presetOnly: identity.sshWorkspace !== true })))
      || !/^[A-Za-z0-9_-]{8,128}$/.test(input.requestId ?? "")) throw deviceError("INVALID_TASK_CREATION", 400);
  for (const key of [...taskFields, ...providerFields]) {
    if (key === "parentLogicalSessionId" && input[key] === null) continue;
    if (input[key] !== undefined && (typeof input[key] !== "string"
        || input[key].length > 512)) {
      throw deviceError("INVALID_TASK_CREATION", 400);
    }
  }
  for (const key of ["mainAgentId", "providerId"]) {
    if (!input[key]?.trim()) throw deviceError("INVALID_TASK_CREATION", 400);
  }
  // Keep the positional receipt format for requests that already omitted the
  // retired fields. Retired keys are rejected above, never persisted again.
  const fingerprint = createHash("sha256").update(JSON.stringify([direct ? null : sourceID, "create_task",
    ...(input.parentLogicalSessionId ? fields : legacyFields).flatMap(key => key === "title" ? [input[key] ?? null, null, null, null, null] : [input[key] ?? null]),
    ...(input.permissions ? [input.permissions.sandbox, input.permissions.approvalPolicy] : []),
    ...(input.initialMessage !== undefined ? [input.initialMessage] : [])])).digest("hex");
  const existing = await api.messageStore.readClientCommandReceipt(identity.deviceId, input.requestId);
  if (existing) {
    if (existing.payload_hash !== fingerprint) throw deviceError("IDEMPOTENCY_CONFLICT", 409);
    return api.receipt(identity, input.requestId);
  }
  const submit = input.initialMessage === undefined ? null : api.prepareCreationMessage(identity, input, revalidateIdentity);
  const creationFields = Object.fromEntries(taskFields.filter(key => input[key] !== undefined)
    .map(key => [key, input[key]]));
  const taskInput = validateWorkerSessionInput(await resolveCreationParent(api.store, creationFields), "create");
  if (!api.taskCreation) throw deviceError("CAPABILITY_UNSUPPORTED", 409);
  const source = direct ? null : await api.session(sourceID);
  const sessionId = source?.sessionId ?? "";
  if (!direct && source.session.projectId !== taskInput.projectId) throw deviceError("TASK_OUTSIDE_PROJECT", 403);
  const project = await api.store.getProject(taskInput.projectId);
  if (!project) {
    throw deviceError("TASK_OUTSIDE_PROJECT", 403);
  }
  if (!(await api.store.getAgent(taskInput.mainAgentId))) throw deviceError("AGENT_NOT_FOUND", 404);
  const provider = Object.fromEntries(providerFields.filter(key => input[key] !== undefined).map(key => [key, input[key]]));
  if (input.permissions) provider.permissions = input.permissions;
  if (input.initialMessage?.reasoningLevel) provider.reasoningLevel = input.initialMessage.reasoningLevel;
  if (input.initialMessage?.serviceTier) provider.serviceTier = input.initialMessage.serviceTier;
  await api.store.assertParentForCreate?.({ ...taskInput });
  const actor = direct ? pairedDeviceActor(identity) : null;
  await api.taskCreation.validate(sessionId, { taskInput, ...provider, ...(direct ? { actor } : {}) });
  if (revalidateIdentity) {
    const current = revalidateIdentity();
    if (current.deviceId !== identity.deviceId) throw deviceError("INVALID_CREDENTIAL", 401);
    identity = current;
  }
  // Recheck scope after asynchronous preflight, before claiming or dispatching.
  if (direct) {
    const current = await api.store.getProject(projectID);
    if (!current?.contributorAgentIds?.includes(taskInput.mainAgentId)) throw deviceError("AGENT_OUTSIDE_PROJECT", 403);
  } else {
    const currentSession = await api.session(sourceID);
    if (currentSession.sessionId !== sessionId || currentSession.session.projectId !== taskInput.projectId) {
      throw deviceError("SOURCE_SESSION_CHANGED", 409);
    }
  }
  if (!(await api.store.getAgent(taskInput.mainAgentId))) {
    throw deviceError("AGENT_NOT_FOUND", 404);
  }
  const claim = await api.messageStore.claimClientCommandReceipt({ principal: identity.deviceId, requestId: input.requestId,
    sessionId, kind: "create_task", fingerprint });
  if (!claim.inserted) return api.receipt(identity, input.requestId);
  const key = `${identity.deviceId}:${input.requestId}`;
  api.inFlight.add(key);
  try {
    const operationID = `device-task:${createHash("sha256").update(key).digest("hex")}`;
    const result = await api.taskCreation.create(sessionId, { taskInput, ...provider, operationID,
      ...(direct ? { actor, revalidate: () => {
        if (revalidateIdentity && revalidateIdentity().deviceId !== identity.deviceId) throw deviceError("INVALID_CREDENTIAL", 401);
      } } : {}) });
    const session = result?.session;
    const workerSessionId = session?.workerSessionId;
    if (typeof workerSessionId !== "string" || !/^(logical|session):\S{1,504}$/.test(workerSessionId)
        || !session.id || typeof session.id !== "string" || session.sessionKind !== "worker"
        || session.logicalSessionId !== workerSessionId || session.awaitingStartupBinding
        || session.projectId !== taskInput.projectId || session.agentId !== taskInput.mainAgentId
        || (session.parentLogicalSessionId ?? null) !== (taskInput.parentWorkerSessionId ?? null)
        || (direct && result.logicalSessionId !== workerSessionId)) {
      throw new Error("Worker Session creation returned a different or incomplete binding");
    }
    if (submit) {
      if (result.idempotentReplay) throw deviceError("SESSION_ALREADY_CREATED", 409);
      await submit(session);
    }
    await api.update(identity.deviceId, input.requestId, "completed", null,
      { workerSessionId, sessionId: session.id, projectId: taskInput.projectId,
        ...(direct ? { logicalSessionId: workerSessionId } : {}) });
  } catch (error) {
    // The Task may already exist even if companion Session startup failed.
    // Never represent a partial write as a pre-dispatch rejection or auto-replay it.
    const saved = error.workerSessionId ? await api.store.getWorkerSession(error.workerSessionId) : null;
    if (saved?.project_id === taskInput.projectId && error.startupOperationId && !error.creationPending) {
      await api.update(identity.deviceId, input.requestId, "failed", error.code,
        { workerSessionId: saved.id, projectId: saved.project_id, sessionId: "", startupOperationId: error.startupOperationId });
    } else if (submit) {
      const code = /^[A-Z][A-Z0-9_]{2,63}$/.test(error.code) ? error.code : "TASK_CREATION_FAILED";
      await api.update(identity.deviceId, input.requestId, "failed", code);
    } else if (error.taskCreationRejectedBeforePersistence === true || error.creationRecovery?.status === "failed") {
      await api.update(identity.deviceId, input.requestId, "rejected", error.code ?? "TASK_CREATION_REJECTED");
    } else await api.update(identity.deviceId, input.requestId, "failed", "TASK_CREATION_OUTCOME_UNCERTAIN");
  } finally { api.inFlight.delete(key); }
  return api.receipt(identity, input.requestId);
}
