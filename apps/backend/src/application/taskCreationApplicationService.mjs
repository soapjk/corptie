import {isWorkspaceOutcomeUnknown} from "./projectWorkspaceOutcome.mjs";
import { createHash } from "node:crypto";
import { decodeTaskAssigneeId, isDirectTaskCreator } from "../contracts/projectSessionStartCommand.mjs";
import { resolveTaskCreationDefaults, taskCreationScene } from "../utils/newSessionDefaults.mjs";
import { TaskWorktreeHierarchyService } from "./taskWorktreeHierarchyService.mjs";

const creations = new WeakMap();

export async function createAndStartWorkerSession(input) {
  const store = input.projectService?.store;
  if (!store) return createAndStartWorkerSessionOnce(input);
  let active = creations.get(store);
  if (!active) { active = new Map(); creations.set(store, active); }
  const key = JSON.stringify([input.sourceSessionId, input.idempotencyKey]);
  const fingerprint = JSON.stringify([Object.entries(input.taskInput ?? {}).sort(), input.providerId, input.model, input.reasoningLevel, input.serviceTier,
    input.permissions?.sandbox, input.permissions?.approvalPolicy, input.runtimeConfiguration]);
  const existing = active.get(key);
  if (existing) {
    if (existing.fingerprint !== fingerprint || JSON.stringify(existing.initialMessage) !== JSON.stringify(input.initialMessage))
      throw coded("IDEMPOTENCY_CONFLICT", "Task creation input changed while creation is pending.", 409);
    return existing.promise;
  }
  const entry = { fingerprint, initialMessage: input.initialMessage };
  // Keep first-message admission inside the same in-flight create. A second
  // request cannot use an existing worker ID to send another initial message.
  entry.promise = createAndStartWorkerSessionOnce(input).then(async result => {
    if (input.submit) {
      if (result.idempotentReplay) throw coded("SESSION_ALREADY_CREATED", "会话已存在，未重发首条消息。", 409);
      await input.submit(result.session);
    }
    return result;
  });
  active.set(key, entry);
  try { return await entry.promise; }
  finally { if (active.get(key) === entry) active.delete(key); }
}

