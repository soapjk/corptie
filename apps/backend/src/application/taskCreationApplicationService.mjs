import {isWorkspaceOutcomeUnknown} from "./projectWorkspaceOutcome.mjs";
import { createHash } from "node:crypto";
import { decodeTaskAssigneeId } from "../contracts/projectSessionStartCommand.mjs";
import { resolveTaskCreationDefaults, taskCreationScene } from "../utils/newSessionDefaults.mjs";
import { TaskWorktreeHierarchyService } from "./taskWorktreeHierarchyService.mjs";

const creations = new WeakMap();

export async function createTaskAndSession(input) {
  const store = input.projectService?.store;
  if (!store) return createTaskAndSessionOnce(input);
  let active = creations.get(store);
  if (!active) { active = new Map(); creations.set(store, active); }
  const key = JSON.stringify([input.sourceSessionId, input.idempotencyKey]);
  const fingerprint = JSON.stringify([Object.entries(input.taskInput ?? {}).sort(), input.providerId, input.model, input.reasoningLevel, input.runtimeConfiguration]);
  const existing = active.get(key);
  if (existing) {
    if (existing.fingerprint !== fingerprint) throw coded("IDEMPOTENCY_CONFLICT", "Task creation input changed while creation is pending.", 409);
    return existing.promise;
  }
  const entry = { fingerprint };
  entry.promise = createTaskAndSessionOnce(input);
  active.set(key, entry);
  try { return await entry.promise; }
  finally { if (active.get(key) === entry) active.delete(key); }
}