async function createAndStartWorkerSessionOnce({
  projectService,
  startProjectSession,
  taskInput,
  creationOrigin,
  sourceSessionId,
  providerId,
  defaultProviderId,
  model,
  reasoningLevel,
  permissions,
  serviceTier,
  idempotencyKey,
  runtimeConfiguration = null,
  revalidate = () => {},
  verifyExistingSession = null,
  persistTask = null,
  settings = () => ({})
}) {
  if (!projectService || typeof startProjectSession !== "function" || typeof projectService.store?.markWorkerSessionCreationPending !== "function") {
    throw coded("CAPABILITY_UNAVAILABLE", "TaskSession creation and startup are unavailable.", 503);
  }
  const source = required(sourceSessionId, "sourceSessionId");
  const runtime = runtimeConfiguration ?? resolveTaskCreationDefaults({ providerId, model, reasoningLevel, serviceTier },
    settings().newSessionDefaults ?? {}, defaultProviderId, taskCreationScene(taskInput));
  if (isDirectTaskCreator(source)) permissions ??= runtime.permissions;
  const provider = required(runtime.providerId, "providerId");
  const operationKey = required(idempotencyKey, "idempotencyKey");
  const normalizedWorkerSessionInput = {
    ...taskInput,
    id: taskInput?.id ?? stableWorkerSessionId(source, operationKey)
  };
  if (normalizedWorkerSessionInput.mainAgentId != null) {
    normalizedWorkerSessionInput.mainAgentId = decodeTaskAssigneeId(normalizedWorkerSessionInput.mainAgentId);
  }
  if (!/^session:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(normalizedWorkerSessionInput.id))
    throw coded("INVALID_WORKER_SESSION_ID", "A new TaskSession requires a session UUID.", 400);
  let persisted;
  if (normalizedWorkerSessionInput.parentWorkerSessionId && !(await projectService.store.getWorkerSession(normalizedWorkerSessionInput.id))) {
    await revalidate();
    await new TaskWorktreeHierarchyService({ store: projectService.store }).validateCreate(normalizedWorkerSessionInput)
      .then(() => projectService.prepareParentForChild?.(normalizedWorkerSessionInput))
      .catch(error => { error.taskCreationRejectedBeforePersistence = true; throw error; });
  }
  if (persistTask) {
    await revalidate();
    persisted = await persistTask();
  } else {
    const existing = await projectService.store.getWorkerSession(normalizedWorkerSessionInput.id);
    if (existing) {
      assertWorkerSessionCreationReplay(existing, normalizedWorkerSessionInput);
      persisted = { task: existing, idempotentReplay: true };
    } else {
      await revalidate();
      persisted = {
        task: await projectService.createWorkerSession(normalizedWorkerSessionInput, { creationOrigin, creationPending: true }),
        idempotentReplay: false
      };
    }
  }
  const workerSessionId = persisted.task?.id;
  try {
    // Creation emits synchronous domain events. Use their committed projection,
    // not the pre-event object, while refusing changes to the creation intent.
    const task = await projectService.store.getWorkerSession(persisted.task?.id) ?? persisted.task;
    if (task.project_id !== persisted.task.project_id || task.parent_logical_session_id !== persisted.task.parent_logical_session_id
        || task.role_id !== persisted.task.role_id) {
      throw coded("ENTITY_CREATION_CONFLICT", "Task startup target changed during creation.", 409);
    }
    const agentId = task?.role_id ?? task?.mainAgentId;
    if (!workerSessionId || !agentId) {
      throw coded("TASK_AGENT_REQUIRED", "Task creation requires an assigned role.", 400);
    }

    let pending;
    if (task.legacy_session_id) {
      await revalidate();
      const pair = await projectService.store.readWorkerSessionCreationPair(workerSessionId, task.legacy_session_id);
      if (!pair.session.awaitingStartupBinding) {
        const proof = verifyExistingSession ? await verifyExistingSession(pair.task, pair.session) : null;
        await revalidate();
        await publish(projectService, workerSessionId, pair.session.id);
        return { task: await projectService.getWorkerSession(workerSessionId), session: pair.session,
          start: proof, idempotentReplay: true };
      }
      // A blocked projection is not a successful start. Resume only its recorded reservation.
      const reservation = await projectService.store.readStartupReservation(pair.session.id);
      if (reservation?.workerSessionId !== workerSessionId || reservation.sessionId !== pair.session.id
          || reservation.projectId !== task.project_id)
        throw coded("TASK_SESSION_BINDING_INCOMPLETE", "Startup reservation changed.", 409);
      pending = pair.task;
    } else {
      await revalidate();
      pending = await projectService.store.markWorkerSessionCreationPending(workerSessionId, { projectId: task.project_id,
        parentWorkerSessionId: task.parent_logical_session_id ?? null, agentId, requestedTitle: normalizedWorkerSessionInput.title });
    }
    await revalidate();
    const started = await startProjectSession({
      workerSessionId,
      assigneeAgentId: agentId,
      providerId: provider,
      ...(runtime.model != null ? { model: runtime.model } : {}),
      ...(runtime.reasoningLevel != null ? { reasoningLevel: runtime.reasoningLevel } : {}),
      ...(runtime.serviceTier != null ? { serviceTier: runtime.serviceTier } : {}),
      ...(permissions && { permissions }),
      title: pending.title,
      idempotencyKey: `session-create:${operationKey}`,
      sourceSessionId: source,
      dispatchInitialTurn: false
    }).catch(error => {
      if (error.startup?.status === "failed") {
        error.workerSessionId = workerSessionId;
        error.startupOperationId = error.startup.startupOperationId;
      }
      throw error;
    });
    if (started?.status !== "ready") {
      const error = coded(started?.error?.code ?? "START_NOT_READY", started?.error?.message ?? "Task creation did not produce a ready Session binding.", 409);
      error.creationPending = started?.status === "pending";
      error.retryable = error.creationPending || started?.error?.retryable === true;
      error.workerSessionId = workerSessionId;
      error.startupOperationId = started?.startupOperationId;
      error.stage = started?.error?.stage;
      throw error;
    }
    if (!started?.session) {
      throw coded("START_SESSION_UNRESOLVED", "TaskSession startup did not return its runtime projection.", 500);
    }
    const pair = await projectService.store.readWorkerSessionCreationPair(workerSessionId, started.session.id);
    if (pair.session.awaitingStartupBinding || (pair.session.logicalSessionId && pair.session.logicalSessionId !== workerSessionId))
      throw coded("TASK_SESSION_BINDING_INCOMPLETE", "The reserved projection is not bound.", 409);
    const proof = verifyExistingSession ? await verifyExistingSession(pair.task, pair.session) : null;
    await revalidate();
    await publish(projectService, workerSessionId, pair.session.id);
    return {
      task: await projectService.getWorkerSession(workerSessionId),
      session: pair.session,
      start: started.receipt ?? proof ?? null,
      idempotentReplay: persisted.idempotentReplay === true || started.idempotentReplay === true
    };
  } catch (error) {
    // Keep failed rows as exact retry/audit evidence, never ordinary Tasks.
    // Do not delete a Session or Worktree based on a partially returned object.
    if(isWorkspaceOutcomeUnknown(error)){
      error.creationPending=true;
      error.creationRecovery={...error.creationRecovery,workerSessionId,status:'reconciliation_required',retryable:false};
      throw error;
    }
    const recovery = await projectService.store.recordWorkerSessionCreationFailure(workerSessionId, {
      pending: error.creationPending === true, code: error.code ?? "TASK_CREATION_FAILED"
    });
    // A persisted placeholder proves ownership only. It does not prove that
    // startup succeeded, even when the pair was observed during compensation.
    const status = recovery.status === "binding_ready" && recovery.session?.awaitingStartupBinding
      ? (error.creationPending ? "pending" : "failed") : recovery.status;
    if (recovery.task && recovery.status !== "binding_ready")
      projectService.emit?.("WorkerSessionChanged", recovery.task, error.creationPending ? "creation-pending" : "creation-failed");
    error.creationRecovery = { ...error.creationRecovery, workerSessionId, status, retryable: error.retryable === true };
    throw error;
  }
}

async function publish(projectService,workerSessionId,sessionId){
 const result=await projectService.store.commitWorkerSessionCreationReady(workerSessionId,sessionId);
 if(result.changed)projectService.emit?.('WorkerSessionChanged',result.task,'creation-ready');
}

function stableWorkerSessionId(sourceSessionId, idempotencyKey) {
  // Deterministic UUIDv8 keeps retries on the original reservation even after restart.
  const bytes = createHash("sha256").update(sourceSessionId).update("\0").update(idempotencyKey).digest();
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex", 0, 16);
  return `session:${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function required(value, field) {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (!normalized) throw coded("INVALID_INPUT", `${field} is required.`, 400);
  return normalized;
}

function assertWorkerSessionCreationReplay(existing, input) {
  if ((existing?.parent_logical_session_id ?? existing?.parentWorkerSessionId ?? null) !== (input.parentWorkerSessionId ?? null)) {
    throw coded("ENTITY_CREATION_CONFLICT", "Task creation parent differs from the original request.", 409);
  }
  // Once a Worker is bound the presentation title follows the Session.
  // Older Tasks without a saved request still use the original comparison.
  const request = existing.creation_intent_json ? JSON.parse(existing.creation_intent_json)?.request : null;
  const comparisons = [
    ["projectId", existing.project_id, input.projectId],
    ["title", request?.title ?? existing.title, input.title],
    ["mainAgentId", existing.role_id, input.mainAgentId]
  ];
  const mismatch = comparisons.find(([, stored, requested]) =>
    requested != null && String(stored ?? "") !== String(requested)
  );
  if (mismatch) {
    throw coded(
      "ENTITY_CREATION_CONFLICT",
      `Task ${existing.id} already exists with different ${mismatch[0]}.`,
      409
    );
  }
}

function coded(code, message, statusCode) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
}