async function createTaskAndSessionOnce({
  projectService,
  startProjectSession,
  taskInput,
  creationOrigin,
  sourceSessionId,
  providerId,
  defaultProviderId,
  model,
  reasoningLevel,
  idempotencyKey,
  runtimeConfiguration = null,
  revalidate = () => {},
  verifyExistingSession = null,
  persistTask = null,
  settings = () => ({})
}) {
  if (!projectService || typeof startProjectSession !== "function" || typeof projectService.store?.markTaskCreationPending !== "function") {
    throw coded("CAPABILITY_UNAVAILABLE", "Task creation and Session startup are unavailable.", 503);
  }
  const source = required(sourceSessionId, "sourceSessionId");
  const runtime = runtimeConfiguration ?? resolveTaskCreationDefaults({ providerId, model, reasoningLevel },
    settings().newSessionDefaults ?? {}, defaultProviderId, taskCreationScene(taskInput));
  const provider = required(runtime.providerId, "providerId");
  const operationKey = required(idempotencyKey, "idempotencyKey");
  const normalizedTaskInput = {
    ...taskInput,
    id: taskInput?.id ?? stableTaskId(source, operationKey)
  };
  if (normalizedTaskInput.mainAgentId != null) {
    normalizedTaskInput.mainAgentId = decodeTaskAssigneeId(normalizedTaskInput.mainAgentId);
  }
  let persisted;
  if (normalizedTaskInput.parentTaskId && !(await projectService.store.getTask(normalizedTaskInput.id))) {
    await revalidate();
    await new TaskWorktreeHierarchyService({ store: projectService.store }).validateCreate(normalizedTaskInput)
      .then(() => projectService.prepareParentForChild?.(normalizedTaskInput))
      .catch(error => { error.taskCreationRejectedBeforePersistence = true; throw error; });
  }
  if (persistTask) {
    await revalidate();
    persisted = await persistTask();
  } else {
    const existing = await projectService.store.getTask(normalizedTaskInput.id);
    if (existing) {
      assertTaskCreationReplay(existing, normalizedTaskInput);
      persisted = { task: existing, idempotentReplay: true };
    } else {
      await revalidate();
      persisted = {
        task: await projectService.createTask(normalizedTaskInput, { creationOrigin, creationPending: true }),
        idempotentReplay: false
      };
    }
  }
  const taskId = persisted.task?.id;
  try {
    // Creation emits synchronous domain events. Use their committed projection,
    // not the pre-event object, while refusing changes to the creation intent.
    const task = await projectService.store.getTask(persisted.task?.id) ?? persisted.task;
    if (task.project_id !== persisted.task.project_id || task.parent_task_id !== persisted.task.parent_task_id
        || task.main_agent_id !== persisted.task.main_agent_id) {
      throw coded("ENTITY_CREATION_CONFLICT", "Task startup target changed during creation.", 409);
    }
    const agentId = task?.main_agent_id ?? task?.mainAgentId;
    if (!taskId || !agentId) {
      throw coded("TASK_AGENT_REQUIRED", "Task creation requires an assigned role.", 400);
    }

    const existingSessionId = task.current_session_id ?? task.currentSessionId;
    if (existingSessionId) {
      const existingSession = await projectService.store.getSession(existingSessionId);
      if (existingSession) {
        await revalidate();
        const pair = await projectService.store.readTaskCreationPair(taskId, existingSession.id);
        const proof = verifyExistingSession ? await verifyExistingSession(pair.task, pair.session) : null;
        await revalidate();
        await publish(projectService, taskId, pair.session.id);
        return {
          task: await projectService.getTask(taskId),
          session: pair.session,
          start: proof,
          idempotentReplay: true
        };
      }
    }

    await revalidate();
    const pending = await projectService.store.markTaskCreationPending(taskId, { projectId: task.project_id,
      parentTaskId: task.parent_task_id ?? null, agentId, requestedTitle: normalizedTaskInput.title });
    const started = await startProjectSession({
      taskId,
      assigneeAgentId: agentId,

      providerId: provider,
      ...(runtime.model != null ? { model: runtime.model } : {}),
      ...(runtime.reasoningLevel != null ? { reasoningLevel: runtime.reasoningLevel } : {}),
      ...(runtime.serviceTier != null ? { serviceTier: runtime.serviceTier } : {}),
      title: pending.title,
      idempotencyKey: `task-create:${operationKey}`,
      sourceSessionId: source,
      dispatchInitialTurn: false
    }).catch(error => {
      if (error.startup?.status === "failed") {
        error.taskId = taskId;
        error.startupOperationId = error.startup.startupOperationId;
      }
      throw error;
    });
    if (started?.status !== "ready") {
      const error = coded(started?.error?.code ?? "START_NOT_READY", started?.error?.message ?? "Task creation did not produce a ready Session binding.", 409);
      error.creationPending = started?.status === "pending";
      error.retryable = error.creationPending || started?.error?.retryable === true;
      error.taskId = taskId;
      error.startupOperationId = started?.startupOperationId;
      error.stage = started?.error?.stage;
      throw error;
    }
    if (!started?.session) {
      throw coded("START_SESSION_UNRESOLVED", "Task creation did not return its companion Session.", 500);
    }
    const pair = await projectService.store.readTaskCreationPair(taskId, started.session.id);
    const proof = verifyExistingSession ? await verifyExistingSession(pair.task, pair.session) : null;
    await revalidate();
    await publish(projectService, taskId, pair.session.id);
    return {
      task: await projectService.getTask(taskId),
      session: pair.session,
      start: started.receipt ?? proof ?? null,
      idempotentReplay: persisted.idempotentReplay === true || started.idempotentReplay === true
    };
  } catch (error) {
    // Keep failed rows as exact retry/audit evidence, never ordinary Tasks.
    // Do not delete a Session or Worktree based on a partially returned object.
    if(isWorkspaceOutcomeUnknown(error)){
      error.creationPending=true;
      error.creationRecovery={...error.creationRecovery,taskId,status:'outcome_unknown',retryable:false};
      throw error;
    }
    const recovery=await projectService.store.recordTaskCreationFailure(taskId,{pending:error.creationPending===true,code:error.code??'TASK_CREATION_FAILED'});
    if(recovery.task&&recovery.status!=='binding_ready')projectService.emit?.('TaskChanged',recovery.task,error.creationPending?'creation-pending':'creation-failed');
    error.creationRecovery={...error.creationRecovery,taskId,status:recovery.status,retryable:error.retryable===true};
    throw error;
  }
}

async function publish(projectService,taskId,sessionId){
 const result=await projectService.store.commitTaskCreationReady(taskId,sessionId);
 if(result.changed)projectService.emit?.('TaskChanged',result.task,'creation-ready');
}

function stableTaskId(sourceSessionId, idempotencyKey) {
  const digest = createHash("sha256")
    .update(sourceSessionId)
    .update("\0")
    .update(idempotencyKey)
    .digest("hex");
  return `task:create:${digest}`;
}

function required(value, field) {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (!normalized) throw coded("INVALID_INPUT", `${field} is required.`, 400);
  return normalized;
}

function assertTaskCreationReplay(existing, input) {
  if ((existing?.parent_task_id ?? existing?.parentTaskId ?? null) !== (input.parentTaskId ?? null)) {
    throw coded("ENTITY_CREATION_CONFLICT", "Task creation parent differs from the original request.", 409);
  }
  // Once a Worker is bound the presentation title follows the Session.
  // Older Tasks without a saved request still use the original comparison.
  const request = existing.creation_intent_json ? JSON.parse(existing.creation_intent_json)?.request : null;
  const comparisons = [
    ["projectId", existing.project_id, input.projectId],
    ["title", request?.title ?? existing.title, input.title],
    ["priority", existing.priority, input.priority],
    ["mainAgentId", existing.main_agent_id, input.mainAgentId]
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
